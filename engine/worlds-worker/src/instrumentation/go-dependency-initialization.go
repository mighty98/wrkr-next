// Source-bound package initialization prerequisites, separate from function effects.
package main

import (
	"bytes"
	"container/heap"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/constant"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

// A demand is a scheduling hint. Only the current selected source/body and
// complete declaration closure below can authorize a positive response.
type initializationDemandUnit struct {
	Package     string `json:"package"`
	Initializer string `json:"initializer"`
	BodyDigest  string `json:"bodyDigest"`
}
type initializationDemandRequest struct {
	Kind            string                     `json:"kind"`
	Version         int                        `json:"version"`
	Revision        string                     `json:"revision"`
	Target          string                     `json:"target"`
	WorkAllowance   int                        `json:"workAllowance"`
	Units           []initializationDemandUnit `json:"units"`
	PriorUnits      []initializationDemandUnit `json:"priorUnits"`
	StartupPackages []string                   `json:"startupPackages,omitempty"`
	digest          string
}
type initializationDemandOutcome struct {
	Package     string   `json:"package"`
	Initializer string   `json:"initializer"`
	BodyDigest  string   `json:"bodyDigest"`
	Roles       []string `json:"roles"`
	Outcome     string   `json:"outcome"`
	Reasons     []string `json:"reasons"`
}

var initializationDemand *initializationDemandRequest
var initializationStartupPolicy string
var initializationStartupRemaining int
var initializationStartupBudget int
var initializationLinkerPackages = map[string]bool{}

func initializationDemandKey(packageName, id string) string { return packageName + "\x00" + id }
func initializationDemandIdentifier(value string) bool {
	if len(value) == 0 || len(value) > 4096 || !utf8.ValidString(value) {
		return false
	}
	for _, r := range value {
		if r < 32 || r == 127 {
			return false
		}
	}
	return true
}
func readInitializationDemand(path, target string) *initializationDemandRequest {
	file, err := os.Open(path)
	must(err)
	raw, readErr := io.ReadAll(io.LimitReader(file, 2*1024*1024+1))
	closeErr := file.Close()
	must(readErr)
	must(closeErr)
	if len(raw) > 2*1024*1024 || !utf8.Valid(raw) {
		panic("initialization demand byte/UTF-8 bound")
	}
	// Go replaces unpaired JSON surrogate escapes; reject them before decoding
	// while preserving a legitimate literal U+FFFD allowed by the wire normalizer.
	inString := false
	for i := 0; i < len(raw); i++ {
		if raw[i] == '"' {
			inString = !inString
			continue
		}
		if !inString || raw[i] != '\\' {
			continue
		}
		i++
		if i >= len(raw) {
			panic("invalid demand escape")
		}
		if raw[i] != 'u' {
			continue
		}
		if i+4 >= len(raw) {
			panic("invalid demand unicode escape")
		}
		value, err := strconv.ParseUint(string(raw[i+1:i+5]), 16, 16)
		must(err)
		i += 4
		if value >= 0xD800 && value <= 0xDBFF {
			if i+6 >= len(raw) || raw[i+1] != '\\' || raw[i+2] != 'u' {
				panic("unpaired demand unicode surrogate")
			}
			low, err := strconv.ParseUint(string(raw[i+3:i+7]), 16, 16)
			must(err)
			if low < 0xDC00 || low > 0xDFFF {
				panic("unpaired demand unicode surrogate")
			}
			i += 6
		} else if value >= 0xDC00 && value <= 0xDFFF {
			panic("unpaired demand unicode surrogate")
		}
	}
	// Token walk rejects duplicate JSON keys (encoding/json otherwise replaces them).
	tokens := json.NewDecoder(bytes.NewReader(raw))
	var scan func(int) error
	scan = func(depth int) error {
		if depth > 8 {
			return fmt.Errorf("initialization demand JSON depth")
		}
		value, err := tokens.Token()
		if err != nil {
			return err
		}
		if d, ok := value.(json.Delim); ok {
			switch d {
			case '{':
				seen := map[string]bool{}
				for tokens.More() {
					key, err := tokens.Token()
					if err != nil {
						return err
					}
					name, ok := key.(string)
					if !ok || seen[name] {
						return fmt.Errorf("duplicate demand key")
					}
					seen[name] = true
					if err := scan(depth + 1); err != nil {
						return err
					}
				}
				_, err = tokens.Token()
				return err
			case '[':
				for tokens.More() {
					if err := scan(depth + 1); err != nil {
						return err
					}
				}
				_, err = tokens.Token()
				return err
			default:
				return fmt.Errorf("invalid demand delimiter")
			}
		}
		return nil
	}
	must(scan(0))
	if _, err := tokens.Token(); err != io.EOF {
		panic("trailing demand JSON")
	}
	// DisallowUnknownFields accepts case-insensitive aliases. Enforce the exact
	// required wire keys/types before decoding into Go structs.
	exact := func(raw json.RawMessage, keys []string) map[string]json.RawMessage {
		var object map[string]json.RawMessage
		must(json.Unmarshal(raw, &object))
		if object == nil || len(object) != len(keys) {
			panic("initialization demand exact keys")
		}
		for _, key := range keys {
			if _, ok := object[key]; !ok {
				panic("initialization demand missing exact key")
			}
		}
		return object
	}
	var top map[string]json.RawMessage
	must(json.Unmarshal(raw, &top))
	keys := []string{"kind", "version", "revision", "target", "workAllowance", "units", "priorUnits"}
	if _, ok := top["startupPackages"]; ok {
		keys = append(keys, "startupPackages")
	}
	object := exact(raw, keys)
	if value, ok := object["startupPackages"]; ok {
		value = bytes.TrimSpace(value)
		if len(value) == 0 || value[0] != '[' {
			panic("startup package demand must be an array")
		}
	}
	for _, key := range []string{"units", "priorUnits"} {
		value := bytes.TrimSpace(object[key])
		if len(value) == 0 || value[0] != '[' {
			panic("initialization demand units must be arrays")
		}
		var units []json.RawMessage
		must(json.Unmarshal(value, &units))
		for _, unit := range units {
			exact(unit, []string{"package", "initializer", "bodyDigest"})
		}
	}
	request := &initializationDemandRequest{}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	must(decoder.Decode(request))
	if request.Kind != "GoInitializationDemand" || request.Version != 1 || request.Target != target || !regexp.MustCompile(`^(?:[a-f0-9]{40}|[a-f0-9]{64})$`).MatchString(request.Revision) || request.WorkAllowance < 1 || request.WorkAllowance > 8388608 || (len(request.Units) == 0 && len(request.StartupPackages) == 0) || len(request.Units)+len(request.PriorUnits) > 4096 {
		panic("invalid initialization demand scope")
	}
	if _, present := object["startupPackages"]; present {
		if len(request.StartupPackages) < 1 || len(request.StartupPackages) > 32 {
			panic("startup package demand count")
		}
		previous := ""
		for _, name := range request.StartupPackages {
			if !initializationStartupPackageName(name) || (previous != "" && name <= previous) {
				panic("invalid or unsorted startup package demand")
			}
			previous = name
		}
	}
	bodies := map[string]string{}
	for _, list := range [][]initializationDemandUnit{request.Units, request.PriorUnits} {
		previous := ""
		for _, unit := range list {
			key := initializationDemandKey(unit.Package, unit.Initializer)
			if !initializationDemandIdentifier(unit.Package) || !initializationDemandIdentifier(unit.Initializer) || !regexp.MustCompile(`^sha256:[a-f0-9]{64}$`).MatchString(unit.BodyDigest) || previous != "" && key <= previous {
				panic("invalid or unsorted initialization demand unit")
			}
			if old, ok := bodies[key]; ok && old != unit.BodyDigest {
				panic("conflicting initialization demand body")
			}
			bodies[key] = unit.BodyDigest
			previous = key
		}
	}
	request.digest = digest(raw)
	return request
}
func (request *initializationDemandRequest) ordered() []initializationDemandUnit {
	seen := map[string]bool{}
	out := []initializationDemandUnit{}
	for _, list := range [][]initializationDemandUnit{request.PriorUnits, request.Units} {
		for _, unit := range list {
			key := initializationDemandKey(unit.Package, unit.Initializer)
			if !seen[key] {
				seen[key] = true
				out = append(out, unit)
			}
		}
	}
	return out
}
func (request *initializationDemandRequest) roles(unit initializationDemandUnit) []string {
	out := []string{}
	for _, group := range []struct {
		name  string
		items []initializationDemandUnit
	}{{"prior", request.PriorUnits}, {"requested", request.Units}} {
		for _, item := range group.items {
			if item.Package == unit.Package && item.Initializer == unit.Initializer {
				out = append(out, group.name)
				break
			}
		}
	}
	return out
}
func (request *initializationDemandRequest) header() map[string]interface{} {
	out := map[string]interface{}{"kind": "requested-initializers-v1", "version": 1, "digest": request.digest, "revision": request.Revision, "target": request.Target, "workAllowance": request.WorkAllowance, "requestedUnitCount": len(request.Units), "priorUnitCount": len(request.PriorUnits), "unitCount": len(request.ordered())}
	if len(request.StartupPackages) > 0 {
		out["startupPackageCount"] = len(request.StartupPackages)
		out["startupPackages"] = request.StartupPackages
		out["startupWork"] = initializationStartupBudget - initializationStartupRemaining
	}
	return out
}

const initializationMaxBytes = 8 * 1024 * 1024
const initializationMaxPackageBytes = 1024 * 1024

type initializationVariable struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Type        string `json:"type"`
	Path        string `json:"path"`
	FileDigest  string `json:"fileDigest"`
	StartOffset int    `json:"startOffset"`
	EndOffset   int    `json:"endOffset"`
	StartLine   int    `json:"startLine"`
	EndLine     int    `json:"endLine"`
}
type initializationReadSource struct {
	Path        string `json:"path"`
	FileDigest  string `json:"fileDigest"`
	StartOffset int    `json:"startOffset"`
	EndOffset   int    `json:"endOffset"`
	StartLine   int    `json:"startLine"`
	EndLine     int    `json:"endLine"`
}
type initializationRead struct {
	Variable    string                   `json:"variable"`
	Initializer *string                  `json:"initializer"`
	Storage     string                   `json:"storage"`
	Source      initializationReadSource `json:"source"`
}
type initializationImportedRead struct {
	Package      string                   `json:"package"`
	SourceDigest string                   `json:"sourceDigest"`
	Variable     string                   `json:"variable"`
	Initializer  *string                  `json:"initializer"`
	Storage      string                   `json:"storage"`
	Source       initializationReadSource `json:"source"`
}
type initializationEvaluation struct {
	ImportedReads []initializationImportedRead `json:"importedReads"`
	Reads         []initializationRead         `json:"reads"`
	Status        string                       `json:"status"`
	NonlocalState string                       `json:"nonlocalState"`
	Calls         []repositoryEffectRef        `json:"calls"`
	Reasons       []string                     `json:"reasons"`
}
type initializationEntry struct {
	ID          string                   `json:"id"`
	Kind        string                   `json:"kind"`
	Order       int                      `json:"order"`
	Path        string                   `json:"path"`
	FileDigest  string                   `json:"fileDigest"`
	BodyDigest  string                   `json:"bodyDigest"`
	StartOffset int                      `json:"startOffset"`
	EndOffset   int                      `json:"endOffset"`
	StartLine   int                      `json:"startLine"`
	EndLine     int                      `json:"endLine"`
	Targets     []string                 `json:"targets"`
	Evaluation  initializationEvaluation `json:"evaluation"`
}
type initializationPackage struct {
	StartupFlow     *initializationStartupFlow `json:"-"`
	Package         string                     `json:"package"`
	Receipt         packageBinding             `json:"receipt"`
	Imports         []string                   `json:"imports"`
	FileOrder       []string                   `json:"fileOrder"`
	InventoryStatus string                     `json:"inventoryStatus"`
	LocalStatus     string                     `json:"localStatus"`
	Variables       []initializationVariable   `json:"variables"`
	Initializers    []initializationEntry      `json:"initializers"`
	Unknowns        []string                   `json:"unknowns"`
}
type initializationFunction struct{ ID, Domain, Status, NonlocalState string }

func init() { initializationCollector = dependencyInitialization }

func initializationAdapterDigest(acquisitionFile, adapterFile string) string {
	a, err := os.ReadFile(acquisitionFile)
	must(err)
	b, err := os.ReadFile(adapterFile)
	must(err)
	raw := []byte("go-initialization-adapter-v1\x00")
	raw = append(raw, []byte(strconv.Itoa(len(a))+":")...)
	raw = append(raw, a...)
	raw = append(raw, []byte(strconv.Itoa(len(b))+":")...)
	raw = append(raw, b...)
	return digest(raw)
}
func initializationLimits() map[string]int {
	return map[string]int{"maxPackages": 512, "maxInitializers": 16384, "maxVariables": 16384, "maxASTNodesPerInitializer": 20000, "maxArtifactBytes": initializationMaxBytes, "maxPackageBytes": initializationMaxPackageBytes, "maxSourceFiles": 8192, "maxReadsPerInitializer": 4096}
}

// Storage classification describes the source variable, never freshness or a
// destination alias. Bound recursive aggregate inspection independently.
func initializationReadStorage(typ types.Type) string {
	work := 0
	var classify func(types.Type, int) string
	classify = func(t types.Type, depth int) string {
		work++
		if t == nil || depth > 16 || work > 4096 {
			return "unknown"
		}
		switch v := t.Underlying().(type) {
		case *types.Pointer, *types.Map, *types.Slice:
			return "reference-bearing"
		case *types.Basic:
			if v.Kind() == types.UnsafePointer || v.Kind() == types.Invalid {
				return "unknown"
			}
			return "value-only"
		case *types.Array:
			return classify(v.Elem(), depth+1)
		case *types.Struct:
			state := "value-only"
			for i := 0; i < v.NumFields(); i++ {
				if work >= 4096 {
					return "unknown"
				}
				next := classify(v.Field(i).Type(), depth+1)
				if next == "reference-bearing" {
					state = next
				} else if next == "unknown" && state == "value-only" {
					state = next
				}
			}
			return state
		default:
			return "unknown"
		}
	}
	return classify(typ, 0)
}

// Constructor summaries prove evaluation effects, not freshness of any returned
// reference. Arguments/receiver must independently pass this same evaluator.
func evaluateInitialization(expression ast.Expr, info *types.Info, certificates map[string]repositoryEffectRef, ownRead func(*ast.Ident) (*initializationRead, string), importedRead func(*ast.Ident) (*initializationImportedRead, string)) initializationEvaluation {
	return evaluateInitializationMetered(expression, info, certificates, ownRead, importedRead, nil)
}
func evaluateInitializationMetered(expression ast.Expr, info *types.Info, certificates map[string]repositoryEffectRef, ownRead func(*ast.Ident) (*initializationRead, string), importedRead func(*ast.Ident) (*initializationImportedRead, string), meter *initializationWorkMeter) initializationEvaluation {
	reads := []initializationRead{}
	importedReads := []initializationImportedRead{}
	calls := map[string]repositoryEffectRef{}
	reasons := map[string]bool{}
	nodes := 0
	// Bound the entire expression spine, including nodes handled by the shared
	// evaluator rather than its extension callback. Stored bodies do not execute.
	depth, scanned := 0, 0
	ast.Inspect(expression, func(node ast.Node) bool {
		if node == nil {
			depth--
			return true
		}
		if meter != nil && !meter.charge(true) {
			reasons["initializer-callee-evaluation-work-budget"] = true
			return false
		}
		depth++
		scanned++
		if depth > 512 {
			reasons["initializer-expression-depth-budget"] = true
		}
		if scanned > effectMaxASTNodes {
			reasons["initializer-expression-work-budget"] = true
		}
		_, storedFunction := node.(*ast.FuncLit)
		if len(reasons) > 0 || storedFunction {
			depth--
			return false
		}
		return true
	})
	if len(reasons) > 0 {
		return initializationEvaluation{Status: "unknown", NonlocalState: "unknown", Calls: []repositoryEffectRef{}, Reads: reads, ImportedReads: importedReads, Reasons: effectSorted(reasons)}
	}
	recordImported := func(identifier *ast.Ident) (bool, bool) {
		witness, reason := importedRead(identifier)
		if witness == nil && reason == "" {
			return false, false
		}
		if reason != "" {
			reasons[reason] = true
			return false, true
		}
		if len(reads)+len(importedReads) >= 4096 {
			reasons["initializer-read-witness-budget"] = true
			return false, true
		}
		importedReads = append(importedReads, *witness)
		return true, true
	}
	extra := func(value ast.Expr, read func(ast.Expr) bool) (bool, bool) {
		typ := info.TypeOf(value)
		if typ != nil {
			if basic, ok := typ.Underlying().(*types.Basic); ok && basic.Kind() == types.UnsafePointer {
				reasons["initializer-unsafe-value"] = true
			}
		}
		if known := info.Types[value]; known.Value != nil {
			return true, true
		}
		switch v := value.(type) {
		case *ast.FuncLit:
			// This only constructs a function value. The body is not invoked here.
			return true, true
		case *ast.Ident:
			if read, reason := ownRead(v); read != nil || reason != "" {
				if reason != "" {
					reasons[reason] = true
					return false, true
				}
				if len(reads)+len(importedReads) >= 4096 {
					reasons["initializer-read-witness-budget"] = true
					return false, true
				}
				reads = append(reads, *read)
				return true, true
			}
			if accepted, handled := recordImported(v); handled {
				return accepted, true
			}
			if _, fn := info.Uses[v].(*types.Func); fn {
				return true, true
			}
		case *ast.SelectorExpr:
			if selection := info.Selections[v]; selection != nil {
				if selection.Kind() == types.FieldVal || selection.Kind() == types.MethodVal {
					return read(v.X), true
				}
				if selection.Kind() == types.MethodExpr {
					return true, true
				}
				return false, true
			}
			if accepted, handled := recordImported(v.Sel); handled {
				return accepted, true
			}
			switch info.Uses[v.Sel].(type) {
			case *types.Const, *types.Func:
				return true, true
			}
			reasons["initializer-global-read-unmodeled"] = true
			return false, true
		case *ast.BinaryExpr:
			left := read(v.X)
			if goEvaluationShortCircuits(v, info) {
				return left, true
			}
			right := read(v.Y)
			return left && right, true
		case *ast.IndexExpr:
			// The value transfer remains unsupported, but neither evaluated
			// operand may disappear from the source-bound read prerequisites.
			read(v.X)
			read(v.Index)
			return false, true
		case *ast.StarExpr:
			read(v.X)
			return false, true
		case *ast.SliceExpr:
			read(v.X)
			for _, bound := range []ast.Expr{v.Low, v.High, v.Max} {
				if bound != nil {
					read(bound)
				}
			}
			return false, true
		case *ast.TypeAssertExpr:
			read(v.X)
			return false, true
		case *ast.UnaryExpr:
			if v.Op == token.ARROW {
				read(v.X)
				return false, true
			}
		case *ast.CallExpr:
			inputs := true
			if info.Types[v.Fun].IsType() {
				for _, argument := range v.Args {
					if !info.Types[argument].IsType() {
						inputs = read(argument) && inputs
					}
				}
				return len(v.Args) == 1 && inputs, true
			}
			function, functionSelected := effectObject(v.Fun, info).(*types.Func)
			dynamic := false
			if selector, ok := unwrapStateEffectExpr(v.Fun).(*ast.SelectorExpr); ok {
				if selection := info.Selections[selector]; selection != nil && selection.Kind() == types.MethodVal {
					inputs = read(selector.X) && inputs
					_, dynamic = selection.Recv().Underlying().(*types.Interface)
				} else if !functionSelected {
					inputs = read(v.Fun) && inputs
				}
			} else if !functionSelected {
				// This evaluates a callable value, not a stored function body.
				inputs = read(v.Fun) && inputs
			}
			for _, argument := range v.Args {
				if !info.Types[argument].IsType() {
					inputs = read(argument) && inputs
				}
			}
			if !functionSelected || function.Pkg() == nil {
				reasons["initializer-call-unmodeled"] = true
				return false, true
			}
			signature, ok := function.Type().(*types.Signature)
			if !ok || signature.TypeParams().Len() > 0 || signature.RecvTypeParams().Len() > 0 {
				reasons["initializer-generic-call-unmodeled"] = true
				return false, true
			}
			if dynamic {
				reasons["initializer-dynamic-call"] = true
				return false, true
			}
			ref, verified := certificates[effectFunctionID(function)]
			if !verified {
				reasons["initializer-callee-effects-unavailable"] = true
				return false, true
			}
			raw, _ := json.Marshal(ref)
			calls[string(raw)] = ref
			return inputs, true
		}
		return false, false
	}
	var visit func() bool
	if meter != nil {
		visit = func() bool { return meter.charge(false) }
	}
	verified := effectCopiedValueMetered(expression, info, func(types.Object) bool { return false }, extra, &nodes, visit)
	if reasons["initializer-unsafe-value"] {
		verified = false
	}
	if meter != nil && meter.exhausted {
		reasons["initializer-callee-evaluation-work-budget"] = true
		verified = false
	}
	if nodes > effectMaxASTNodes {
		reasons["initializer-expression-work-budget"] = true
	}
	if !verified {
		reasons["initializer-evaluation-unmodeled"] = true
	}
	refs := []repositoryEffectRef{}
	keys := map[string]bool{}
	for k := range calls {
		keys[k] = true
	}
	for _, k := range effectSorted(keys) {
		refs = append(refs, calls[k])
	}
	sort.Slice(reads, func(i, j int) bool {
		a, b := reads[i], reads[j]
		if a.Source.StartOffset != b.Source.StartOffset {
			return a.Source.StartOffset < b.Source.StartOffset
		}
		if a.Source.EndOffset != b.Source.EndOffset {
			return a.Source.EndOffset < b.Source.EndOffset
		}
		return a.Variable < b.Variable
	})
	sort.Slice(importedReads, func(i, j int) bool {
		a, b := importedReads[i], importedReads[j]
		if a.Source.StartOffset != b.Source.StartOffset {
			return a.Source.StartOffset < b.Source.StartOffset
		}
		if a.Source.EndOffset != b.Source.EndOffset {
			return a.Source.EndOffset < b.Source.EndOffset
		}
		return a.Variable < b.Variable
	})
	out := initializationEvaluation{Status: "unknown", NonlocalState: "unknown", Calls: refs, Reads: reads, ImportedReads: importedReads, Reasons: effectSorted(reasons)}
	if verified {
		out.Status = "verified"
		out.NonlocalState = "none"
		if len(importedReads) > 0 {
			out.NonlocalState = "readonly"
		}
	}
	return out
}

type initializationProvider struct {
	receipt   packageBinding
	variables map[string]initializationVariable
	origins   map[string]string
}

type initializationOrigin struct {
	id    string
	order int
}

// Both baseline acquisition and resident refinement use this exact witness and
// expression evaluator. A resident refinement must first match its immutable
// baseline declaration, source bytes, targets and initialization order.
func evaluateInitializationRHS(expression ast.Expr, info *types.Info, certificates map[string]repositoryEffectRef, typedPackage *types.Package, variableIDs map[*types.Var]string, storage map[*types.Var]string, origins map[*types.Var]initializationOrigin, fs *token.FileSet, item initializationEntry, receipt packageBinding, providers map[string]initializationProvider, meter *initializationWorkMeter) initializationEvaluation {
	out := evaluateInitializationMetered(expression, info, certificates, func(identifier *ast.Ident) (*initializationRead, string) {
		variable, ok := info.Uses[identifier].(*types.Var)
		if !ok || variable.Pkg() != typedPackage || variable.Parent() != typedPackage.Scope() {
			return nil, ""
		}
		id, ok := variableIDs[variable]
		if !ok {
			return nil, "initializer-read-variable-unavailable"
		}
		var origin *string
		if initialized, ok := origins[variable]; ok {
			if initialized.order >= item.Order {
				return nil, "initializer-read-order-unavailable"
			}
			value := initialized.id
			origin = &value
		}
		start, end := fs.PositionFor(identifier.Pos(), false), fs.PositionFor(identifier.End(), false)
		if start.Offset < item.StartOffset || end.Offset > item.EndOffset {
			return nil, "initializer-read-source-unavailable"
		}
		return &initializationRead{Variable: id, Initializer: origin, Storage: storage[variable], Source: initializationReadSource{Path: item.Path, FileDigest: item.FileDigest, StartOffset: start.Offset, EndOffset: end.Offset, StartLine: start.Line, EndLine: end.Line}}, ""
	}, func(identifier *ast.Ident) (*initializationImportedRead, string) {
		variable, ok := info.Uses[identifier].(*types.Var)
		if !ok || variable.Pkg() == nil || variable.Pkg() == typedPackage || variable.Parent() != variable.Pkg().Scope() {
			return nil, ""
		}
		packagePath := variable.Pkg().Path()
		direct := false
		for _, name := range receipt.Imports {
			if name == packagePath {
				direct = true
				break
			}
		}
		if !direct {
			return nil, "initializer-imported-read-not-direct-import"
		}
		provider, ok := providers[packagePath]
		if !ok {
			return nil, "initializer-imported-read-provider-unavailable"
		}
		id := packagePath + "#var:" + variable.Name()
		declaration, ok := provider.variables[id]
		typ := types.TypeString(variable.Type(), func(pkg *types.Package) string { return pkg.Path() })
		if !ok || declaration.Name != variable.Name() || declaration.Type != typ {
			return nil, "initializer-imported-read-declaration-mismatch"
		}
		var origin *string
		if initialized, ok := provider.origins[id]; ok {
			copy := initialized
			origin = &copy
		}
		start, end := fs.PositionFor(identifier.Pos(), false), fs.PositionFor(identifier.End(), false)
		if start.Offset < item.StartOffset || end.Offset > item.EndOffset || start.Line != end.Line || end.Offset-start.Offset != len(variable.Name()) {
			return nil, "initializer-imported-read-source-unavailable"
		}
		return &initializationImportedRead{Package: packagePath, SourceDigest: provider.receipt.SourceDigest, Variable: id, Initializer: origin, Storage: initializationReadStorage(variable.Type()), Source: initializationReadSource{Path: item.Path, FileDigest: item.FileDigest, StartOffset: start.Offset, EndOffset: end.Offset, StartLine: start.Line, EndLine: end.Line}}, ""
	}, meter)
	affected := initializationLinkerPackages[typedPackage.Path()]
	for _, read := range out.ImportedReads {
		affected = affected || initializationLinkerPackages[read.Package]
	}
	if affected {
		out.Status = "unknown"
		out.NonlocalState = "unknown"
		out.Reasons = carrierFlowStrings(append(out.Reasons, "initialization-linker-string-value-unavailable"))
	}
	return out
}

func analyzeInitializationPackage(p listedPackage, receipt packageBinding, arch string, exports map[string]listedPackage, certificates map[string]repositoryEffectRef, providers map[string]initializationProvider, discovered *initializationDiscovery, refineOnly map[string]bool) initializationPackage {
	out := initializationPackage{Package: p.ImportPath, Receipt: receipt, Imports: append([]string{}, receipt.Imports...), FileOrder: append([]string{}, p.GoFiles...), InventoryStatus: "unavailable", LocalStatus: "unknown", Variables: []initializationVariable{}, Initializers: []initializationEntry{}, Unknowns: []string{}}
	unknown := map[string]bool{}
	finish := func() initializationPackage { out.Unknowns = effectSorted(unknown); return out }
	if len(p.CgoFiles) > 0 {
		unknown["initialization-cgo-unavailable"] = true
		return finish()
	}
	if len(p.GoFiles) == 0 {
		unknown["initialization-source-unavailable"] = true
		return finish()
	}
	fs := token.NewFileSet()
	files := []*ast.File{}
	bodies := map[*ast.File][]byte{}
	paths := map[*ast.File]string{}
	selected := map[string]sourceFile{}
	for _, f := range receipt.Files {
		selected[f.Path] = f
		if filepath.IsAbs(f.Path) || !within(p.Dir, filepath.Join(p.Dir, f.Path)) {
			unknown["initialization-source-path-unavailable"] = true
			return finish()
		}
		raw, err := os.ReadFile(filepath.Join(p.Dir, f.Path))
		if err != nil || digest(raw) != f.Digest {
			unknown["initialization-selected-source-mismatch"] = true
			return finish()
		}
		if f.Kind != "go" {
			unknown["initialization-native-or-embedded-input"] = true
		}
	}
	for _, name := range p.GoFiles {
		f, ok := selected[filepath.ToSlash(name)]
		if !ok || f.Kind != "go" {
			unknown["initialization-file-set-mismatch"] = true
			return finish()
		}
		body, err := os.ReadFile(filepath.Join(p.Dir, name))
		if err != nil || digest(body) != f.Digest {
			unknown["initialization-selected-source-mismatch"] = true
			return finish()
		}
		file, err := parser.ParseFile(fs, filepath.Join(p.Dir, name), body, parser.ParseComments|parser.SkipObjectResolution)
		if err != nil {
			unknown["initialization-source-parse-unavailable"] = true
			return finish()
		}
		files = append(files, file)
		bodies[file] = body
		paths[file] = filepath.ToSlash(name)
		for _, group := range file.Comments {
			for _, comment := range group.List {
				if strings.HasPrefix(comment.Text, "//go:linkname") || strings.HasPrefix(comment.Text, "//go:embed") {
					unknown["initialization-compiler-directive-unmodeled"] = true
				}
			}
		}
		for _, decl := range file.Decls {
			if fn, ok := decl.(*ast.FuncDecl); ok && fn.Body == nil {
				unknown["initialization-native-body-unmodeled"] = true
			}
		}
	}
	info := &types.Info{InitOrder: []*types.Initializer{}, Types: map[ast.Expr]types.TypeAndValue{}, Defs: map[*ast.Ident]types.Object{}, Uses: map[*ast.Ident]types.Object{}, Selections: map[*ast.SelectorExpr]*types.Selection{}}
	baseImporter := importer.ForCompiler(fs, "gc", func(path string) (io.ReadCloser, error) {
		entry, ok := exports[path]
		if !ok || entry.Export == "" {
			return nil, fmt.Errorf("selected export unavailable")
		}
		return os.Open(entry.Export)
	})
	config := types.Config{Importer: effectPackageImporter{base: baseImporter, imports: p.ImportMap}, Sizes: types.SizesFor("gc", arch)}
	if config.Sizes == nil {
		unknown["initialization-architecture-unavailable"] = true
		return finish()
	}
	if p.Module != nil && p.Module.GoVersion != "" {
		config.GoVersion = "go" + p.Module.GoVersion
	}
	typedPackage, typeErr := config.Check(p.ImportPath, fs, files, info)
	if typeErr != nil {
		unknown["initialization-type-reconstruction-unavailable"] = true
		return finish()
	}
	fileFor := func(node ast.Node) *ast.File {
		for _, file := range files {
			if node.Pos() >= file.Pos() && node.End() <= file.End() {
				return file
			}
		}
		return nil
	}
	entry := func(node ast.Node, kind string) initializationEntry {
		file := fileFor(node)
		path := paths[file]
		start, end := fs.PositionFor(node.Pos(), false), fs.PositionFor(node.End(), false)
		body := bodies[file]
		return initializationEntry{ID: fmt.Sprintf("%s#%s:%s-init@%d", p.ImportPath, path, kind, start.Offset), Kind: kind, Order: len(out.Initializers), Path: path, FileDigest: digest(body), BodyDigest: digest(body[start.Offset:end.Offset]), StartOffset: start.Offset, EndOffset: end.Offset, StartLine: start.Line, EndLine: end.Line, Targets: []string{}, Evaluation: initializationEvaluation{Status: "unknown", NonlocalState: "unknown", Calls: []repositoryEffectRef{}, Reads: []initializationRead{}, ImportedReads: []initializationImportedRead{}, Reasons: []string{}}}
	}
	variableIDs := map[*types.Var]string{}
	storage := map[*types.Var]string{}
	for _, file := range files {
		for _, decl := range file.Decls {
			general, ok := decl.(*ast.GenDecl)
			if !ok || general.Tok != token.VAR {
				continue
			}
			for _, spec := range general.Specs {
				value := spec.(*ast.ValueSpec)
				for _, name := range value.Names {
					if name.Name == "_" {
						continue
					}
					variable, ok := info.Defs[name].(*types.Var)
					if !ok {
						unknown["initialization-variable-unavailable"] = true
						continue
					}
					variableIDs[variable] = p.ImportPath + "#var:" + name.Name
					storage[variable] = initializationReadStorage(variable.Type())
					start, end := fs.PositionFor(name.Pos(), false), fs.PositionFor(name.End(), false)
					out.Variables = append(out.Variables, initializationVariable{ID: p.ImportPath + "#var:" + name.Name, Name: name.Name, Type: types.TypeString(variable.Type(), func(pkg *types.Package) string { return pkg.Path() }), Path: paths[file], FileDigest: digest(bodies[file]), StartOffset: start.Offset, EndOffset: end.Offset, StartLine: start.Line, EndLine: end.Line})
				}
			}
		}
	}
	sort.Slice(out.Variables, func(i, j int) bool { return out.Variables[i].ID < out.Variables[j].ID })
	origins := map[*types.Var]initializationOrigin{}
	for order, init := range info.InitOrder {
		for _, variable := range init.Lhs {
			if variable.Name() != "_" {
				origins[variable] = initializationOrigin{entry(init.Rhs, "variable").ID, order}
			}
		}
	}
	for _, init := range info.InitOrder {
		item := entry(init.Rhs, "variable")
		for _, lhs := range init.Lhs {
			if lhs.Name() != "_" {
				item.Targets = append(item.Targets, p.ImportPath+"#var:"+lhs.Name())
			}
		}
		if refineOnly != nil && !refineOnly[item.ID] {
			out.Initializers = append(out.Initializers, item)
			continue
		}
		item.Evaluation = evaluateInitializationRHS(init.Rhs, info, certificates, typedPackage, variableIDs, storage, origins, fs, item, receipt, providers, nil)
		if discovered != nil && !discovered.requested && !discovered.exhausted && item.Evaluation.Status == "unknown" {
			roots := map[string]bool{}
			work, depth := 0, 0
			ast.Inspect(init.Rhs, func(node ast.Node) bool {
				if node == nil {
					depth--
					return true
				}
				depth++
				work++
				if discovered.work >= 8388608 {
					discovered.exhausted = true
					depth--
					return false
				}
				discovered.work++
				if work > effectMaxASTNodes || depth > 512 {
					depth--
					return false
				}
				if _, stored := node.(*ast.FuncLit); stored {
					depth--
					return false
				}
				call, ok := node.(*ast.CallExpr)
				if !ok || info.Types[call.Fun].IsType() {
					return true
				}
				fn, ok := effectObject(call.Fun, info).(*types.Func)
				if !ok || fn.Pkg() == nil {
					return true
				}
				sig, ok := fn.Type().(*types.Signature)
				if !ok || sig.TypeParams().Len() > 0 || sig.RecvTypeParams().Len() > 0 {
					return true
				}
				if sel, ok := unwrapStateEffectExpr(call.Fun).(*ast.SelectorExpr); ok {
					if selected := info.Selections[sel]; selected != nil {
						if _, dynamic := selected.Recv().Underlying().(*types.Interface); dynamic {
							return true
						}
					}
				}
				id := effectFunctionID(fn)
				if _, known := certificates[id]; !known {
					roots[id] = true
				}
				return true
			})
			discovered.roots[item.ID] = roots
		}
		out.Initializers = append(out.Initializers, item)
	}
	for _, file := range files {
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Recv != nil || fn.Name.Name != "init" {
				continue
			}
			item := entry(fn, "function")
			if fn.Body != nil && len(fn.Body.List) == 0 {
				item.Evaluation.Status = "verified"
				item.Evaluation.NonlocalState = "none"
			} else {
				item.Evaluation.Reasons = []string{"initializer-function-body-unmodeled"}
			}
			out.Initializers = append(out.Initializers, item)
		}
	}
	// Detect source replacement after type reconstruction; never retain positives.
	for _, f := range receipt.Files {
		raw, err := os.ReadFile(filepath.Join(p.Dir, f.Path))
		if err != nil || digest(raw) != f.Digest {
			out.Variables = []initializationVariable{}
			out.Initializers = []initializationEntry{}
			unknown["initialization-selected-source-mismatch"] = true
			return finish()
		}
	}
	if initializationLinkerPackages[p.ImportPath] {
		unknown["initialization-linker-string-value-unavailable"] = true
		for index := range out.Initializers {
			out.Initializers[index].Evaluation.Status = "unknown"
			out.Initializers[index].Evaluation.NonlocalState = "unknown"
			out.Initializers[index].Evaluation.Reasons = carrierFlowStrings(append(out.Initializers[index].Evaluation.Reasons, "initialization-linker-string-value-unavailable"))
		}
	}
	if initializationStartupRequested(p.ImportPath) && len(unknown) == 0 {
		out.StartupFlow = analyzeInitializationStartup(p, receipt, fs, info, typedPackage, files, bodies, paths, out)
	}
	out.InventoryStatus = "complete"
	out.LocalStatus = "verified"
	if len(unknown) > 0 {
		out.LocalStatus = "unknown"
	}
	for _, item := range out.Initializers {
		if item.Evaluation.Status != "verified" {
			out.LocalStatus = "unknown"
		}
	}
	return finish()
}

// Reused by callee authority and startup manifests; this only binds selected
// source files, never infers effects or invents a dependency archive.
func initializationRepositoryReceipts(listed []listedPackage, external map[string]packageBinding, sourceDigests map[string]string) map[string]repositoryEffectPackage {
	root, err := filepath.Abs(os.Args[1])
	must(err)
	sources := map[string]repositoryEffectPackage{}
	// Reconstruct repository source receipts from the same original source map,
	// excluding unrepresented instrumentation without granting it source authority.
	for _, p := range listed {
		if _, outside := external[p.ImportPath]; outside || !within(root, p.Dir) {
			continue
		}
		dir, e := filepath.Rel(root, p.Dir)
		if e != nil {
			continue
		}
		entry := repositoryEffectPackage{ImportPath: p.ImportPath, Directory: filepath.ToSlash(dir), Scope: "compiler-selected-go-source-v1", Files: []sourceFile{}}
		valid := true
		for _, name := range p.GoFiles {
			full := filepath.Join(p.Dir, name)
			if filepath.IsAbs(name) || !within(p.Dir, full) || !within(root, full) {
				valid = false
				break
			}
			rel, e := filepath.Rel(root, full)
			if e != nil {
				valid = false
				break
			}
			path := filepath.ToSlash(rel)
			want, ok := sourceDigests[path]
			if !ok {
				continue
			}
			raw, e := os.ReadFile(full)
			if e != nil || digest(raw) != want {
				valid = false
				break
			}
			entry.Files = append(entry.Files, sourceFile{Path: path, Digest: want, Kind: "go"})
		}
		if !valid || len(entry.Files) == 0 {
			continue
		}
		sort.Slice(entry.Files, func(i, j int) bool { return entry.Files[i].Path < entry.Files[j].Path })
		var rows strings.Builder
		for _, f := range entry.Files {
			rows.WriteString("go\x00" + f.Path + "\x00" + f.Digest + "\n")
		}
		entry.SourceDigest = digest([]byte(rows.String()))
		sources[p.ImportPath] = entry
	}
	return sources
}

func dependencyInitialization(listed []listedPackage, receipts []packageBinding, factsFile string, dependencyRaw []byte, repositoryFile, policyFile, acquisitionFile, adapterFile, output, arch string) {
	initializationLinkerPackages = map[string]bool{}
	if len(initializationStartupRequests()) > 0 {
		initializationStartupBudget = 65536
		if initializationDemand != nil && initializationDemand.WorkAllowance < initializationStartupBudget {
			initializationStartupBudget = initializationDemand.WorkAllowance
		}
		initializationStartupRemaining = initializationStartupBudget
		initializationStartupPolicy = digest([]byte("go-startup-flow-v1\x00" + fileDigest(adapterFile) + carrierAdapterPolicy(evaluationPolicyDigest)))
	}
	factsRaw, err := os.ReadFile(factsFile)
	must(err)
	repositoryRaw, err := os.ReadFile(repositoryFile)
	must(err)
	var facts repositoryEffectFacts
	must(json.Unmarshal(factsRaw, &facts))
	var dependency struct {
		Compiler, Target, BuildDigest, BuildIdentityScope string
		Build                                             struct {
			GoFlagsDigest           string                   `json:"goFlagsDigest"`
			LinkerStringAssignments *linkerStringAssignments `json:"linkerStringAssignments"`
		} `json:"build"`
		Effects struct {
			SourceCoordinates   *goSourceCoordinates `json:"sourceCoordinates"`
			CompilerFactsDigest string
			Functions           []initializationFunction
		}
	}
	must(json.Unmarshal(dependencyRaw, &dependency))
	if assignments := dependency.Build.LinkerStringAssignments; assignments != nil {
		if assignments.Kind != "GoLinkerStringAssignments" || assignments.Version != 1 || assignments.FlagsDigest != dependency.Build.GoFlagsDigest || len(assignments.Targets) == 0 || len(assignments.Targets) > 128 {
			panic("initialization linker assignment binding differs")
		}
		previous := ""
		for _, target := range assignments.Targets {
			key := target.Package + "\x00" + target.Variable
			if !initializationDemandIdentifier(target.Package) || !token.IsIdentifier(target.Variable) || target.Variable == "_" || previous != "" && key <= previous {
				panic("initialization linker assignment target differs")
			}
			previous = key
			initializationLinkerPackages[target.Package] = true
		}
	}
	var repository struct {
		SourceCoordinates                                           *goSourceCoordinates `json:"sourceCoordinates"`
		CompilerFactsDigest, DependencyInventoryDigest, BuildDigest string
		RootRefs                                                    []repositoryEffectRef
		Functions, DependencyExtensions                             []initializationFunction
	}
	must(json.Unmarshal(repositoryRaw, &repository))
	requirePhysicalSourceCoordinates(facts.SourceCoordinates)
	requirePhysicalSourceCoordinates(dependency.Effects.SourceCoordinates)
	requirePhysicalSourceCoordinates(repository.SourceCoordinates)
	if facts.Kind != "GoCompilerSourceFacts" || facts.Compiler != runtime.Version() || facts.Compiler != dependency.Compiler || facts.Target != dependency.Target || dependency.Effects.CompilerFactsDigest != digest(factsRaw) || repository.CompilerFactsDigest != digest(factsRaw) || repository.DependencyInventoryDigest != digest(dependencyRaw) || repository.BuildDigest != dependency.BuildDigest {
		panic("initialization authority binding differs")
	}
	certificates := map[string]repositoryEffectRef{}
	for _, f := range dependency.Effects.Functions {
		if f.Status == "verified" && f.NonlocalState == "none" {
			certificates[f.ID] = repositoryEffectRef{Domain: "dependency", Authority: "dependency-effects", Function: f.ID}
		}
	}
	sourceRecords := map[string]initializationFunction{}
	for _, f := range append(repository.Functions, repository.DependencyExtensions...) {
		sourceRecords[f.Domain+"\x00"+f.ID] = f
	}
	for _, ref := range repository.RootRefs {
		if _, known := certificates[ref.Function]; known {
			continue
		}
		if ref.Authority == "repository-effects" {
			if f, ok := sourceRecords[ref.Domain+"\x00"+ref.Function]; ok && f.Status == "verified" && f.NonlocalState == "none" {
				certificates[ref.Function] = ref
			}
		}
	}
	exports := map[string]listedPackage{}
	for _, p := range listed {
		exports[p.ImportPath] = p
	}
	if len(initializationStartupRequests()) > 0 {
		initializationStartupPrepareImports(listed)
	}
	packages := []initializationPackage{}
	omitted := map[string]bool{}
	unknown := map[string]bool{}
	available := dependency.BuildIdentityScope == "complete-original-source-build-v2"
	if !available {
		unknown["initialization-build-identity-unavailable"] = true
	}
	vars, inits, files, stored := 0, 0, 0, 0
	receiptByPackage := map[string]packageBinding{}
	for _, receipt := range receipts {
		if _, duplicate := receiptByPackage[receipt.ImportPath]; duplicate {
			panic("duplicate dependency initialization package receipt")
		}
		receiptByPackage[receipt.ImportPath] = receipt
	}
	discovered := &initializationDiscovery{roots: map[string]map[string]bool{}, requested: initializationDemand != nil}
	providers := map[string]initializationProvider{}
	visited := map[string]int{}
	attempts := 0
	var visit func(string, int)
	visit = func(name string, depth int) {
		if visited[name] == 2 {
			return
		}
		if visited[name] == 1 {
			omitted[name] = true
			unknown["initialization-import-cycle-unavailable"] = true
			return
		}
		receipt, exists := receiptByPackage[name]
		if !exists {
			return
		}
		if !available || attempts >= 512 || depth >= 512 {
			visited[name] = 2
			omitted[name] = true
			if available {
				unknown["initialization-package-analysis-budget"] = true
			}
			return
		}
		visited[name] = 1
		attempts++
		for _, imported := range receipt.Imports {
			visit(imported, depth+1)
		}
		visited[name] = 2
		if omitted[name] {
			return
		}
		p, ok := exports[name]
		if !ok {
			omitted[name] = true
			unknown["initialization-selected-package-unavailable"] = true
			return
		}
		if files+len(receipt.Files) > 8192 {
			omitted[name] = true
			unknown["initialization-source-file-budget"] = true
			return
		}
		value := analyzeInitializationPackage(p, receipt, arch, exports, certificates, providers, discovered, nil)
		encoded, err := json.Marshal(value)
		must(err)
		if len(encoded) > initializationMaxPackageBytes || stored+len(encoded)+1 > initializationMaxBytes-1024*1024 || vars+len(value.Variables) > 16384 || inits+len(value.Initializers) > 16384 {
			omitted[name] = true
			unknown["initialization-package-admission-budget"] = true
			return
		}
		packages = append(packages, value)
		if len(initializationStartupRequests()) > 0 {
			initializationStartupCompleted[name] = value
		}
		stored += len(encoded) + 1
		vars += len(value.Variables)
		inits += len(value.Initializers)
		files += len(receipt.Files)
		if value.InventoryStatus == "complete" {
			provider := initializationProvider{receipt: receipt, variables: map[string]initializationVariable{}, origins: map[string]string{}}
			for _, variable := range value.Variables {
				provider.variables[variable.ID] = variable
			}
			for _, initializer := range value.Initializers {
				for _, target := range initializer.Targets {
					provider.origins[target] = initializer.ID
				}
			}
			providers[name] = provider
		}
	}
	// Startup checkpoints must be acquired in the same source-bound import
	// order that validates their predecessor commitments. Receipt order can
	// differ from that order even when each individual import is visited first;
	// an unrelated earlier package would otherwise be missing when a later
	// checkpoint is constructed.
	analysisReceipts := receipts
	if initializationStartupOrderKnown {
		ordered := make([]packageBinding, 0, len(receipts))
		for _, name := range initializationStartupOrder {
			if receipt, ok := receiptByPackage[name]; ok {
				ordered = append(ordered, receipt)
			}
		}
		if len(ordered) == len(receipts) {
			analysisReceipts = ordered
		} else {
			// A partial schedule has no predecessor authority. The existing
			// unknown-order path keeps startup effects explicit as a gap.
			initializationStartupOrderKnown = false
		}
	}
	for _, receipt := range analysisReceipts {
		visit(receipt.ImportPath, 0)
	}
	sort.Slice(packages, func(i, j int) bool { return packages[i].Package < packages[j].Package })
	omittedNames := effectSorted(omitted)
	audit := []string{}
	auditBytes := 0
	for _, name := range omittedNames {
		raw, _ := json.Marshal(name)
		if len(audit) >= 4096 || auditBytes+len(raw)+1 > 512*1024 {
			continue
		}
		audit = append(audit, name)
		auditBytes += len(raw) + 1
	}
	repositoryStartup := map[string]initializationPackage{}
	repositoryManifests := map[string]map[string]interface{}{}
	if available && len(initializationStartupRequests()) > 0 {
		root, err := filepath.Abs(os.Args[1])
		must(err)
		sources := initializationRepositoryReceipts(listed, receiptByPackage, facts.SourceDigests)
		for _, name := range initializationStartupRequests() {
			source, found := sources[name]
			if !found {
				continue
			}
			selected := exports[name]
			selected.Dir = root
			selected.GoFiles = []string{}
			for _, file := range source.Files {
				selected.GoFiles = append(selected.GoFiles, file.Path)
			}
			// Internal selected-file input only; emitted authority below is the
			// distinct repository receipt, never a fabricated module/archive.
			input := packageBinding{ImportPath: name, Origin: "repository-source", SourceDigest: source.SourceDigest, Files: source.Files, Imports: append([]string{}, selected.Imports...), Uncertainties: []string{}}
			value := analyzeInitializationPackage(selected, input, arch, exports, certificates, providers, nil, nil)
			if value.InventoryStatus != "complete" || value.StartupFlow == nil {
				continue
			}
			entries := []map[string]interface{}{}
			for _, e := range value.Initializers {
				entries = append(entries, map[string]interface{}{"id": e.ID, "kind": e.Kind, "order": e.Order, "path": e.Path, "fileDigest": e.FileDigest, "bodyDigest": e.BodyDigest, "startOffset": e.StartOffset, "endOffset": e.EndOffset, "startLine": e.StartLine, "endLine": e.EndLine, "targets": e.Targets})
			}
			repositoryStartup[name] = value
			initializationStartupCompleted[name] = value
			repositoryManifests[name] = map[string]interface{}{"kind": "GoRepositoryStartupManifest", "version": 1, "package": name, "receipt": source, "imports": value.Imports, "fileOrder": value.FileOrder, "inventoryStatus": value.InventoryStatus, "variables": value.Variables, "initializers": entries, "unknowns": value.Unknowns}
		}
	}
	envelope := map[string]interface{}{"kind": "GoDependencyInitialization", "sourceCoordinates": physicalSourceCoordinates(), "version": 4, "scope": "source-bound-package-initialization-v4", "complete": false, "compiler": facts.Compiler, "target": facts.Target, "compilerFactsDigest": digest(factsRaw), "dependencyInventoryDigest": digest(dependencyRaw), "repositoryEffectsDigest": digest(repositoryRaw), "buildDigest": dependency.BuildDigest, "policyDigest": sharedEffectPolicyDigest(policyFile), "adapterDigest": initializationAdapterDigest(acquisitionFile, adapterFile), "limits": initializationLimits(), "packages": packages, "omittedPackages": audit, "omittedPackageCount": len(omittedNames), "omittedPackagesTruncated": len(audit) < len(omittedNames), "unknowns": effectSorted(unknown)}
	baselineBytes, err := json.Marshal(envelope)
	must(err)
	if available {
		capability := initializationCalleeEffects(listed, receipts, factsRaw, dependencyRaw, repositoryRaw, arch, packages, providers, certificates, discovered, initializationMaxBytes-len(baselineBytes)-17)
		if capability != nil {
			envelope["calleeEffects"] = capability
		}
	} else {
		capability := emptyInitializationCallees()
		capability.Unknowns = []string{"initialization-build-identity-unavailable"}
		raw, _ := json.Marshal(capability)
		if len(baselineBytes)+len(raw)+17 <= initializationMaxBytes {
			envelope["calleeEffects"] = capability
		}
	}
	if len(initializationStartupRequests()) > 0 {
		requests := initializationStartupRequests()
		sort.Strings(requests)
		rows := []map[string]interface{}{}
		omissions := []string{}
		used := map[string]bool{}
		for _, name := range requests {
			if used[name] {
				continue
			}
			used[name] = true
			var selected *initializationPackage
			for n := range packages {
				if packages[n].Package == name {
					selected = &packages[n]
					break
				}
			}
			if selected == nil {
				if local, ok := repositoryStartup[name]; ok {
					selected = &local
				}
			}
			if selected == nil || selected.StartupFlow == nil {
				omissions = append(omissions, name)
				continue
			}
			rows = append(rows, map[string]interface{}{"package": name, "sourceDigest": selected.Receipt.SourceDigest, "flow": selected.StartupFlow})
		}
		startup := map[string]interface{}{"kind": "GoInitializationStartupCapability", "version": 3, "complete": false, "policyDigest": initializationStartupPolicy, "requestedPackages": requests, "packages": rows, "omittedPackages": omissions, "work": initializationStartupBudget - initializationStartupRemaining, "limits": map[string]int{"maxPackages": 32, "maxExecutions": 256, "maxRoots": 4096, "maxStateSlots": 1024, "maxValueChildren": 64, "maxDepth": 8, "maxWork": 65536, "maxBytes": 1048576}}
		for {
			rows, omissions = initializationStartupCloseRows(rows, omissions)
			startup["packages"], startup["omittedPackages"] = rows, omissions
			selectedManifests := []map[string]interface{}{}
			for _, row := range rows {
				if manifest, ok := repositoryManifests[row["package"].(string)]; ok {
					selectedManifests = append(selectedManifests, manifest)
				}
			}
			startup["repositoryManifests"] = selectedManifests
			encoded, _ := json.Marshal(startup)
			envelope["startupFlow"] = startup
			all, _ := json.Marshal(envelope)
			if len(encoded) <= 1048576 && len(all) <= initializationMaxBytes {
				break
			}
			if len(rows) == 0 {
				delete(envelope, "startupFlow")
				break
			}
			omissions = append(omissions, rows[len(rows)-1]["package"].(string))
			sort.Strings(omissions)
			rows = rows[:len(rows)-1]
			startup["packages"] = rows
			startup["omittedPackages"] = omissions
		}
	}
	body, err := json.Marshal(envelope)
	must(err)
	if len(body) > initializationMaxBytes {
		panic("initialization artifact exceeds bound")
	}
	file, err := os.OpenFile(output, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	must(err)
	_, writeErr := file.Write(body)
	closeErr := file.Close()
	must(writeErr)
	must(closeErr)
	fmt.Fprintf(os.Stderr, "bound %d initialization packages (%d bytes, %d omitted)\n", len(packages), len(body), len(omittedNames))
}

// This registry is initialization-only invocation authority. It deliberately
// exposes neither the analyzer's partial writes nor returned-storage aliases.
type initializationCalleeFunction struct {
	Domain              string                  `json:"domain"`
	ID                  string                  `json:"id"`
	Package             string                  `json:"package"`
	PackageSourceDigest string                  `json:"packageSourceDigest"`
	Symbol              *repositoryEffectSymbol `json:"symbol"`
	Path                string                  `json:"path"`
	FileDigest          string                  `json:"fileDigest"`
	BodyDigest          string                  `json:"bodyDigest"`
	StartOffset         int                     `json:"startOffset"`
	EndOffset           int                     `json:"endOffset"`
	StartLine           int                     `json:"startLine"`
	EndLine             int                     `json:"endLine"`
	Receiver            bool                    `json:"receiver"`
	ParameterCount      int                     `json:"parameterCount"`
	ResultCount         int                     `json:"resultCount"`
	Status              string                  `json:"status"`
	NonlocalState       string                  `json:"nonlocalState"`
	ControlEffects      string                  `json:"controlEffects"`
	InputInfluence      string                  `json:"inputInfluence"`
	Calls               []repositoryEffectRef   `json:"calls"`
	Reasons             []string                `json:"reasons"`
}
type initializationRefinement struct {
	Package     string                   `json:"package"`
	Initializer string                   `json:"initializer"`
	BodyDigest  string                   `json:"bodyDigest"`
	Evaluation  initializationEvaluation `json:"evaluation"`
}

// Work units count actual optional AST visits, not bytes or a memory quota.
// Package reconstruction and function analysis retain their separate limits.
type initializationWorkMeter struct {
	limit                          int
	discovery, prescan, evaluation int
	exhausted                      bool
	reserved                       int
}

func (m *initializationWorkMeter) allowance() int {
	if m.limit > 0 {
		return m.limit
	}
	return 8388608
}

func (m *initializationWorkMeter) charge(prescan bool) bool {
	if m.reserved+m.discovery+m.prescan+m.evaluation >= m.allowance() {
		m.exhausted = true
		return false
	}
	if prescan {
		m.prescan++
	} else {
		m.evaluation++
	}
	return true
}

type initializationWorkCounts struct {
	Limit           int `json:"limit"`
	DiscoveryNodes  int `json:"discoveryNodes"`
	PrescanNodes    int `json:"prescanNodes"`
	EvaluationNodes int `json:"evaluationNodes"`
	TotalNodes      int `json:"totalNodes"`
}
type initializationRootSource struct {
	Package     string `json:"package"`
	Path        string `json:"path"`
	FileDigest  string `json:"fileDigest"`
	BodyDigest  string `json:"bodyDigest"`
	StartOffset int    `json:"startOffset"`
	EndOffset   int    `json:"endOffset"`
}
type initializationRootOutcome struct {
	Root    repositoryEffectRef       `json:"root"`
	Source  *initializationRootSource `json:"source"`
	Outcome string                    `json:"outcome"`
	Reasons []string                  `json:"reasons"`
}
type initializationUnitOutcome struct {
	Package         string   `json:"package"`
	Initializer     string   `json:"initializer"`
	BodyDigest      string   `json:"bodyDigest"`
	Outcome         string   `json:"outcome"`
	Reasons         []string `json:"reasons"`
	PrescanNodes    int      `json:"prescanNodes"`
	EvaluationNodes int      `json:"evaluationNodes"`
}
type initializationOutcomeCounts struct {
	Roots        map[string]int `json:"roots"`
	Initializers map[string]int `json:"initializers"`
}
type initializationWorkAccounting struct {
	Kind                         string                      `json:"kind"`
	Version                      int                         `json:"version"`
	Work                         initializationWorkCounts    `json:"work"`
	RootOutcomes                 []initializationRootOutcome `json:"rootOutcomes"`
	InitializerOutcomes          []initializationUnitOutcome `json:"initializerOutcomes"`
	Counts                       initializationOutcomeCounts `json:"counts"`
	OmittedRootAuditCount        int                         `json:"omittedRootAuditCount"`
	OmittedInitializerAuditCount int                         `json:"omittedInitializerAuditCount"`
}

func initializationOutcomeHistogram() map[string]int {
	return map[string]int{"budget-unattempted": 0, "budget-incomplete": 0, "prerequisite-unavailable": 0, "analyzed-unsupported": 0, "verified": 0, "native-delivery-omitted": 0}
}
func newInitializationAccounting() *initializationWorkAccounting {
	return &initializationWorkAccounting{Kind: "GoInitializationWorkAccounting", Version: 1, Work: initializationWorkCounts{Limit: 8388608}, RootOutcomes: []initializationRootOutcome{}, InitializerOutcomes: []initializationUnitOutcome{}, Counts: initializationOutcomeCounts{Roots: initializationOutcomeHistogram(), Initializers: initializationOutcomeHistogram()}}
}
func (a *initializationWorkAccounting) root(o initializationRootOutcome) {
	a.Counts.Roots[o.Outcome]++
	if len(a.RootOutcomes) < 1024 {
		a.RootOutcomes = append(a.RootOutcomes, o)
	} else {
		a.OmittedRootAuditCount++
	}
}
func (a *initializationWorkAccounting) unit(o initializationUnitOutcome) {
	a.Counts.Initializers[o.Outcome]++
	if len(a.InitializerOutcomes) < 4096 {
		a.InitializerOutcomes = append(a.InitializerOutcomes, o)
	} else {
		a.OmittedInitializerAuditCount++
	}
}
func (a *initializationWorkAccounting) trimAudit() bool {
	if len(a.InitializerOutcomes) > 0 {
		a.InitializerOutcomes = a.InitializerOutcomes[:len(a.InitializerOutcomes)-1]
		a.OmittedInitializerAuditCount++
		return true
	}
	if len(a.RootOutcomes) > 0 {
		a.RootOutcomes = a.RootOutcomes[:len(a.RootOutcomes)-1]
		a.OmittedRootAuditCount++
		return true
	}
	return false
}

type initializationResidentUnit struct {
	entry initializationEntry
	rhs   ast.Expr
}
type initializationUnitEvaluator struct {
	fset      *token.FileSet
	typed     *effectPackage
	receipt   packageBinding
	units     map[string]initializationResidentUnit
	variables map[*types.Var]string
	storage   map[*types.Var]string
	origins   map[*types.Var]initializationOrigin
	providers map[string]initializationProvider
}

// Constructed once from the same analyzer/FileSet/importer/selected package.
// This is a process-local typed snapshot, never a cross-build cache shortcut.
func newInitializationUnitEvaluator(a *effectAnalyzer, p listedPackage, baseline initializationPackage, providers map[string]initializationProvider) (*initializationUnitEvaluator, string) {
	if initializationLinkerPackages[p.ImportPath] {
		return nil, "initialization-linker-string-value-unavailable"
	}
	loaded := a.load(p.ImportPath)
	if loaded.error != "" {
		return nil, loaded.error
	}
	if loaded.info == nil || loaded.typed == nil {
		return nil, "initializer-resident-types-unavailable"
	}
	e := &initializationUnitEvaluator{fset: a.fset, typed: loaded, receipt: baseline.Receipt, units: map[string]initializationResidentUnit{}, variables: map[*types.Var]string{}, storage: map[*types.Var]string{}, origins: map[*types.Var]initializationOrigin{}, providers: providers}
	old := map[string]initializationEntry{}
	for _, i := range baseline.Initializers {
		old[i.ID] = i
	}
	fileBodies := map[string][]byte{}
	fileDigests := map[string]string{}
	for _, f := range loaded.files {
		physical := a.fset.PositionFor(f.Pos(), false).Filename
		fileBodies[physical] = loaded.bodies[f]
		fileDigests[physical] = digest(loaded.bodies[f])
	}
	for _, v := range baseline.Variables {
		object, ok := loaded.typed.Scope().Lookup(v.Name).(*types.Var)
		if !ok || types.TypeString(object.Type(), func(p *types.Package) string { return p.Path() }) != v.Type {
			return nil, "initializer-resident-variable-mismatch"
		}
		pos := a.fset.PositionFor(object.Pos(), false)
		rel, err := filepath.Rel(p.Dir, pos.Filename)
		if err != nil || filepath.ToSlash(rel) != v.Path || pos.Offset != v.StartOffset || fileDigests[pos.Filename] != v.FileDigest {
			return nil, "initializer-resident-variable-mismatch"
		}
		e.variables[object] = v.ID
		e.storage[object] = initializationReadStorage(object.Type())
	}
	for order, init := range loaded.info.InitOrder {
		start, end := a.fset.PositionFor(init.Rhs.Pos(), false), a.fset.PositionFor(init.Rhs.End(), false)
		rel, err := filepath.Rel(p.Dir, start.Filename)
		if err != nil || !within(p.Dir, start.Filename) || start.Filename != end.Filename {
			return nil, "initializer-resident-source-mismatch"
		}
		path := filepath.ToSlash(rel)
		id := fmt.Sprintf("%s#%s:variable-init@%d", p.ImportPath, path, start.Offset)
		prior, ok := old[id]
		body := fileBodies[start.Filename]
		if !ok || prior.Kind != "variable" || prior.Order != order || start.Offset < 0 || end.Offset > len(body) || start.Offset >= end.Offset {
			return nil, "initializer-resident-order-mismatch"
		}
		targets := []string{}
		for _, v := range init.Lhs {
			if v.Name() != "_" {
				targets = append(targets, p.ImportPath+"#var:"+v.Name())
				e.origins[v] = initializationOrigin{id, order}
			}
		}
		if prior.Path != path || prior.FileDigest != fileDigests[start.Filename] || prior.BodyDigest != digest(body[start.Offset:end.Offset]) || prior.StartOffset != start.Offset || prior.EndOffset != end.Offset || prior.StartLine != start.Line || prior.EndLine != end.Line || !initializationSame(prior.Targets, targets) {
			return nil, "initializer-resident-body-mismatch"
		}
		e.units[id] = initializationResidentUnit{prior, init.Rhs}
	}
	return e, ""
}

// Exact requested units may be evaluated repeatedly or in disjoint batches on
// one resident context. No AST/type reconstruction or source-byte precharge.
func (e *initializationUnitEvaluator) evaluate(id string, certificates map[string]repositoryEffectRef, meter *initializationWorkMeter) (initializationEvaluation, string) {
	unit, ok := e.units[id]
	if !ok {
		return initializationEvaluation{}, "initializer-resident-unit-unavailable"
	}
	return evaluateInitializationRHS(unit.rhs, e.typed.info, certificates, e.typed.typed, e.variables, e.storage, e.origins, e.fset, unit.entry, e.receipt, e.providers, meter), ""
}

type requestedInitializationPlan struct {
	rows         map[string]*initializationDemandOutcome
	eligible     map[string]bool
	packages     []initializationPackage
	residents    map[string]*initializationUnitEvaluator
	rootPriority map[string]int
}

func prepareRequestedInitializers(a *effectAnalyzer, baseline []initializationPackage, providers map[string]initializationProvider, known map[string]repositoryEffectRef, discovery *initializationDiscovery, out *initializationCalleeRegistry) *requestedInitializationPlan {
	if initializationDemand == nil {
		return nil
	}
	request := initializationDemand
	plan := &requestedInitializationPlan{rows: map[string]*initializationDemandOutcome{}, eligible: map[string]bool{}, residents: map[string]*initializationUnitEvaluator{}, rootPriority: map[string]int{}}
	packages := map[string]initializationPackage{}
	entries := map[string]initializationEntry{}
	selected := map[string]bool{}
	packageOrder := []string{}
	byPackage := map[string][]initializationEntry{}
	residentFailures := map[string]string{}
	for _, p := range baseline {
		packages[p.Package] = p
		for _, item := range p.Initializers {
			entries[initializationDemandKey(p.Package, item.ID)] = item
		}
	}
	for _, unit := range request.ordered() {
		selected[initializationDemandKey(unit.Package, unit.Initializer)] = true
	}
	for _, p := range baseline {
		for _, item := range p.Initializers {
			if item.Kind == "variable" && item.Evaluation.Status == "unknown" && !selected[initializationDemandKey(p.Package, item.ID)] {
				*out.UnrequestedInitializerCount++
			}
		}
	}
	for ordinal, unit := range request.ordered() {
		key := initializationDemandKey(unit.Package, unit.Initializer)
		row := &initializationDemandOutcome{unit.Package, unit.Initializer, unit.BodyDigest, request.roles(unit), "prerequisite-unavailable", []string{"initializer-request-unit-unavailable"}}
		plan.rows[key] = row
		p, found := packages[unit.Package]
		old, exists := entries[key]
		if !found || !exists {
			continue
		}
		if old.BodyDigest != unit.BodyDigest {
			row.Reasons = []string{"initializer-request-body-mismatch"}
			continue
		}
		if old.Evaluation.Status == "verified" {
			row.Outcome = "baseline-verified"
			row.Reasons = []string{}
			continue
		}
		if old.Kind != "variable" {
			row.Reasons = []string{"initializer-request-kind-unsupported"}
			continue
		}
		failure := func(status, reason string) {
			row.Outcome = status
			row.Reasons = []string{reason}
			out.Accounting.unit(initializationUnitOutcome{Package: unit.Package, Initializer: unit.Initializer, BodyDigest: unit.BodyDigest, Outcome: status, Reasons: []string{reason}})
			out.OmittedRefinementCount++
		}
		if discovery.work >= request.WorkAllowance-(initializationStartupBudget-initializationStartupRemaining) {
			discovery.exhausted = true
			failure("budget-unattempted", "initializer-request-discovery-work-budget")
			continue
		}
		resident := plan.residents[p.Package]
		if resident == nil {
			reason, attempted := residentFailures[p.Package]
			if !attempted {
				var loadReason string
				resident, loadReason = newInitializationUnitEvaluator(a, a.listed[p.Package], p, providers)
				residentFailures[p.Package] = loadReason
				reason = loadReason
				if resident != nil {
					plan.residents[p.Package] = resident
				}
			}
			if resident == nil {
				status := "prerequisite-unavailable"
				if strings.Contains(reason, "budget") {
					status = "budget-unattempted"
				}
				failure(status, reason)
				continue
			}
		}
		unitAST, found := resident.units[old.ID]
		if !found {
			failure("prerequisite-unavailable", "initializer-resident-unit-unavailable")
			continue
		}
		roots := map[string]bool{}
		nodes, depth := 0, 0
		incomplete := ""
		ast.Inspect(unitAST.rhs, func(n ast.Node) bool {
			if n == nil {
				depth--
				return false
			}
			depth++
			if discovery.work >= request.WorkAllowance-(initializationStartupBudget-initializationStartupRemaining) {
				discovery.exhausted = true
				incomplete = "initializer-request-discovery-work-budget"
				depth--
				return false
			}
			discovery.work++
			nodes++
			if nodes > 20000 || depth > 512 {
				incomplete = "initializer-request-discovery-ast-budget"
				depth--
				return false
			}
			if _, literal := n.(*ast.FuncLit); literal {
				depth--
				return false
			}
			call, ok := n.(*ast.CallExpr)
			if !ok || resident.typed.info.Types[call.Fun].IsType() {
				return true
			}
			fn, ok := effectObject(call.Fun, resident.typed.info).(*types.Func)
			if !ok || fn.Pkg() == nil {
				return true
			}
			signature, ok := fn.Type().(*types.Signature)
			if !ok || signature.TypeParams().Len() > 0 || signature.RecvTypeParams().Len() > 0 {
				return true
			}
			if selector, ok := unwrapStateEffectExpr(call.Fun).(*ast.SelectorExpr); ok {
				if selection := resident.typed.info.Selections[selector]; selection != nil {
					if _, dynamic := selection.Recv().Underlying().(*types.Interface); dynamic {
						return true
					}
				}
			}
			id := effectFunctionID(fn)
			if _, exists := known[id]; !exists {
				roots[id] = true
			}
			return true
		})
		if incomplete != "" {
			failure("budget-incomplete", incomplete)
			continue
		}
		discovery.roots[old.ID] = roots
		plan.eligible[old.ID] = true
		row.Reasons = []string{"initializer-request-evaluation-pending"}
		if _, seen := byPackage[p.Package]; !seen {
			packageOrder = append(packageOrder, p.Package)
		}
		byPackage[p.Package] = append(byPackage[p.Package], old)
		for id := range roots {
			if _, exists := plan.rootPriority[id]; !exists {
				plan.rootPriority[id] = ordinal
			}
		}
	}
	for _, name := range packageOrder {
		copy := packages[name]
		copy.Initializers = byPackage[name]
		plan.packages = append(plan.packages, copy)
	}
	return plan
}
func (plan *requestedInitializationPlan) record(packageName, id, status string, reasons []string) {
	if plan == nil {
		return
	}
	if row := plan.rows[initializationDemandKey(packageName, id)]; row != nil {
		row.Outcome = status
		row.Reasons = append([]string{}, reasons...)
	}
}
func (plan *requestedInitializationPlan) publish(out *initializationCalleeRegistry) {
	if plan == nil {
		return
	}
	rows := []initializationDemandOutcome{}
	keys := []string{}
	for key := range plan.rows {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		rows = append(rows, *plan.rows[key])
	}
	*out.DemandOutcomes = rows
	*out.OmittedDemandOutcomeCount = 0
}

type initializationCalleeRegistry struct {
	Request                     map[string]interface{}         `json:"request"`
	Accounting                  *initializationWorkAccounting  `json:"accounting"`
	Kind                        string                         `json:"kind"`
	Version                     int                            `json:"version"`
	Scope                       string                         `json:"scope"`
	Complete                    bool                           `json:"complete"`
	Limits                      map[string]int                 `json:"limits"`
	SourcePackages              []repositoryEffectPackage      `json:"sourcePackages"`
	DependencyPackages          []packageBinding               `json:"dependencyPackages"`
	PackageArchives             []selectedPackageArchive       `json:"packageArchives"`
	Functions                   []initializationCalleeFunction `json:"functions"`
	RootRefs                    []repositoryEffectRef          `json:"rootRefs"`
	Refinements                 []initializationRefinement     `json:"refinements"`
	OmittedRoots                []repositoryEffectRef          `json:"omittedRoots"`
	OmittedRootCount            int                            `json:"omittedRootCount"`
	OmittedRootsTruncated       bool                           `json:"omittedRootsTruncated"`
	OmittedRefinementCount      int                            `json:"omittedRefinementCount"`
	Unknowns                    []string                       `json:"unknowns"`
	DemandOutcomes              *[]initializationDemandOutcome `json:"demandOutcomes,omitempty"`
	OmittedDemandOutcomeCount   *int                           `json:"omittedDemandOutcomeCount,omitempty"`
	UnrequestedInitializerCount *int                           `json:"unrequestedInitializerCount,omitempty"`
}

func emptyInitializationCallees() *initializationCalleeRegistry {
	out := &initializationCalleeRegistry{Kind: "GoInitializationCalleeEffects", Version: 2, Request: map[string]interface{}{"kind": "discovered-initializers-v1"}, Accounting: newInitializationAccounting(), Scope: "initializer-invocation-effects-v1", Limits: map[string]int{"maxRoots": 1024, "maxFunctions": 2048, "maxPackages": 128, "maxASTNodes": 20000, "maxClosureDepth": 16, "maxRefinements": 4096, "maxBytes": 1048576, "maxOmittedRootAudit": 1024, "maxRefinementAttempts": 4096, "maxOptionalEvaluationNodes": 8388608, "maxRootOutcomeAudit": 1024, "maxInitializerOutcomeAudit": 4096}, SourcePackages: []repositoryEffectPackage{}, DependencyPackages: []packageBinding{}, PackageArchives: []selectedPackageArchive{}, Functions: []initializationCalleeFunction{}, RootRefs: []repositoryEffectRef{}, Refinements: []initializationRefinement{}, OmittedRoots: []repositoryEffectRef{}, Unknowns: []string{}}
	if initializationDemand != nil {
		out.Version = 3
		out.Request = initializationDemand.header()
		rows := []initializationDemandOutcome{}
		omitted, unrequested := len(initializationDemand.ordered()), 0
		out.DemandOutcomes = &rows
		out.OmittedDemandOutcomeCount = &omitted
		out.UnrequestedInitializerCount = &unrequested
		out.Accounting.Work.Limit = initializationDemand.WorkAllowance
	}
	return out
}
func initializationRefKey(ref repositoryEffectRef) string {
	raw, _ := json.Marshal([]string{ref.Domain, ref.Authority, ref.Function})
	return string(raw)
}
func initializationSame(a, b interface{}) bool {
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	return string(x) == string(y)
}

func initializationCalleeEffects(listed []listedPackage, receipts []packageBinding, factsRaw, dependencyRaw, repositoryRaw []byte, arch string, baseline []initializationPackage, providers map[string]initializationProvider, known map[string]repositoryEffectRef, discovery *initializationDiscovery, remaining int) *initializationCalleeRegistry {
	out := emptyInitializationCallees()
	if remaining > 1048576 {
		remaining = 1048576
	}
	empty, _ := json.Marshal(out)
	if len(empty) > remaining {
		fmt.Fprintln(os.Stderr, "initialization callee capability unavailable: baseline envelope budget")
		return nil
	}
	unavailable := func(reason string) *initializationCalleeRegistry {
		value := emptyInitializationCallees()
		value.Unknowns = []string{reason}
		raw, _ := json.Marshal(value)
		if len(raw) > remaining {
			return nil
		}
		return value
	}
	var facts repositoryEffectFacts
	if json.Unmarshal(factsRaw, &facts) != nil {
		return unavailable("initializer-callee-compiler-decode-unavailable")
	}
	var ownership struct {
		DirectState struct{ Packages []struct{ Package string } }
	}
	if json.Unmarshal(factsRaw, &ownership) != nil {
		return unavailable("initializer-callee-ownership-decode-unavailable")
	}
	repositoryOwned := map[string]bool{}
	for _, p := range ownership.DirectState.Packages {
		repositoryOwned[p.Package] = true
	}
	var dep struct {
		Effects                 struct{ Functions []functionEffect }
		SelectedPackageArchives struct {
			Complete bool
			Packages []selectedPackageArchive
		}
	}
	var repo struct {
		Functions, DependencyExtensions []initializationRepositoryFunction
		RepositoryPackages              []repositoryEffectPackage
	}
	if json.Unmarshal(dependencyRaw, &dep) != nil {
		return unavailable("initializer-callee-dependency-decode-unavailable")
	}
	if json.Unmarshal(repositoryRaw, &repo) != nil {
		return unavailable("initializer-callee-repository-decode-unavailable")
	}
	unknown := map[string]bool{}
	if discovery.exhausted {
		unknown["initializer-callee-discovery-work-budget"] = true
	}
	if !dep.SelectedPackageArchives.Complete {
		out.Unknowns = []string{"initializer-callee-archive-identity-unavailable"}
		return out
	}
	exports := map[string]listedPackage{}
	external := map[string]packageBinding{}
	archives := map[string]selectedPackageArchive{}
	for _, p := range listed {
		exports[p.ImportPath] = p
	}
	for _, p := range receipts {
		external[p.ImportPath] = p
	}
	for _, p := range dep.SelectedPackageArchives.Packages {
		archives[p.ImportPath] = p
	}
	root, rootErr := filepath.Abs(os.Args[1])
	must(rootErr)
	sources := initializationRepositoryReceipts(listed, external, facts.SourceDigests)
	symbols := map[string]repositoryEffectSymbol{}
	for _, s := range facts.Symbols {
		symbols[s.ID] = s
	}
	refFor := func(id string) repositoryEffectRef {
		domain := "dependency"
		if cut := strings.IndexByte(id, '#'); cut > 0 {
			if repositoryOwned[id[:cut]] {
				domain = "repository"
			}
		}
		return repositoryEffectRef{Domain: domain, Authority: "initialization-effects", Function: id}
	}
	a := &effectAnalyzer{retainInitializerUnits: true, fset: token.NewFileSet(), sizes: types.SizesFor("gc", arch), listed: exports, bindings: map[string]packageBinding{}, loaded: map[string]*effectPackage{}, results: map[string]*functionEffect{}, visiting: map[string]bool{}, foreign: map[string]*functionEffect{}, accessed: map[string]bool{}}
	if a.sizes == nil {
		out.Unknowns = []string{"initializer-callee-architecture-unavailable"}
		return out
	}
	for k, p := range external {
		a.bindings[k] = p
	}
	for k, p := range sources {
		a.bindings[k] = packageBinding{ImportPath: k, SourceDigest: p.SourceDigest}
	}
	a.importer = importer.ForCompiler(a.fset, "gc", func(path string) (io.ReadCloser, error) {
		p, ok := exports[path]
		if !ok || p.Export == "" {
			return nil, fmt.Errorf("selected compiler export unavailable")
		}
		return os.Open(p.Export)
	})
	prior := map[string][]functionEffect{}
	oldRegistry := map[string]initializationBaselineFunction{}
	register := func(ref repositoryEffectRef, summary functionEffect, calls []repositoryEffectRef) bool {
		if (ref.Authority == "dependency-effects" && ref.Domain != "dependency") || (ref.Authority != "dependency-effects" && ref.Authority != "repository-effects") || (ref.Domain != "dependency" && ref.Domain != "repository") || ref.Function != summary.ID {
			return false
		}
		key := initializationRefKey(ref)
		if _, duplicate := oldRegistry[key]; duplicate {
			return false
		}
		oldRegistry[key] = initializationBaselineFunction{summary: summary, calls: calls}
		prior[summary.ID] = append(prior[summary.ID], summary)
		return true
	}
	for _, f := range dep.Effects.Functions {
		refs := []repositoryEffectRef{}
		for _, id := range f.Calls {
			refs = append(refs, repositoryEffectRef{Domain: "dependency", Authority: "dependency-effects", Function: id})
		}
		if !register(repositoryEffectRef{Domain: "dependency", Authority: "dependency-effects", Function: f.ID}, f, refs) {
			return unavailable("initializer-callee-baseline-registry-conflict")
		}
	}
	for _, f := range append(repo.Functions, repo.DependencyExtensions...) {
		// The explicit repository decoder retains full call authority. These
		// objects must never be coerced to the dependency analyzer's string IDs.
		if !register(repositoryEffectRef{Domain: f.Domain, Authority: "repository-effects", Function: f.ID}, f.functionEffect, f.Calls) {
			return unavailable("initializer-callee-baseline-registry-conflict")
		}
	}
	checkedLeaves := map[string]bool{}
	checkingLeaves := map[string]bool{}
	var closedLeaf func(repositoryEffectRef) bool
	closedLeaf = func(ref repositoryEffectRef) bool {
		key := initializationRefKey(ref)
		if value, done := checkedLeaves[key]; done {
			return value
		}
		if checkingLeaves[key] {
			return false
		}
		entry, exists := oldRegistry[key]
		if !exists || entry.summary.Status != "verified" || entry.summary.NonlocalState != "none" || len(entry.summary.Reasons) != 0 {
			checkedLeaves[key] = false
			return false
		}
		checkingLeaves[key] = true
		closed := true
		for _, child := range entry.calls {
			if !closedLeaf(child) {
				closed = false
				break
			}
		}
		delete(checkingLeaves, key)
		checkedLeaves[key] = closed
		return closed
	}
	for id, ref := range known {
		if !closedLeaf(ref) {
			continue
		}
		copy := oldRegistry[initializationRefKey(ref)].summary
		copy.Calls = []string{}
		copy.InputWrites = inputWriteEvidence{Version: 1, Writes: []inputWrite{}, Unknowns: []string{"initialization-invocation-only-foreign-leaf"}}
		copy.ResultAliases = resultAliasEvidence{Version: 1, Aliases: []resultAlias{}, Unknowns: []string{"initialization-invocation-only-foreign-leaf"}}
		a.foreign[id] = &copy
	}
	demandPlan := prepareRequestedInitializers(a, baseline, providers, known, discovery, out)
	refinementBaseline := baseline
	if demandPlan != nil {
		refinementBaseline = demandPlan.packages
		if discovery.exhausted {
			unknown["initializer-request-discovery-work-budget"] = true
		}
	}
	rootSet := map[string]bool{}
	for _, p := range refinementBaseline {
		for _, i := range p.Initializers {
			for id := range discovery.roots[i.ID] {
				rootSet[id] = true
			}
		}
	}
	roots := effectSorted(rootSet)
	sort.Slice(roots, func(i, j int) bool {
		if demandPlan != nil && demandPlan.rootPriority[roots[i]] != demandPlan.rootPriority[roots[j]] {
			return demandPlan.rootPriority[roots[i]] < demandPlan.rootPriority[roots[j]]
		}
		return initializationRefKey(refFor(roots[i])) < initializationRefKey(refFor(roots[j]))
	})
	checked := map[string]bool{}
	verifyPackage := func(path string) bool {
		p, ok := exports[path]
		archive, bound := archives[path]
		if !ok || !bound || p.BuildID != archive.BuildID || p.Export == "" || archive.ExportDigest == nil {
			return false
		}
		exportBytes, readError := os.ReadFile(p.Export)
		if readError != nil || digest(exportBytes) != *archive.ExportDigest {
			return false
		}
		if receipt, ok := external[path]; ok {
			selected := map[string]sourceFile{}
			for _, f := range receipt.Files {
				selected[f.Path] = f
				if filepath.IsAbs(f.Path) || !within(p.Dir, filepath.Join(p.Dir, f.Path)) {
					return false
				}
				body, e := os.ReadFile(filepath.Join(p.Dir, f.Path))
				if e != nil || digest(body) != f.Digest {
					return false
				}
			}
			for _, name := range p.GoFiles {
				f, ok := selected[filepath.ToSlash(name)]
				if !ok || f.Kind != "go" {
					return false
				}
			}
			return true
		}
		source, ok := sources[path]
		if !ok {
			return false
		}
		for _, f := range source.Files {
			body, e := os.ReadFile(filepath.Join(root, f.Path))
			if e != nil || digest(body) != f.Digest {
				return false
			}
		}
		return true
	}
	records := map[string]initializationCalleeFunction{}
	buildRecord := func(id string) (initializationCalleeFunction, bool) {
		if record, ok := records[id]; ok {
			return record, true
		}
		f := a.results[id]
		if f == nil || f.Status != "verified" || f.NonlocalState != "none" || len(f.Reasons) != 0 || f.ResultCount == nil {
			return initializationCalleeFunction{}, false
		}
		if !checked[f.Package] {
			if !verifyPackage(f.Package) {
				return initializationCalleeFunction{}, false
			}
			checked[f.Package] = true
		}
		loaded := a.loaded[f.Package]
		if loaded == nil {
			return initializationCalleeFunction{}, false
		}
		decl, ok := loaded.decls[id]
		if !ok || decl.fn.Body == nil {
			return initializationCalleeFunction{}, false
		}
		start, end := a.fset.PositionFor(decl.fn.Pos(), false), a.fset.PositionFor(decl.fn.End(), false)
		if start.Offset < 0 || end.Offset > len(decl.body) || start.Offset >= end.Offset {
			return initializationCalleeFunction{}, false
		}
		ref := refFor(id)
		path := decl.file
		var symbol *repositoryEffectSymbol
		if ref.Domain == "repository" {
			source := sources[f.Package]
			path = filepath.ToSlash(filepath.Join(source.Directory, decl.file))
			s, ok := symbols[id]
			if !ok || s.Path != path || s.StartLine != a.fset.PositionFor(decl.fn.Body.Lbrace, false).Line || s.EndLine != a.fset.PositionFor(decl.fn.End(), false).Line || facts.SourceDigests[path] != digest(decl.body) {
				return initializationCalleeFunction{}, false
			}
			copy := s
			symbol = &copy
		}
		r := initializationCalleeFunction{Domain: ref.Domain, ID: id, Package: f.Package, PackageSourceDigest: f.PackageSourceDigest, Symbol: symbol, Path: path, FileDigest: digest(decl.body), BodyDigest: digest(decl.body[start.Offset:end.Offset]), StartOffset: start.Offset, EndOffset: end.Offset, StartLine: start.Line, EndLine: end.Line, Receiver: f.Receiver, ParameterCount: f.ParameterCount, ResultCount: *f.ResultCount, Status: "verified", NonlocalState: "none", ControlEffects: "may-panic-or-diverge", InputInfluence: "all-arguments-and-receiver", Calls: []repositoryEffectRef{}, Reasons: []string{}}
		for _, old := range prior[id] {
			if old.Path != "" && (old.Path != r.Path || old.FileDigest != r.FileDigest || old.BodyDigest != r.BodyDigest || old.StartOffset != r.StartOffset || old.EndOffset != r.EndOffset || old.Receiver != r.Receiver || old.ParameterCount != r.ParameterCount || old.ResultCount == nil || *old.ResultCount != r.ResultCount) {
				return initializationCalleeFunction{}, false
			}
		}
		for _, child := range f.Calls {
			ref, ok := known[child]
			if !ok {
				ref = refFor(child)
			}
			r.Calls = append(r.Calls, ref)
		}
		sort.Slice(r.Calls, func(i, j int) bool { return initializationRefKey(r.Calls[i]) < initializationRefKey(r.Calls[j]) })
		records[id] = r
		return r, true
	}
	admitted := map[string]bool{}
	newCerts := map[string]repositoryEffectRef{}
	for k, v := range known {
		newCerts[k] = v
	}
	materialize := func(ids map[string]bool) {
		out.Functions = []initializationCalleeFunction{}
		out.SourcePackages = []repositoryEffectPackage{}
		out.DependencyPackages = []packageBinding{}
		out.PackageArchives = []selectedPackageArchive{}
		paths := map[string]bool{}
		for id := range ids {
			r := records[id]
			out.Functions = append(out.Functions, r)
			paths[r.Package] = true
		}
		sort.Slice(out.Functions, func(i, j int) bool {
			return initializationRefKey(refFor(out.Functions[i].ID)) < initializationRefKey(refFor(out.Functions[j].ID))
		})
		for _, path := range effectSorted(paths) {
			out.PackageArchives = append(out.PackageArchives, archives[path])
			if s, ok := sources[path]; ok {
				out.SourcePackages = append(out.SourcePackages, s)
			} else {
				out.DependencyPackages = append(out.DependencyPackages, external[path])
			}
		}
	}
	rootOutcome := func(ref repositoryEffectRef, outcome string, reasons []string) {
		var source *initializationRootSource
		if r, ok := records[ref.Function]; ok {
			source = &initializationRootSource{r.Package, r.Path, r.FileDigest, r.BodyDigest, r.StartOffset, r.EndOffset}
		} else if f := a.results[ref.Function]; f != nil && f.Path != "" && f.FileDigest != "" && f.BodyDigest != "" {
			path := f.Path
			if ref.Domain == "repository" {
				if receipt, ok := sources[f.Package]; ok {
					path = filepath.ToSlash(filepath.Join(receipt.Directory, path))
				} else {
					path = ""
				}
			}
			if path != "" {
				source = &initializationRootSource{f.Package, path, f.FileDigest, f.BodyDigest, f.StartOffset, f.EndOffset}
			}
		}
		out.Accounting.root(initializationRootOutcome{ref, source, outcome, reasons})
	}
	omit := func(ref repositoryEffectRef, reason, outcome string, reasons []string) {
		rootOutcome(ref, outcome, reasons)
		out.OmittedRootCount++
		if len(out.OmittedRoots) < 1024 {
			out.OmittedRoots = append(out.OmittedRoots, ref)
		} else {
			out.OmittedRootsTruncated = true
		}
		unknown[reason] = true
	}
	fits := func() bool {
		out.Unknowns = effectSorted(unknown)
		raw, _ := json.Marshal(out)
		for len(raw) > remaining-4096 && out.Accounting.trimAudit() {
			raw, _ = json.Marshal(out)
		}
		return len(raw) <= remaining-4096
	}
	for ordinal, id := range roots {
		ref := refFor(id)
		if ordinal >= 1024 {
			omit(ref, "initializer-callee-root-budget", "budget-unattempted", []string{"initializer-callee-root-budget"})
			continue
		}
		// Preflight all selected sources lazily; analyzed callees are checked again
		// before minting a record, and all retained packages after final analysis.
		_ = a.analyze(id)
		closure := map[string]bool{}
		visiting := map[string]bool{}
		var walk func(string, int) bool
		walk = func(current string, depth int) bool {
			if depth > 16 || visiting[current] {
				return false
			}
			if _, leaf := known[current]; leaf {
				return a.foreign[current] != nil
			}
			if closure[current] {
				return true
			}
			r, ok := buildRecord(current)
			if !ok {
				return false
			}
			visiting[current] = true
			for _, c := range r.Calls {
				if !walk(c.Function, depth+1) {
					delete(visiting, current)
					return false
				}
			}
			delete(visiting, current)
			closure[current] = true
			return true
		}
		if !walk(id, 0) {
			status, reasons := initializationRootAnalysisOutcome(a, id)
			omit(ref, "initializer-callee-closure-unavailable", status, reasons)
			continue
		}
		candidate := map[string]bool{}
		for k := range admitted {
			candidate[k] = true
		}
		for k := range closure {
			candidate[k] = true
		}
		previous := out.RootRefs
		out.RootRefs = append(append([]repositoryEffectRef{}, previous...), ref)
		materialize(candidate)
		if len(out.PackageArchives) > 128 || !fits() {
			out.RootRefs = previous
			materialize(admitted)
			omit(ref, "initializer-callee-admission-budget", "native-delivery-omitted", []string{"initializer-callee-admission-budget"})
			continue
		}
		admitted = candidate
		newCerts[id] = ref
		rootOutcome(ref, "verified", []string{})
	}
	// Root analysis and source-backed record materialization are now complete.
	// Later missing-root explanations use value summaries only; no subsequent
	// root analysis or declaration lookup is allowed in the refinement phase.
	// Keep exactly the resident packages that can service a requested RHS batch.
	// Preserve accessed/results so releasing ASTs never resets analysis budgets.
	residentNeeded := map[string]bool{}
	for _, p := range refinementBaseline {
		for _, item := range p.Initializers {
			if item.Kind != "variable" || item.Evaluation.Status != "unknown" || (demandPlan == nil && len(discovery.roots[item.ID]) == 0) {
				continue
			}
			ready := true
			for id := range discovery.roots[item.ID] {
				if _, ok := newCerts[id]; !ok {
					ready = false
					break
				}
			}
			if ready {
				residentNeeded[p.Package] = true
				break
			}
		}
	}
	for path := range a.loaded {
		if !residentNeeded[path] {
			delete(a.loaded, path)
			if demandPlan != nil {
				delete(demandPlan.residents, path)
			}
		}
	}
	// Root omission metadata is itself bounded; reserve it before refinements.
	out.Unknowns = effectSorted(unknown)
	meter := &initializationWorkMeter{discovery: discovery.work}
	if initializationDemand != nil {
		meter.limit = initializationDemand.WorkAllowance
		meter.reserved = initializationStartupBudget - initializationStartupRemaining
	}
	refinedPackages := map[string]bool{}
	for _, p := range refinementBaseline {
		var resident *initializationUnitEvaluator
		residentReason := ""
		residentAttempted := false
		for _, old := range p.Initializers {
			if old.Kind != "variable" || old.Evaluation.Status != "unknown" || (demandPlan == nil && len(discovery.roots[old.ID]) == 0) {
				continue
			}
			outcome := initializationUnitOutcome{Package: p.Package, Initializer: old.ID, BodyDigest: old.BodyDigest, Reasons: []string{}}
			record := func(status string, reasons []string) {
				outcome.Outcome = status
				outcome.Reasons = reasons
				demandPlan.record(p.Package, old.ID, status, reasons)
				out.Accounting.unit(outcome)
				if status != "verified" {
					out.OmittedRefinementCount++
				}
			}
			if discovery.attempts >= 4096 {
				unknown["initializer-callee-refinement-attempt-budget"] = true
				record("budget-unattempted", []string{"initializer-callee-refinement-attempt-budget"})
				continue
			}
			discovery.attempts++
			// Missing root proof is not a completed semantic evaluation of this RHS.
			ready := true
			missing := map[string]bool{}
			for id := range discovery.roots[old.ID] {
				if _, ok := newCerts[id]; !ok {
					ready = false
					_, reasons := initializationRootAnalysisOutcome(a, id)
					for _, reason := range reasons {
						missing[reason] = true
					}
				}
			}
			if !ready {
				record("prerequisite-unavailable", effectSorted(missing))
				continue
			}
			if meter.discovery+meter.prescan+meter.evaluation >= meter.allowance() {
				unknown["initializer-callee-evaluation-work-budget"] = true
				record("budget-unattempted", []string{"initializer-callee-evaluation-work-budget"})
				continue
			}
			if !residentAttempted {
				residentAttempted = true
				if !verifyPackage(p.Package) {
					residentReason = "initializer-resident-source-archive-unavailable"
				} else {
					if demandPlan != nil {
						resident = demandPlan.residents[p.Package]
						if resident == nil {
							residentReason = "initializer-request-resident-unavailable"
						}
					} else {
						resident, residentReason = newInitializationUnitEvaluator(a, exports[p.Package], p, providers)
					}
				}
			}
			if resident == nil {
				status := "prerequisite-unavailable"
				if strings.Contains(residentReason, "budget") {
					status = "budget-unattempted"
				}
				record(status, []string{residentReason})
				continue
			}
			refinedPackages[p.Package] = true
			beforeScan, beforeEval := meter.prescan, meter.evaluation
			evaluation, reason := resident.evaluate(old.ID, newCerts, meter)
			outcome.PrescanNodes = meter.prescan - beforeScan
			outcome.EvaluationNodes = meter.evaluation - beforeEval
			if reason != "" {
				record("prerequisite-unavailable", []string{reason})
				continue
			}
			if meter.exhausted {
				unknown["initializer-callee-evaluation-work-budget"] = true
				record("budget-incomplete", []string{"initializer-callee-evaluation-work-budget"})
				continue
			}
			if evaluation.Status != "verified" || len(evaluation.Reasons) != 0 {
				status := "analyzed-unsupported"
				for _, reason := range evaluation.Reasons {
					if strings.Contains(reason, "budget") {
						status = "budget-incomplete"
					}
				}
				record(status, evaluation.Reasons)
				continue
			}
			if !initializationSame(evaluation.Reads, old.Evaluation.Reads) || !initializationSame(evaluation.ImportedReads, old.Evaluation.ImportedReads) {
				record("prerequisite-unavailable", []string{"initializer-refinement-read-witness-mismatch"})
				continue
			}
			calls := map[string]bool{}
			for _, ref := range evaluation.Calls {
				calls[initializationRefKey(ref)] = true
			}
			preserved := true
			for _, ref := range old.Evaluation.Calls {
				preserved = preserved && calls[initializationRefKey(ref)]
			}
			if !preserved {
				record("prerequisite-unavailable", []string{"initializer-refinement-call-authority-mismatch"})
				continue
			}
			out.Refinements = append(out.Refinements, initializationRefinement{p.Package, old.ID, old.BodyDigest, evaluation})
			if len(out.Refinements) > 4096 || !fits() {
				out.Refinements = out.Refinements[:len(out.Refinements)-1]
				unknown["initializer-callee-refinement-admission-budget"] = true
				record("native-delivery-omitted", []string{"initializer-callee-refinement-admission-budget"})
				continue
			}
			record("verified", []string{})
		}
		// The unique package batch is finished. All same/disjoint RHS requests
		// above shared this context; only serialized witnesses survive the batch.
		// Keep importer identity and accessed/results accounting unchanged.
		delete(a.loaded, p.Package)
		if demandPlan != nil {
			delete(demandPlan.residents, p.Package)
		}
	}
	demandPlan.publish(out)
	if demandPlan != nil {
		sort.Slice(out.RootRefs, func(i, j int) bool {
			return initializationRefKey(out.RootRefs[i]) < initializationRefKey(out.RootRefs[j])
		})
		sort.Slice(out.OmittedRoots, func(i, j int) bool {
			return initializationRefKey(out.OmittedRoots[i]) < initializationRefKey(out.OmittedRoots[j])
		})
	}
	out.Accounting.Work = initializationWorkCounts{meter.allowance(), meter.discovery, meter.prescan, meter.evaluation, meter.discovery + meter.prescan + meter.evaluation}
	for path := range refinedPackages {
		if !verifyPackage(path) {
			panic("initialization resident source/archive changed during refinement")
		}
	}
	sort.Slice(out.Accounting.RootOutcomes, func(i, j int) bool {
		return initializationRefKey(out.Accounting.RootOutcomes[i].Root) < initializationRefKey(out.Accounting.RootOutcomes[j].Root)
	})
	sort.Slice(out.Accounting.InitializerOutcomes, func(i, j int) bool {
		a, b := out.Accounting.InitializerOutcomes[i], out.Accounting.InitializerOutcomes[j]
		x, _ := json.Marshal([]string{a.Package, a.Initializer})
		y, _ := json.Marshal([]string{b.Package, b.Initializer})
		return string(x) < string(y)
	})

	for _, archive := range out.PackageArchives {
		if !verifyPackage(archive.ImportPath) {
			panic("initialization callee selected source/archive changed during analysis")
		}
	}
	sort.Slice(out.Refinements, func(i, j int) bool {
		a, b := out.Refinements[i], out.Refinements[j]
		x, _ := json.Marshal([]string{a.Package, a.Initializer})
		y, _ := json.Marshal([]string{b.Package, b.Initializer})
		return string(x) < string(y)
	})
	out.Unknowns = effectSorted(unknown)
	// Bound audit metadata independently; trim only the omission audit, never
	// successful function/refinement authority, as later omissions accumulate.
	for {
		raw, _ := json.Marshal(out)
		if len(raw) <= remaining {
			break
		}
		if out.DemandOutcomes != nil && len(*out.DemandOutcomes) > 0 {
			*out.DemandOutcomes = (*out.DemandOutcomes)[:len(*out.DemandOutcomes)-1]
			*out.OmittedDemandOutcomeCount++
			continue
		}
		if out.Accounting.trimAudit() {
			continue
		}
		if len(out.OmittedRoots) == 0 {
			fmt.Fprintln(os.Stderr, "initialization callee capability unavailable: metadata envelope budget")
			return nil
		}
		out.OmittedRoots = out.OmittedRoots[:len(out.OmittedRoots)-1]
		out.OmittedRootsTruncated = true
	}
	return out
}

func initializationRootAnalysisOutcome(a *effectAnalyzer, id string) (string, []string) {
	reasons := map[string]bool{}
	seen := map[string]bool{}
	var inspect func(string, int)
	inspect = func(id string, depth int) {
		if depth > 16 {
			reasons["initializer-callee-closure-depth-budget"] = true
			return
		}
		if seen[id] {
			return
		}
		seen[id] = true
		if a.foreign[id] != nil {
			return
		}
		f := a.results[id]
		if f == nil {
			if len(a.results) >= effectMaxFunctions {
				reasons["function-analysis-budget"] = true
			} else {
				reasons["callee-analysis-unavailable"] = true
			}
			return
		}
		for _, r := range f.Reasons {
			reasons[r] = true
		}
		if f.Status == "verified" && f.NonlocalState != "none" {
			reasons["initializer-callee-nonlocal-effects-unsupported"] = true
		}
		for _, child := range f.Calls {
			inspect(child, depth+1)
		}
	}
	inspect(id, 0)
	if len(reasons) == 0 {
		reasons["initializer-callee-proof-or-source-unavailable"] = true
	}
	status := "analyzed-unsupported"
	for reason := range reasons {
		if strings.Contains(reason, "unavailable") || strings.Contains(reason, "failed") || strings.Contains(reason, "mismatch") {
			status = "prerequisite-unavailable"
		}
	}
	for reason := range reasons {
		if strings.Contains(reason, "budget") {
			status = "budget-incomplete"
		}
	}
	return status, effectSorted(reasons)
}

type initializationDiscovery struct {
	requested      bool
	roots          map[string]map[string]bool
	work, attempts int
	exhausted      bool
}

// Repository records have authority-qualified calls; dependency records have
// string call IDs. Embedding preserves declaration metadata without conflating
// those two distinct wire protocols.
type initializationRepositoryFunction struct {
	functionEffect
	Domain string                `json:"domain"`
	Calls  []repositoryEffectRef `json:"calls"`
}
type initializationBaselineFunction struct {
	summary functionEffect
	calls   []repositoryEffectRef
}

// Ordered startup uses the resident carrier evaluator/CFG. These roots are an
// additive authority domain: legacy carrier units cannot admit them.
type initializationStartupRoot struct {
	ID         string            `json:"id"`
	Kind       string            `json:"kind"`
	Owner      string            `json:"owner"`
	Order      int               `json:"order"`
	Invocation string            `json:"invocation"`
	Source     carrierFlowSource `json:"source"`
	Type       string            `json:"type"`
	Variable   *string           `json:"variable"`
	Block      *int              `json:"block"`
}
type initializationStartupExecution struct {
	BoundedLoops         []map[string]interface{} `json:"boundedLoops,omitempty"`
	CallbackCalleeSource *carrierFlowSource       `json:"callbackCalleeSource,omitempty"`
	ID                   string                   `json:"id"`
	Owner                string                   `json:"owner"`
	Order                int                      `json:"order"`
	Kind                 string                   `json:"kind"`
	Source               carrierFlowSource        `json:"source"`
	DeclarationDigest    string                   `json:"declarationDigest"`
	Signature            string                   `json:"signature"`
	Parent               *string                  `json:"parent"`
	CallSource           *carrierFlowSource       `json:"callSource"`
	Targets              []string                 `json:"targets"`
	EntryState           carrierFlowState         `json:"entryState"`
	NormalExitState      carrierFlowState         `json:"normalExitState"`
	NormalExits          []int                    `json:"normalExits"`
	Flow                 carrierFlowResult        `json:"flow"`
	Slots                []carrierAdapterSlot     `json:"slots"`
	Unknowns             []string                 `json:"unknowns"`
}
type initializationStartupSource struct {
	Path          string `json:"path"`
	FileDigest    string `json:"fileDigest"`
	ContentBase64 string `json:"contentBase64"`
}
type initializationStartupPrerequisite struct {
	Package      string `json:"package"`
	SourceDigest string `json:"sourceDigest"`
	FlowDigest   string `json:"flowDigest"`
}
type initializationStartupFlow struct {
	Prerequisites  []initializationStartupPrerequisite `json:"prerequisites"`
	Prefix         *initializationStartupPrerequisite  `json:"prefix"`
	Sources        []initializationStartupSource       `json:"sources"`
	Kind           string                              `json:"kind"`
	Version        int                                 `json:"version"`
	Scope          string                              `json:"scope"`
	Complete       bool                                `json:"complete"`
	PolicyDigest   string                              `json:"policyDigest"`
	ScheduleDigest string                              `json:"scheduleDigest"`
	Roots          []initializationStartupRoot         `json:"roots"`
	Executions     []initializationStartupExecution    `json:"executions"`
	FinalState     carrierFlowState                    `json:"finalState"`
	Work           int                                 `json:"work"`
	Unknowns       []string                            `json:"unknowns"`
}
type initializationStartupSession struct {
	foreignRoots      map[string]initializationStartupRoot
	foreignSlots      map[string]carrierAdapterSlot
	callbackFunctions map[string]*types.Func
	aggregateTypes    map[string]types.Type
	out               *initializationStartupFlow
	pkg               *types.Package
	fs                *token.FileSet
	info              *types.Info
	files             []*ast.File
	bodies            map[*ast.File][]byte
	paths             map[*ast.File]string
	functions         map[*types.Func]*ast.FuncDecl
	roots             map[string]initializationStartupRoot
	executions        map[string]initializationStartupExecution
	active            map[*types.Func]bool
	currentOrder      int
	depth             int
	cap               *carrierAdapterCapability
}

func (s *initializationStartupSession) source(n ast.Node) carrierFlowSource {
	f := s.fs.File(n.Pos())
	p, q := s.fs.PositionFor(n.Pos(), false), s.fs.PositionFor(n.End(), false)
	for _, file := range s.files {
		if s.fs.File(file.Pos()) == f {
			return carrierFlowSource{s.paths[file], digest(s.bodies[file]), p.Offset, q.Offset, p.Line, q.Line, p.Column, q.Column}
		}
	}
	panic(carrierFlowLimit{"startup-source-unavailable"})
}
func (s *initializationStartupSession) root(kind, owner, invocation string, n ast.Node, typ types.Type, variable *string, block *int) carrierFlowValue {
	s.consume(1)
	source := s.source(n)
	b := -1
	if block != nil {
		b = *block
	}
	id := fmt.Sprintf("%s#startup:%s:%s:%s:%d:%d", s.pkg.Path(), kind, invocation, source.Path, source.StartOffset, b)
	if len(s.roots) >= 4096 {
		panic(carrierFlowLimit{"startup-root-budget"})
	}
	r := initializationStartupRoot{id, kind, owner, s.currentOrder, invocation, source, evaluationType(typ), variable, block}
	s.roots[id] = r
	role := "value-dependency"
	if kind == "allocation" || kind == "cell" {
		role = "carrier"
	}
	return carrierFlowValue{Origins: []carrierFlowOrigin{{Role: role, Kind: "startup-" + kind, Root: id, Type: r.Type, Declaration: source, Steps: []carrierFlowStep{}}}, Unknowns: []string{}}
}
func (s *initializationStartupSession) allow(o carrierFlowOrigin) bool {
	r, ok := s.roots[o.Root]
	if !ok {
		r, ok = s.foreignRoots[o.Root]
	}
	return ok && o.Kind == "startup-"+r.Kind && o.Type == r.Type && o.Declaration == r.Source && o.Call == nil
}
func (s *initializationStartupSession) consume(n int) {
	if s.out.Work+n > initializationStartupRemaining {
		panic(carrierFlowLimit{"startup-work-budget"})
	}
	s.out.Work += n
}
func startupStateCopy(state carrierFlowState) carrierFlowState {
	out := carrierFlowState{}
	for k, v := range state {
		out[k] = v
	}
	return out
}
func (s *initializationStartupSession) context(owner string, node ast.Node, body *ast.BlockStmt, sig *types.Signature) *evaluationContext {
	src := s.source(node)
	c := &evaluationContext{fset: s.fs, info: s.info, owner: owner, packagePath: s.pkg.Path(), path: src.Path, fileDigest: src.FileDigest, body: body, signature: sig, work: &evaluationWork{}, formals: map[types.Object]map[string]interface{}{}, locals: map[types.Object]*evaluationLocal{}, invalidFormals: map[types.Object]bool{}, parsedFiles: map[*token.File]bool{}}
	for _, f := range s.files {
		c.parsedFiles[s.fs.File(f.Pos())] = true
	}
	c.declarations = func(pos token.Pos, length int) *evaluationDeclaration {
		for _, f := range s.files {
			if s.fs.File(f.Pos()) == s.fs.File(pos) {
				p, q := s.fs.PositionFor(pos, false), s.fs.PositionFor(pos+token.Pos(length), false)
				return &evaluationDeclaration{Path: s.paths[f], FileDigest: digest(s.bodies[f]), Source: evaluationRange{StartOffset: p.Offset, EndOffset: q.Offset, StartLine: p.Line, EndLine: q.Line, StartColumn: p.Column, EndColumn: q.Column}}
			}
		}
		return nil
	}
	return c
}
func (s *initializationStartupSession) execute(id, owner, kind string, node ast.Node, body *ast.BlockStmt, rhs ast.Expr, lhs []ast.Expr, sig *types.Signature, initial carrierFlowState, formals map[*types.Var]carrierFlowValue, parent *string, callSource *carrierFlowSource) (carrierFlowState, []carrierFlowValue) {
	s.depth++
	defer func() { s.depth-- }()
	if s.depth > 16 || len(s.executions) >= 256 {
		panic(carrierFlowLimit{"startup-execution-budget"})
	}
	c := s.context(owner, node, body, sig)
	a := &carrierResidentAdapter{aggregateTypes: s.aggregateTypes, c: c, cap: s.cap, unit: &carrierAdapterUnit{Owner: owner}, slots: map[string]carrierAdapterSlot{}, objects: map[types.Object]string{}, escaped: map[types.Object]bool{}, calls: map[string]carrierAdapterCall{}}
	if len(initial) > 1024 {
		panic(carrierFlowLimit{"startup-state-slot-budget"})
	}
	s.consume(len(initial))
	initial = startupStateCopy(initial)
	for obj, val := range formals {
		index := 0
		if sig != nil {
			for i := 0; i < sig.Params().Len(); i++ {
				if sig.Params().At(i) == obj {
					index = i
					break
				}
			}
		}
		c.formals[obj] = map[string]interface{}{"kind": "formal", "id": evaluationObjectID(c, obj), "owner": owner, "formalKind": "argument", "index": index}
		initial[a.rootSlot(obj)] = val
	}
	// All real package variables share declaration identities across invocations.
	for _, name := range s.pkg.Scope().Names() {
		if obj, ok := s.pkg.Scope().Lookup(name).(*types.Var); ok {
			a.rootSlot(obj)
		}
	}
	loopNodes := map[ast.Node]bool{}
	orderUnavailable := map[ast.Expr]bool{}
	stack := []bool{}
	ast.Inspect(node, func(n ast.Node) bool {
		if n == nil {
			stack = stack[:len(stack)-1]
			return true
		}
		s.consume(1)
		if returned, ok := n.(*ast.ReturnStmt); ok && len(returned.Results) > 1 {
			effectful := false
			for _, e := range returned.Results {
				if s.operandCall(e) {
					effectful = true
				}
			}
			if effectful {
				for _, e := range returned.Results {
					orderUnavailable[e] = true
				}
			}
		}
		loop := len(stack) > 0 && stack[len(stack)-1]
		switch n.(type) {
		case *ast.ForStmt, *ast.RangeStmt:
			loop = true
		}
		stack = append(stack, loop)
		if loop {
			loopNodes[n] = true
		}
		if _, stored := n.(*ast.FuncLit); stored {
			stack = stack[:len(stack)-1]
			return false
		}
		return true
	})
	a.valueOverride = func(v *carrierFlowVisit, e ast.Expr) ([]carrierFlowValue, bool) {
		if orderUnavailable[e] {
			v.Havoc("startup-result-order-unavailable")
		}
		if loopNodes[e] {
			if call, ok := evaluationUnparen(e).(*ast.CallExpr); ok && !s.info.Types[call.Fun].IsType() {
				if _, builtin := effectObject(call.Fun, s.info).(*types.Builtin); !builtin {
					v.Havoc("startup-loop-call-context-unavailable")
					return nil, false
				}
			}
			allocation := false
			switch x := evaluationUnparen(e).(type) {
			case *ast.CompositeLit:
				allocation = evaluationStorage(s.info.TypeOf(x), 0) != "value-only"
			case *ast.CallExpr:
				kind, _, _ := goAllocationOperands(x, s.info)
				allocation = kind != ""
			}
			if allocation {
				v.Havoc("startup-loop-allocation-unavailable")
				return nil, false
			}
		}
		return s.value(a, v, id, e)
	}
	a.locationOverride = func(v *carrierFlowVisit, e ast.Expr) ([]carrierFlowLocation, bool) { return s.locations(a, v, id, e) }
	stored := func(v *carrierFlowVisit, loc carrierFlowLocation, value carrierFlowValue, e ast.Expr) carrierFlowValue {
		if loc.Slot == "" {
			return value
		}
		b := v.Block
		tag := s.root("store", owner, id, e, c.info.TypeOf(e), nil, &b)
		if loc.Address != nil {
			value.Unknowns = carrierFlowStrings(append(value.Unknowns, loc.Address.Unknowns...))
		}
		return startupAnnotateValue(v, value, tag)
	}
	source := s.source(node)
	targets := []string{}
	for _, e := range lhs {
		if x, ok := e.(*ast.Ident); ok && x.Name != "_" {
			targets = append(targets, evaluationObjectID(c, s.info.ObjectOf(x)))
		}
	}
	cfg := carrierFlowConfig{FiniteLoop: s.finiteLoop, StrongSharedLocation: func(loc carrierFlowLocation) bool {
		if loc.Address == nil || len(loc.Address.Unknowns) > 0 || strings.HasSuffix(loc.Slot, "/*") {
			return false
		}
		count := 0
		for _, origin := range loc.Address.Origins {
			if origin.Role == "carrier" {
				if origin.Kind != "startup-allocation" || !s.allow(origin) {
					return false
				}
				count++
			}
		}
		return count == 1
	}, Charge: func() { s.consume(1) }, Owner: owner, Path: source.Path, SourceDigest: source.FileDigest, BodyDigest: digest(s.bytes(node)), FileSet: s.fs, Info: s.info, Body: body, InitializerExpression: rhs, InitializerTargets: lhs, Initial: initial, AdditionalOrigin: s.allow, StoredValue: stored, WorkLimit: 65536 - s.out.Work, Evaluate: a.values, Locate: a.locate, UpdateParent: a.updateParent, ParentAffected: a.parentAffected, MergeAggregates: a.aggregateMerger(), MergeDispatch: a.dispatchMerger(), Coerce: a.dispatchCoercer(), PreserveDispatch: a.dispatchPreserver(), OperandEpoch: a.operandEpoch, EvaluateRange: a.rangeEvaluate, RangeValues: a.rangeValues, Unsupported: func(v *carrierFlowVisit, n ast.Node) { v.Havoc("startup-control-unsupported") }}
	if sig != nil {
		cfg.ResultCount = sig.Results().Len()
	}
	flow := analyzeGoCarrierFlow(cfg)
	reducer := &carrierFlowSolver{config: cfg, result: carrierFlowResult{Work: carrierFlowWork{Limit: 65536 - s.out.Work}}, unknowns: map[string]bool{}}
	merged := carrierFlowState{}
	exits := []int{}
	results := []carrierFlowValue{}
	first := true
	for _, b := range flow.Blocks {
		state, seen := flow.after[b.ID]
		if !seen || (b.Kind != "exit" && b.Kind != "return") {
			continue
		}
		exits = append(exits, b.ID)
		if first {
			merged = reducer.clone(state)
			first = false
		} else {
			merged = reducer.merge(merged, state)
		}
	}
	if sig != nil {
		for i := 0; i < sig.Results().Len(); i++ {
			values := []carrierFlowValue{}
			for _, r := range flow.Returns {
				if len(r.Values) > i {
					values = append(values, r.Values[i])
				} else {
					values = append(values, carrierFlowUnknown("startup-result-unavailable"))
				}
			}
			if len(values) == 0 {
				values = append(values, carrierFlowUnknown("startup-normal-return-unavailable"))
			}
			results = append(results, reducer.join(values...))
		}
	}
	unknowns := append([]string{}, flow.Unknowns...)
	if flow.SolverStatus != "fixed-point" || len(exits) == 0 {
		unknowns = append(unknowns, "startup-normal-exit-unavailable")
		merged = reducer.clone(initial)
		for k, v := range merged {
			merged[k] = reducer.join(v, carrierFlowUnknown("startup-normal-exit-unavailable"))
		}
	}
	// Any unsupported control/call can reach package storage; never resume with a
	// falsely exact later state merely because a local assignment overwrote it.
	if len(unknowns) > 0 {
		for k, value := range merged {
			merged[k] = reducer.join(value, carrierFlowValue{Origins: []carrierFlowOrigin{}, Unknowns: unknowns})
		}
	}
	slots := []carrierAdapterSlot{}
	keys := []string{}
	for k := range a.slots {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		slots = append(slots, a.slots[k])
	}
	signature := "initializer"
	if sig != nil {
		signature = evaluationType(sig)
	}
	row := initializationStartupExecution{nil, nil, id, owner, s.currentOrder, kind, source, digest(s.bytes(node)), signature, parent, callSource, targets, initial, merged, exits, flow, slots, carrierFlowStrings(unknowns)}
	for _, loop := range flow.finiteLoops {
		iterations := []map[string]interface{}{}
		for _, it := range loop.Iterations {
			iterations = append(iterations, map[string]interface{}{"value": it.Value, "condition": it.Blocks[2], "store": it.Blocks[1], "post": it.Blocks[0]})
		}
		declaration := loop.Statement.Init.(*ast.AssignStmt).Lhs[0]
		row.BoundedLoops = append(row.BoundedLoops, map[string]interface{}{"source": s.source(loop.Statement), "induction": s.source(declaration), "initialValue": loop.Start, "iterationCount": loop.Count, "init": loop.Init, "finalCondition": loop.FinalCondition, "iterations": iterations})
	}
	s.executions[id] = row
	return merged, results
}
func (s *initializationStartupSession) bytes(n ast.Node) []byte {
	source := s.source(n)
	for _, f := range s.files {
		if s.paths[f] == source.Path {
			return s.bodies[f][source.StartOffset:source.EndOffset]
		}
	}
	return nil
}
func startupIndex(info *types.Info, e ast.Expr) string {
	if e != nil {
		if value := info.Types[e].Value; value != nil && value.Kind() == constant.Int {
			if n, ok := constant.Int64Val(value); ok && n >= 0 && n <= 4096 {
				return strconv.FormatInt(n, 10)
			}
		}
	}
	return "*"
}
func (s *initializationStartupSession) storage(a *carrierResidentAdapter, v *carrierFlowVisit, base carrierFlowValue, index string, source ast.Expr) ([]string, carrierFlowValue) {
	slots := []string{}
	address := v.solver.join(base)
	address.Origins = []carrierFlowOrigin{}
	for _, o := range base.Origins {
		v.Charge()
		if o.Role == "carrier" && (o.Kind == "startup-allocation" || o.Kind == "startup-cell") {
			slots = append(slots, o.Root+"/"+index)
			address.Origins = append(address.Origins, o)
		}
	}
	if len(slots) == 0 {
		address = v.solver.join(address, carrierFlowUnknown("startup-storage-identity-unavailable"))
	}
	if index == "*" {
		address = v.solver.join(address, carrierFlowUnknown("startup-dynamic-index-unavailable"))
	}
	return slots, address
}
func (s *initializationStartupSession) locations(a *carrierResidentAdapter, v *carrierFlowVisit, id string, e ast.Expr) ([]carrierFlowLocation, bool) {
	if obj := s.importedObject(e); obj != nil {
		slot, ok := s.importedSlot(a, v, obj)
		if !ok {
			return []carrierFlowLocation{{Kind: "unavailable", Ordering: "unavailable", Address: startupImportedUnknown()}}, true
		}
		address := a.origin(obj)
		return []carrierFlowLocation{{Slot: slot, Strong: true, Address: &address, Kind: "direct", Ordering: "direct-slot"}}, true
	}
	switch x := evaluationUnparen(e).(type) {
	case *ast.Ident:
		if x.Name == "_" {
			return []carrierFlowLocation{}, true
		}
		obj, ok := s.info.ObjectOf(x).(*types.Var)
		if !ok {
			return nil, false
		}
		if obj.Pkg() != s.pkg || obj.Parent() != s.pkg.Scope() {
			return nil, false
		}
		slot := a.rootSlot(obj)
		address := a.origin(obj)
		return []carrierFlowLocation{{Slot: slot, Strong: true, Address: &address, Kind: "direct", Ordering: "direct-slot"}}, true
	case *ast.IndexExpr:
		typ := s.info.TypeOf(x.X)
		if typ == nil {
			return nil, false
		}
		base := a.one(v, x.X)
		a.one(v, x.Index)
		index := startupPointIndex(v, s.info, x.Index)
		if _, array := typ.Underlying().(*types.Array); array {
			obj, steps, _, ok := a.path(v, x.X)
			if ok && obj != nil && obj.Pkg() == s.pkg && obj.Parent() == s.pkg.Scope() && len(steps) == 0 {
				slot := a.rootSlot(obj) + "/" + index
				address := a.origin(obj)
				return []carrierFlowLocation{{Slot: slot, Parent: a.rootSlot(obj), Strong: index != "*", Address: &address, Kind: "internal", Ordering: "direct-slot"}}, true
			}
		}
		slots, address := s.storage(a, v, base, index, x)
		out := []carrierFlowLocation{}
		for _, slot := range slots {
			out = append(out, carrierFlowLocation{Slot: slot, Strong: len(slots) == 1 && index != "*" && len(address.Unknowns) == 0, Address: &address, Kind: "shared", Ordering: "unavailable"})
		}
		if len(out) == 0 {
			out = append(out, carrierFlowLocation{Address: &address, Kind: "unavailable"})
		}
		return out, true
	case *ast.StarExpr:
		base := a.one(v, x.X)
		slots, address := s.storage(a, v, base, "0", x)
		out := []carrierFlowLocation{}
		for _, slot := range slots {
			out = append(out, carrierFlowLocation{Slot: slot, Strong: len(slots) == 1 && len(address.Unknowns) == 0, Address: &address, Kind: "shared", Ordering: "unavailable"})
		}
		if len(out) == 0 {
			out = append(out, carrierFlowLocation{Address: &address, Kind: "unavailable"})
		}
		return out, true
	}
	return nil, false
}
func (s *initializationStartupSession) operandCall(e ast.Expr) bool {
	found := false
	ast.Inspect(e, func(n ast.Node) bool {
		if n == nil {
			return false
		}
		s.consume(1)
		if _, stored := n.(*ast.FuncLit); stored {
			return false
		}
		if call, ok := n.(*ast.CallExpr); ok && !s.info.Types[call.Fun].IsType() {
			if _, builtin := evaluationSelected(call.Fun, s.info).(*types.Builtin); !builtin {
				found = true
			}
		}
		return true
	})
	return found
}
func (s *initializationStartupSession) value(a *carrierResidentAdapter, v *carrierFlowVisit, id string, e ast.Expr) ([]carrierFlowValue, bool) {
	if obj := s.importedObject(e); obj != nil {
		slot, ok := s.importedSlot(a, v, obj)
		if ok {
			if value, found := v.State[slot]; found {
				return []carrierFlowValue{v.ObserveRead(slot, e, value)}, true
			}
		}

		value := carrierFlowUnknown("startup-imported-provider-unavailable")
		slot = a.rootSlot(obj)
		if slot != "" {
			read := e
			if selector, ok := evaluationUnparen(e).(*ast.SelectorExpr); ok {
				read = selector.Sel
			}
			value = v.ObserveRead(slot, read, value)
		}
		return []carrierFlowValue{value}, true
	}
	if ident, ok := e.(*ast.Ident); ok {
		for _, loop := range v.solver.result.finiteLoops {
			v.Charge()
			if s.info.ObjectOf(ident) != loop.Variable {
				continue
			}
			known := v.Block == loop.FinalCondition
			for _, iteration := range loop.Iterations {
				for _, block := range iteration.Blocks {
					v.Charge()
					if block == v.Block {
						known = true
					}
				}
			}
			if known {
				return []carrierFlowValue{v.ObserveRead(a.rootSlot(loop.Variable), e, carrierFlowValue{Origins: []carrierFlowOrigin{}, Unknowns: []string{}})}, true
			}
		}
	}
	if s.info.Types[e].Value != nil {
		return nil, false
	}
	switch x := evaluationUnparen(e).(type) {
	case *ast.BinaryExpr:
		if goEvaluationShortCircuits(x, s.info) {
			return []carrierFlowValue{a.one(v, x.X)}, true
		}
		if x.Op == token.LAND || x.Op == token.LOR {
			v.Havoc("startup-conditional-evaluation-unavailable")
		}
		if s.operandCall(x.X) || s.operandCall(x.Y) {
			v.Havoc("startup-operand-order-unavailable")
		}
		return nil, false
	case *ast.IndexExpr:
		if s.operandCall(x.X) || s.operandCall(x.Index) {
			v.Havoc("startup-operand-order-unavailable")
		}

		typ := s.info.TypeOf(x.X)
		if typ == nil {
			return nil, false
		}
		base := a.one(v, x.X)
		a.one(v, x.Index)
		index := startupPointIndex(v, s.info, x.Index)
		slots := []string{}
		address := base
		if _, array := typ.Underlying().(*types.Array); array {
			obj, steps, _, ok := a.path(v, x.X)
			if ok && obj != nil && obj.Pkg() == s.pkg && obj.Parent() == s.pkg.Scope() && len(steps) == 0 {
				slots = []string{a.rootSlot(obj) + "/" + index}
				address = a.origin(obj) // inline package array has a stable storage address, not a copied aggregate value
			}
		}
		if len(slots) == 0 {
			slots, address = s.storage(a, v, base, index, x)
		}
		values := []carrierFlowValue{}
		for _, slot := range slots {
			if value, ok := v.State[slot]; ok {
				values = append(values, v.ObserveRead(slot, x, value))
			} else {
				values = append(values, carrierFlowUnknown("startup-cell-value-unavailable"))
			}
			if i := strings.LastIndex(slot, "/"); i >= 0 && index != "*" {
				if wildcard, ok := v.State[slot[:i]+"/*"]; ok {
					values = append(values, v.ObserveRead(slot[:i]+"/*", x, wildcard))
				}
			}
		}
		if len(values) == 0 {
			values = append(values, carrierFlowUnknown("startup-storage-identity-unavailable"))
		}
		value := v.solver.join(values...)
		value.Unknowns = carrierFlowStrings(append(value.Unknowns, address.Unknowns...))
		return []carrierFlowValue{value}, true
	case *ast.StarExpr:
		base := a.one(v, x.X)
		slots, address := s.storage(a, v, base, "0", x)
		values := []carrierFlowValue{}
		for _, slot := range slots {
			if value, ok := v.State[slot]; ok {
				values = append(values, v.ObserveRead(slot, x, value))
			} else {
				values = append(values, carrierFlowUnknown("startup-cell-value-unavailable"))
			}
		}
		if len(values) == 0 {
			values = append(values, carrierFlowUnknown("startup-storage-identity-unavailable"))
		}
		value := v.solver.join(values...)
		value.Unknowns = carrierFlowStrings(append(value.Unknowns, address.Unknowns...))
		return []carrierFlowValue{value}, true
	case *ast.CompositeLit:
		typ := s.info.TypeOf(x)
		if typ == nil {
			return nil, false
		}
		// A fully specified struct has no unobserved storage fields. Build its
		// field overlay through the shared typed region operation, evaluating
		// each source operand once. Partial constructors keep the ordinary
		// conservative adapter path; no existing uncertainty is erased.
		if structure, ok := typ.Underlying().(*types.Struct); ok && structure.NumFields() <= 64 && len(x.Elts) == structure.NumFields() {
			indices := make([]int, len(x.Elts))
			seen := map[int]bool{}
			valid := true
			for i, element := range x.Elts {
				index := i
				if kv, keyed := element.(*ast.KeyValueExpr); keyed {
					index = -1
					if key, named := kv.Key.(*ast.Ident); named {
						for j := 0; j < structure.NumFields(); j++ {
							v.Charge()
							if s.info.ObjectOf(key) == structure.Field(j) {
								index = j
								break
							}
						}
					}
				}
				if index < 0 || index >= structure.NumFields() || seen[index] {
					valid = false
					break
				}
				indices[i] = index
				seen[index] = true
			}
			if valid {
				value := carrierFlowValue{Origins: []carrierFlowOrigin{}, Unknowns: []string{}}
				for i, element := range x.Elts {
					expr := element
					if kv, keyed := element.(*ast.KeyValueExpr); keyed {
						expr = kv.Value
					}
					if len(x.Elts) > 1 && s.operandCall(expr) {
						v.Havoc("startup-element-order-unavailable")
					}
					child := a.one(v, expr)
					index := indices[i]
					field := structure.Field(index)
					step := carrierFlowStep{Kind: "field", OwnerType: evaluationType(typ), Name: field.Name(), Index: &index}
					if field.Pkg() != nil {
						step.Package = field.Pkg().Path()
					}
					value = a.patchRegion(v.solver, value, typ, []carrierFlowStep{step}, child)
				}
				return []carrierFlowValue{value}, true
			}
		}
		_, slice := typ.Underlying().(*types.Slice)
		if !slice {
			return nil, false
		}
		if len(x.Elts) > 1 {
			for _, element := range x.Elts {
				if s.operandCall(element) {
					v.Havoc("startup-element-order-unavailable")
					break
				}
			}
		}
		allocation := s.root("allocation", a.c.owner, id, x, typ, nil, nil)
		root := allocation.Origins[0].Root
		if len(x.Elts) > 64 {
			return []carrierFlowValue{carrierFlowUnknown("startup-allocation-element-budget")}, true
		}
		for index, element := range x.Elts {
			valueExpr := element
			key := strconv.Itoa(index)
			if pair, ok := element.(*ast.KeyValueExpr); ok {
				key = startupIndex(s.info, pair.Key)
				valueExpr = pair.Value
			}
			value := a.one(v, valueExpr)
			tag := s.root("allocation-value", a.c.owner, id, valueExpr, s.info.TypeOf(valueExpr), nil, nil)
			v.State[root+"/"+key] = startupAnnotateValue(v, value, tag)
		}
		return []carrierFlowValue{allocation}, true
	case *ast.UnaryExpr:
		if x.Op != token.AND {
			return nil, false
		}
		// Address escape requires a location-sharing poststate; do not turn a
		// copied snapshot into authority for the original package cell.
		a.operandEffects++
		v.Havoc("startup-address-escape-unavailable")
		return []carrierFlowValue{carrierFlowUnknown("startup-address-escape-unavailable")}, true
	case *ast.CallExpr:
		if s.info.Types[x.Fun].IsType() {
			return nil, false
		}
		if kind, operands, supported := goAllocationOperands(x, s.info); kind != "" {
			initialized := goAllocationInitializedValue(x, s.info)
			var initialValue carrierFlowValue
			for _, operand := range operands {
				value := a.one(v, operand)
				if operand == initialized {
					initialValue = value
				}
			}
			if !supported && initialized == nil {
				return []carrierFlowValue{carrierFlowUnknown("startup-allocation-form-unavailable")}, true
			}
			typ := s.info.TypeOf(x)
			allocation := s.root("allocation", a.c.owner, id, x, typ, nil, nil)
			root := allocation.Origins[0].Root
			count := int64(1)
			var element types.Type
			switch t := typ.Underlying().(type) {
			case *types.Slice:
				element = t.Elem()
				if len(x.Args) < 2 {
					return nil, false
				}
				n := s.info.Types[x.Args[1]].Value
				if n == nil {
					return []carrierFlowValue{carrierFlowUnknown("startup-allocation-size-unavailable")}, true
				}
				var ok bool
				count, ok = constant.Int64Val(n)
				if !ok || count < 0 || count > 64 {
					return []carrierFlowValue{carrierFlowUnknown("startup-allocation-size-budget")}, true
				}
			case *types.Pointer:
				element = t.Elem()
			default:
				return []carrierFlowValue{carrierFlowUnknown("startup-allocation-storage-unavailable")}, true
			}
			for i := int64(0); i < count; i++ {
				if initialized != nil {
					tag := s.root("allocation-value", a.c.owner, id, initialized, element, nil, nil)
					v.State[root+"/"+strconv.FormatInt(i, 10)] = startupAnnotateValue(v, initialValue, tag)
				} else {
					v.State[root+"/"+strconv.FormatInt(i, 10)] = s.root("allocation-zero", a.c.owner, id, x, element, nil, nil)
				}
			}
			return []carrierFlowValue{allocation}, true
		}
		fn, ok := evaluationSelected(x.Fun, s.info).(*types.Func)
		if !ok {
			return s.callback(a, v, id, x)
		}
		declaration := s.functions[fn]
		sig, _ := fn.Type().(*types.Signature)
		if declaration == nil || declaration.Body == nil || sig == nil || sig.Recv() != nil || sig.Variadic() || sig.TypeParams().Len() != 0 || s.active[fn] || evaluationType(sig) == "unknown" {
			return nil, false
		}
		if len(x.Args) > 1 {
			for _, arg := range x.Args {
				if s.operandCall(arg) {
					v.Havoc("startup-argument-order-unavailable")
					break
				}
			}
		}
		args := []carrierFlowValue{}
		for _, arg := range x.Args {
			args = append(args, a.values(v, arg)...)
		}
		if len(args) != sig.Params().Len() {
			v.Havoc("startup-call-arity-unavailable")
			return []carrierFlowValue{carrierFlowUnknown("startup-call-arity-unavailable")}, true
		}
		formals := map[*types.Var]carrierFlowValue{}
		for i, value := range args {
			formals[sig.Params().At(i)] = value
		}
		call := s.source(x)
		childID := "startup-execution:" + digest([]byte(id + ":" + strconv.Itoa(call.StartOffset) + ":" + effectFunctionID(fn)))[7:]
		s.active[fn] = true
		after, returned := s.execute(childID, effectFunctionID(fn), "call", declaration, declaration.Body, nil, nil, sig, v.State, formals, &id, &call)
		delete(s.active, fn)
		for slot, value := range after {
			if _, foreign := s.foreignSlots[slot]; foreign || strings.HasPrefix(slot, s.pkg.Path()+"#var:") || strings.Contains(slot, "#startup:") {
				v.State[slot] = value
			}
		}
		a.operandEffects++ // A known mutating call still interferes with plain LHS loads.
		return returned, true
	}
	return nil, false
}
func analyzeInitializationStartup(p listedPackage, receipt packageBinding, fs *token.FileSet, info *types.Info, pkg *types.Package, files []*ast.File, bodies map[*ast.File][]byte, paths map[*ast.File]string, baseline initializationPackage) (out *initializationStartupFlow) {
	policy := carrierAdapterPolicy(evaluationPolicyDigest)
	if policy == "" {
		panic("startup flow requires explicit shared carrier source policy")
	}
	schedule := []interface{}{}
	for _, i := range baseline.Initializers {
		schedule = append(schedule, map[string]interface{}{"id": i.ID, "order": i.Order, "kind": i.Kind, "path": i.Path, "fileDigest": i.FileDigest, "bodyDigest": i.BodyDigest, "targets": i.Targets})
	}
	raw, _ := json.Marshal(schedule)
	out = &initializationStartupFlow{Prerequisites: []initializationStartupPrerequisite{}, Sources: []initializationStartupSource{}, Kind: "GoInitializationStartupFlow", Version: 1, Scope: "ordered-typed-startup-may-provenance-v1", Complete: false, PolicyDigest: initializationStartupPolicy, ScheduleDigest: digest(raw), Roots: []initializationStartupRoot{}, Executions: []initializationStartupExecution{}, FinalState: carrierFlowState{}, Unknowns: []string{}}
	s := &initializationStartupSession{aggregateTypes: map[string]types.Type{}, out: out, pkg: pkg, fs: fs, info: info, files: files, bodies: bodies, paths: paths, functions: map[*types.Func]*ast.FuncDecl{}, roots: map[string]initializationStartupRoot{}, executions: map[string]initializationStartupExecution{}, active: map[*types.Func]bool{}, cap: newCarrierAdapterCapability(policy, true), currentOrder: -1}
	s.cap.Version = 7
	s.cap.dispatchTypes = map[string]types.Type{}
	s.cap.dispatchFunctions = map[string]*types.Signature{}
	defer func() {
		initializationStartupRemaining -= out.Work
		if recovered := recover(); recovered != nil {
			if limit, ok := recovered.(carrierFlowLimit); ok {
				out.Unknowns = append(out.Unknowns, limit.reason)
				// A budget interruption cannot publish dangling partial roots.
				// Whole-package transfer admission is atomic.
				s.roots = map[string]initializationStartupRoot{}
				s.executions = map[string]initializationStartupExecution{}
				out.FinalState = carrierFlowState{}
			} else {
				panic(recovered)
			}
		}
		keys := []string{}
		for k := range s.roots {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			out.Roots = append(out.Roots, s.roots[k])
		}
		keys = keys[:0]
		for k := range s.executions {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			out.Executions = append(out.Executions, s.executions[k])
		}
		referenced := map[string]bool{}
		for _, root := range out.Roots {
			referenced[root.Source.Path] = true
		}
		for _, execution := range out.Executions {
			referenced[execution.Source.Path] = true
			for _, slot := range execution.Slots {
				if slot.Declaration != nil {
					referenced[slot.Declaration.Path] = true
				}
			}
		}
		for _, file := range files {
			if referenced[paths[file]] {
				out.Sources = append(out.Sources, initializationStartupSource{paths[file], digest(bodies[file]), base64.StdEncoding.EncodeToString(bodies[file])})
			}
		}
		sort.Slice(out.Sources, func(i, j int) bool { return out.Sources[i].Path < out.Sources[j].Path })
		out.Unknowns = carrierFlowStrings(out.Unknowns)
	}()
	declarations := map[*types.Var]*ast.Ident{}
	for _, file := range files {
		for _, decl := range file.Decls {
			if f, ok := decl.(*ast.FuncDecl); ok {
				if fn, ok := info.Defs[f.Name].(*types.Func); ok {
					s.functions[fn] = f
				}
			}
		}
		for id, obj := range info.Defs {
			if v, ok := obj.(*types.Var); ok && v.Pkg() == pkg && v.Parent() == pkg.Scope() {
				declarations[v] = id
			}
		}
	}
	state := s.importedPrefix(p.ImportPath)
	for obj, id := range declarations {
		name := pkg.Path() + "#var:" + obj.Name()
		if obj.Name() == "_" {
			continue
		}
		value := s.root("zero", name, "package-zero", id, obj.Type(), &name, nil)
		state[name] = value
		if array, ok := obj.Type().Underlying().(*types.Array); ok && array.Len() <= 64 {
			for i := int64(0); i < array.Len(); i++ {
				state[name+"/"+strconv.FormatInt(i, 10)] = value
			}
		}
	}
	for order, initializer := range info.InitOrder {
		s.currentOrder = order
		entry := baseline.Initializers[order]
		targets := []ast.Expr{}
		for _, obj := range initializer.Lhs {
			if id := declarations[obj]; id != nil {
				targets = append(targets, id)
			}
		}
		if len(targets) != len(initializer.Lhs) {
			targets = []ast.Expr{}
		}
		state, _ = s.execute(entry.ID, entry.ID, "variable", initializer.Rhs, nil, initializer.Rhs, targets, nil, state, nil, nil, nil)
		out.FinalState = state
	}
	order := len(info.InitOrder)
	for _, file := range files {
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Recv != nil || fn.Name.Name != "init" {
				continue
			}
			s.currentOrder = order
			entry := baseline.Initializers[order]
			object, _ := info.Defs[fn.Name].(*types.Func)
			var sig *types.Signature
			if object != nil {
				sig, _ = object.Type().(*types.Signature)
			}
			state, _ = s.execute(entry.ID, entry.ID, "function", fn, fn.Body, nil, nil, sig, state, nil, nil, nil)
			order++
			out.FinalState = state
		}
	}
	s.validateCallbackMembership()
	return out
}

// Explicit bounded package demand is a scheduling hint, never completeness.
func initializationStartupPackageName(name string) bool {
	if !initializationDemandIdentifier(name) || strings.ContainsAny(name, "\\ \t\r\n") {
		return false
	}
	for _, part := range strings.Split(name, "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
	}
	return true
}
func initializationStartupRequests() []string {
	if initializationDemand != nil && len(initializationDemand.StartupPackages) > 0 {
		return append([]string{}, initializationDemand.StartupPackages...)
	}
	if os.Getenv("PW_GO_STARTUP_FLOW") != "1" {
		return nil
	}
	raw := os.Getenv("PW_GO_STARTUP_FLOW_PACKAGES")
	var names []string
	if len(raw) > 16384 || json.Unmarshal([]byte(raw), &names) != nil || len(names) == 0 || len(names) > 32 {
		panic("startup flow requires a bounded package demand")
	}
	seen := map[string]bool{}
	for _, item := range names {
		if !initializationStartupPackageName(item) || seen[item] {
			panic("startup package demand identifier")
		}
		seen[item] = true
	}
	return names
}
func initializationStartupRequested(name string) bool {
	for _, item := range initializationStartupRequests() {
		if item == name {
			return true
		}
	}
	return false
}

// Provenance tags annotate one runtime value. They are not an alternative
// reaching value and cannot erase its region or callable membership.
func startupAnnotateValue(v *carrierFlowVisit, value, tag carrierFlowValue) carrierFlowValue {
	copy := v.solver.join(value)
	flat := carrierFlowValue{Origins: copy.Origins, Unknowns: copy.Unknowns}
	out := v.solver.join(flat, tag)
	out.Aggregate, out.Dispatch = copy.Aggregate, copy.Dispatch
	return out
}

func (s *initializationStartupSession) callback(a *carrierResidentAdapter, v *carrierFlowVisit, id string, call *ast.CallExpr) ([]carrierFlowValue, bool) {
	callee := evaluationUnparen(call.Fun)
	switch x := callee.(type) {
	case *ast.Ident:
		if _, ok := s.info.ObjectOf(x).(*types.Var); !ok {
			return nil, false
		}
	case *ast.SelectorExpr:
		if selection := s.info.Selections[x]; selection != nil && selection.Kind() != types.FieldVal {
			return nil, false
		}
		if _, ok := s.info.ObjectOf(x.Sel).(*types.Var); !ok {
			return nil, false
		}
	case *ast.IndexExpr:
	default:
		return nil, false
	}
	typ := s.info.TypeOf(call.Fun)
	if typ == nil {
		return nil, false
	}
	signature, ok := typ.Underlying().(*types.Signature)
	if !ok {
		return nil, false
	}
	membership := a.one(v, callee)
	epoch := a.operandEpoch(v)
	args := []carrierFlowValue{}
	for _, arg := range call.Args {
		args = append(args, a.values(v, arg)...)
	}
	unknown := func(reason string) ([]carrierFlowValue, bool) {
		a.operandEffects++
		v.Havoc(reason)
		out := []carrierFlowValue{}
		for i := 0; i < signature.Results().Len(); i++ {
			out = append(out, carrierFlowUnknown(reason))
		}
		return out, true
	}
	if epoch != a.operandEpoch(v) {
		return unknown("startup-callback-operand-order-unavailable")
	}
	dispatch := membership.Dispatch
	if signature.Variadic() || signature.TypeParams().Len() != 0 || call.Ellipsis.IsValid() || dispatch == nil || dispatch.Kind != "function" || dispatch.NilPossible || len(dispatch.Unknowns) > 0 || len(dispatch.Alternatives) == 0 || len(dispatch.Alternatives) > 16 {
		return unknown("startup-callback-membership-unavailable")
	}
	if len(args) != signature.Params().Len() {
		return unknown("startup-call-arity-unavailable")
	}
	if s.callbackFunctions == nil {
		s.callbackFunctions = map[string]*types.Func{}
		for fn := range s.functions {
			s.consume(1)
			name := effectFunctionID(fn)
			if _, exists := s.callbackFunctions[name]; exists {
				panic(carrierFlowLimit{"startup-callback-identity-unavailable"})
			}
			s.callbackFunctions[name] = fn
		}
	}
	targets := []*types.Func{}
	for _, alternative := range dispatch.Alternatives {
		v.Charge()
		fn := s.callbackFunctions[alternative.Target]
		if fn == nil || fn.Pkg() != s.pkg || alternative.Kind != "function" || alternative.Receiver != nil || alternative.ReceiverPassing != "none" || alternative.Declaration == nil {
			return unknown("startup-callback-target-unavailable")
		}
		decl := s.functions[fn]
		sig, _ := fn.Type().(*types.Signature)
		if decl == nil || decl.Body == nil || sig == nil || sig.Recv() != nil || sig.Variadic() || sig.TypeParams().Len() != 0 || !types.Identical(signature, sig) || evaluationType(sig) == "unknown" || alternative.Signature != evaluationType(sig) || *alternative.Declaration != s.source(decl.Name) {
			return unknown("startup-callback-target-unavailable")
		}
		if s.active[fn] {
			return unknown("startup-callback-cycle-unavailable")
		}
		targets = append(targets, fn)
	}
	before := v.solver.clone(v.State)
	var merged carrierFlowState
	results := make([][]carrierFlowValue, signature.Results().Len())
	callSource, calleeSource := s.source(call), s.source(callee)
	for _, fn := range targets {
		v.Charge()
		decl := s.functions[fn]
		sig := fn.Type().(*types.Signature)
		formals := map[*types.Var]carrierFlowValue{}
		for index, value := range args {
			v.Charge()
			formals[sig.Params().At(index)] = value
		}
		childID := "startup-execution:" + digest([]byte(id + ":" + strconv.Itoa(callSource.StartOffset) + ":" + effectFunctionID(fn)))[7:]
		s.active[fn] = true
		after, returned := s.execute(childID, effectFunctionID(fn), "call", decl, decl.Body, nil, nil, sig, before, formals, &id, &callSource)
		delete(s.active, fn)
		child := s.executions[childID]
		child.CallbackCalleeSource = &calleeSource
		s.executions[childID] = child
		if merged == nil {
			merged = v.solver.clone(after)
		} else {
			merged = v.solver.merge(merged, after)
		}
		for index := range results {
			if index < len(returned) {
				results[index] = append(results[index], returned[index])
			} else {
				results[index] = append(results[index], carrierFlowUnknown("startup-result-unavailable"))
			}
		}
	}
	for slot, value := range merged {
		v.Charge()
		if _, foreign := s.foreignSlots[slot]; foreign || strings.HasPrefix(slot, s.pkg.Path()+"#var:") || strings.Contains(slot, "#startup:") {
			v.State[slot] = value
		}
	}
	out := []carrierFlowValue{}
	for _, values := range results {
		out = append(out, v.solver.join(values...))
	}
	a.operandEffects++
	return out, true
}

// Worklist observations may change before the fixed point. Callback effects are
// published only when the final occurrence still supports every executed target.
func (s *initializationStartupSession) validateCallbackMembership() {
	type key struct {
		parent string
		call   carrierFlowSource
		owner  string
	}
	children := map[key]initializationStartupExecution{}
	for _, child := range s.executions {
		s.consume(1)
		if child.CallbackCalleeSource == nil {
			continue
		}
		if child.Parent == nil || child.CallSource == nil {
			panic(carrierFlowLimit{"startup-callback-membership-unavailable"})
		}
		children[key{*child.Parent, *child.CallSource, child.Owner}] = child
	}
	for _, child := range children {
		parent, exists := s.executions[*child.Parent]
		if !exists {
			panic(carrierFlowLimit{"startup-callback-membership-unavailable"})
		}
		found := false
		for _, use := range parent.Flow.Uses {
			s.consume(1)
			if use.Source != *child.CallbackCalleeSource {
				continue
			}
			d := use.Value.Dispatch
			if d == nil || d.Kind != "function" || d.NilPossible || len(d.Unknowns) != 0 || len(d.Alternatives) == 0 {
				panic(carrierFlowLimit{"startup-callback-membership-unavailable"})
			}
			selected := false
			for _, alternative := range d.Alternatives {
				s.consume(1)
				execution, ok := children[key{*child.Parent, *child.CallSource, alternative.Target}]
				if !ok || execution.CallbackCalleeSource == nil || *execution.CallbackCalleeSource != use.Source || execution.Signature != alternative.Signature {
					panic(carrierFlowLimit{"startup-callback-membership-unavailable"})
				}
				if alternative.Target == child.Owner {
					selected = true
				}
			}
			if !selected {
				panic(carrierFlowLimit{"startup-callback-membership-unavailable"})
			}
			found = true
		}
		if !found {
			panic(carrierFlowLimit{"startup-callback-membership-unavailable"})
		}
	}
}

// A bounded table loop specializes only the existing CFG, never expressions.
// No calls, address escapes, nested control, or induction writes are admitted.
func (s *initializationStartupSession) finiteLoop(loop *ast.ForStmt) *carrierFlowFiniteLoop {
	s.consume(1)
	init, ok := loop.Init.(*ast.AssignStmt)
	if !ok || init.Tok != token.DEFINE || len(init.Lhs) != 1 || len(init.Rhs) != 1 {
		return nil
	}
	ident, ok := init.Lhs[0].(*ast.Ident)
	if !ok || ident.Name == "_" {
		return nil
	}
	variable, ok := s.info.Defs[ident].(*types.Var)
	if !ok {
		return nil
	}
	literal := func(e ast.Expr) (int64, bool) {
		x, ok := e.(*ast.BasicLit)
		if !ok || x.Kind != token.INT {
			return 0, false
		}
		n, err := strconv.ParseInt(x.Value, 10, 32)
		return n, err == nil && n >= 0
	}
	start, ok := literal(init.Rhs[0])
	if !ok {
		return nil
	}
	cond, ok := loop.Cond.(*ast.BinaryExpr)
	if !ok || cond.Op != token.LSS {
		return nil
	}
	left, ok := cond.X.(*ast.Ident)
	if !ok || s.info.ObjectOf(left) != variable {
		return nil
	}
	post, ok := loop.Post.(*ast.IncDecStmt)
	if !ok || post.Tok != token.INC {
		return nil
	}
	inc, ok := post.X.(*ast.Ident)
	if !ok || s.info.ObjectOf(inc) != variable {
		return nil
	}
	if len(loop.Body.List) != 1 {
		return nil
	}
	assignment, ok := loop.Body.List[0].(*ast.AssignStmt)
	if !ok || assignment.Tok != token.ASSIGN || len(assignment.Lhs) != 1 || len(assignment.Rhs) != 1 {
		return nil
	}
	index, ok := assignment.Lhs[0].(*ast.IndexExpr)
	if !ok {
		return nil
	}
	base, ok := index.X.(*ast.Ident)
	if !ok {
		return nil
	}
	object, ok := s.info.ObjectOf(base).(*types.Var)
	if !ok || object.Pkg() != s.pkg || object.Parent() != s.pkg.Scope() {
		return nil
	}
	array, ok := object.Type().(*types.Array)
	if !ok || evaluationStorage(array.Elem(), 0) != "value-only" {
		return nil
	}
	at, ok := index.Index.(*ast.Ident)
	if !ok || s.info.ObjectOf(at) != variable {
		return nil
	}
	bound, ok := literal(cond.Y)
	if !ok {
		call, yes := cond.Y.(*ast.CallExpr)
		if !yes || len(call.Args) != 1 {
			return nil
		}
		builtin, yes := effectObject(call.Fun, s.info).(*types.Builtin)
		if !yes || builtin.Name() != "len" {
			return nil
		}
		arg, yes := call.Args[0].(*ast.Ident)
		if !yes || s.info.ObjectOf(arg) != object {
			return nil
		}
		value := s.info.Types[call].Value
		if value == nil {
			return nil
		}
		bound, ok = constant.Int64Val(value)
		if !ok {
			return nil
		}
	}
	if bound < start || bound > array.Len() || bound-start > 32 {
		return nil
	}
	safe := true
	ast.Inspect(assignment.Rhs[0], func(n ast.Node) bool {
		if n == nil {
			return true
		}
		s.consume(1)
		switch x := n.(type) {
		case *ast.CallExpr, *ast.FuncLit, *ast.CompositeLit, *ast.StarExpr, *ast.TypeAssertExpr:
			safe = false
			return false
		case *ast.UnaryExpr:
			if x.Op == token.AND || x.Op == token.ARROW {
				safe = false
				return false
			}
		}
		return true
	})
	if !safe {
		return nil
	}
	return &carrierFlowFiniteLoop{Statement: loop, Variable: variable, Start: start, Count: int(bound - start), Iterations: []carrierFlowFiniteIteration{}}
}
func startupPointIndex(v *carrierFlowVisit, info *types.Info, e ast.Expr) string {
	if ident, ok := evaluationUnparen(e).(*ast.Ident); ok {
		object := info.ObjectOf(ident)
		for _, loop := range v.solver.result.finiteLoops {
			v.Charge()
			if object != loop.Variable {
				continue
			}
			for _, iteration := range loop.Iterations {
				for _, block := range iteration.Blocks {
					v.Charge()
					if block == v.Block {
						return strconv.FormatInt(iteration.Value, 10)
					}
				}
			}
		}
	}
	return startupIndex(info, e)
}

// Completed source-bound startup rows form an acquisition-local prefix. Export
// data positions are never used as declaration or backing-store authority.
var initializationStartupCompleted map[string]initializationPackage
var initializationStartupOrder []string
var initializationStartupPositions map[string]int
var initializationStartupOrderKnown bool
var initializationStartupFlowDigests map[string]string

type startupPackageHeap []string

func (h startupPackageHeap) Len() int            { return len(h) }
func (h startupPackageHeap) Less(i, j int) bool  { startupScheduleCharge(); return h[i] < h[j] }
func (h startupPackageHeap) Swap(i, j int)       { h[i], h[j] = h[j], h[i] }
func (h *startupPackageHeap) Push(x interface{}) { *h = append(*h, x.(string)) }
func (h *startupPackageHeap) Pop() interface{} {
	old := *h
	x := old[len(old)-1]
	*h = old[:len(old)-1]
	return x
}
func startupScheduleCharge() {
	if initializationStartupRemaining <= 0 {
		panic(carrierFlowLimit{"startup-work-budget"})
	}
	initializationStartupRemaining--
}
func initializationStartupPrepareImports(listed []listedPackage) {
	initializationStartupCompleted = map[string]initializationPackage{}
	initializationStartupFlowDigests = map[string]string{}
	initializationStartupPositions = map[string]int{}
	initializationStartupOrder = nil
	initializationStartupOrderKnown = false
	defer func() {
		if e := recover(); e != nil {
			if _, ok := e.(carrierFlowLimit); !ok {
				panic(e)
			}
		}
	}()
	selected := map[string]listedPackage{}
	names := []string{}
	pending := map[string]int{}
	dependents := map[string][]string{}
	for _, p := range listed {
		startupScheduleCharge()
		if _, exists := selected[p.ImportPath]; !exists {
			names = append(names, p.ImportPath)
		}
		selected[p.ImportPath] = p
	}
	sort.Slice(names, func(i, j int) bool { startupScheduleCharge(); return names[i] < names[j] })
	for _, name := range names {
		p := selected[name]
		startupScheduleCharge()
		pending[name] = 0
		seen := map[string]bool{}
		for _, dep := range p.Imports {
			startupScheduleCharge()
			if _, ok := selected[dep]; ok && !seen[dep] {
				seen[dep] = true
				pending[name]++
				dependents[dep] = append(dependents[dep], name)
			}
		}
	}
	ready := &startupPackageHeap{}
	heap.Init(ready)
	for _, name := range names {
		n := pending[name]
		startupScheduleCharge()
		if n == 0 {
			heap.Push(ready, name)
		}
	}
	for ready.Len() > 0 {
		startupScheduleCharge()
		name := heap.Pop(ready).(string)
		initializationStartupPositions[name] = len(initializationStartupOrder)
		initializationStartupOrder = append(initializationStartupOrder, name)
		for _, child := range dependents[name] {
			startupScheduleCharge()
			pending[child]--
			if pending[child] == 0 {
				heap.Push(ready, child)
			}
		}
	}
	initializationStartupOrderKnown = len(initializationStartupOrder) == len(selected)
}
func startupJSONQuote(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 32 {
				fmt.Fprintf(&b, "\\u%04x", r)
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('"')
	return b.String()
}
func (s *initializationStartupSession) flowDigest(flow *initializationStartupFlow) string {
	raw, err := json.Marshal(flow)
	must(err)
	s.consume(1 + len(raw)/1024)
	var value interface{}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	must(decoder.Decode(&value))
	var encode func(interface{}) string
	encode = func(v interface{}) string {
		s.consume(1)
		switch x := v.(type) {
		case nil:
			return "null"
		case bool:
			if x {
				return "true"
			}
			return "false"
		case string:
			return startupJSONQuote(x)
		case json.Number:
			return string(x)
		case []interface{}:
			parts := make([]string, len(x))
			for i, c := range x {
				parts[i] = encode(c)
			}
			return "[" + strings.Join(parts, ",") + "]"
		case map[string]interface{}:
			keys := make([]string, 0, len(x))
			for k := range x {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			parts := []string{}
			for _, k := range keys {
				parts = append(parts, startupJSONQuote(k)+":"+encode(x[k]))
			}
			return "{" + strings.Join(parts, ",") + "}"
		}
		panic("unsupported startup commitment")
	}
	return digest([]byte(encode(value)))
}
func (s *initializationStartupSession) importedPrefix(name string) carrierFlowState {
	s.foreignRoots = map[string]initializationStartupRoot{}
	s.foreignSlots = map[string]carrierAdapterSlot{}
	state := carrierFlowState{}
	position, known := initializationStartupPositions[name]
	if !initializationStartupOrderKnown || !known {
		s.out.Unknowns = append(s.out.Unknowns, "startup-imported-prefix-unavailable")
		return state
	}
	gap := false
	started := false
	for _, previous := range initializationStartupOrder[:position] {
		s.consume(1)
		p, exists := initializationStartupCompleted[previous]
		if !exists || p.StartupFlow == nil {
			// An omitted predecessor has no retained startup checkpoint. Even
			// when its local initializer analysis reports no external writes,
			// that finding is not part of the selected startup-flow authority.
			// Keep the missing prefix explicit instead of certifying absence.
			if exists {
				s.consume(len(p.Initializers))
			}
			gap = true
			continue
		}
		flow := p.StartupFlow
		commitment, committed := initializationStartupFlowDigests[previous]
		if !committed {
			commitment = s.flowDigest(flow)
			initializationStartupFlowDigests[previous] = commitment
		}
		ref := initializationStartupPrerequisite{previous, p.Receipt.SourceDigest, commitment}
		s.out.Prerequisites = append(s.out.Prerequisites, ref)
		s.out.Prefix = &s.out.Prerequisites[len(s.out.Prerequisites)-1]
		if len(s.out.Prerequisites) > 32 {
			panic(carrierFlowLimit{"startup-prerequisite-budget"})
		}
		for _, root := range flow.Roots {
			s.consume(1)
			s.foreignRoots[root.ID] = root
		}
		if len(s.foreignRoots) > 4096 {
			panic(carrierFlowLimit{"startup-root-budget"})
		}
		ownVariables := map[string]bool{}
		for _, variable := range p.Variables {
			s.consume(1)
			ownVariables[variable.ID] = true
		}
		for _, e := range flow.Executions {
			for _, slot := range e.Slots {
				s.consume(1)
				if ownVariables[slot.ID] && slot.Declaration != nil && slot.Type != "unknown" && len(slot.Unknowns) == 0 {
					s.foreignSlots[slot.ID] = slot
				}
			}
		}
		// Each predecessor already contains its own earlier package state. Never
		// independently union old provider snapshots over a later mutation.
		if len(flow.Unknowns) > 0 {
			gap = true
		}
		state = carrierFlowState{}
		for key, value := range flow.FinalState {
			s.consume(1)
			state[key] = value
		}
		started = true
	}
	if len(state) > 1024 {
		panic(carrierFlowLimit{"startup-state-slot-budget"})
	}
	if gap {
		s.out.Unknowns = append(s.out.Unknowns, "startup-imported-prefix-unavailable")
		for key, value := range state {
			s.consume(1)
			state[key] = s.taintImportedPrefix(value, 0)
		}
	}
	sort.Slice(s.out.Prerequisites, func(i, j int) bool { return s.out.Prerequisites[i].Package < s.out.Prerequisites[j].Package })
	// Sorting must not change the identity of the selected preceding checkpoint.
	if started {
		latest := ""
		max := -1
		for _, ref := range s.out.Prerequisites {
			if n := initializationStartupPositions[ref.Package]; n > max {
				max = n
				latest = ref.Package
			}
		}
		for _, ref := range s.out.Prerequisites {
			if ref.Package == latest {
				copy := ref
				s.out.Prefix = &copy
				break
			}
		}
	}
	return state
}
func (s *initializationStartupSession) importedObject(e ast.Expr) *types.Var {
	obj, ok := evaluationSelected(evaluationUnparen(e), s.info).(*types.Var)
	if !ok || obj.Pkg() == nil || obj.Pkg() == s.pkg || obj.Parent() != obj.Pkg().Scope() {
		return nil
	}
	return obj
}
func (s *initializationStartupSession) importedSlot(a *carrierResidentAdapter, v *carrierFlowVisit, obj *types.Var) (string, bool) {
	v.Charge()
	id := obj.Pkg().Path() + "#var:" + obj.Name()
	slot, ok := s.foreignSlots[id]
	if !ok || slot.Type != evaluationType(obj.Type()) || slot.Object["kind"] != "package" || slot.Object["id"] != id {
		return id, false
	}
	if len(a.slots) >= carrierAdapterMaxSlots {
		if _, exists := a.slots[id]; !exists {
			panic(carrierFlowLimit{"carrier-slot-budget"})
		}
	}
	a.slots[id] = slot
	a.objects[obj] = id
	if a.rootObjects == nil {
		a.rootObjects = map[string]types.Object{}
	}
	a.rootObjects[id] = obj
	return id, true
}
func startupImportedUnknown() *carrierFlowValue {
	v := carrierFlowUnknown("startup-imported-provider-unavailable")
	return &v
}
func initializationStartupCloseRows(rows []map[string]interface{}, omissions []string) ([]map[string]interface{}, []string) {
	for {
		present := map[string]bool{}
		for _, row := range rows {
			present[row["package"].(string)] = true
		}
		kept := []map[string]interface{}{}
		changed := false
		for _, row := range rows {
			flow := row["flow"].(*initializationStartupFlow)
			missing := false
			for _, ref := range flow.Prerequisites {
				if !present[ref.Package] {
					missing = true
					break
				}
			}
			if missing {
				omissions = append(omissions, row["package"].(string))
				changed = true
			} else {
				kept = append(kept, row)
			}
		}
		rows = kept
		if !changed {
			sort.Strings(omissions)
			return rows, omissions
		}
	}
}

func (s *initializationStartupSession) taintImportedPrefix(value carrierFlowValue, depth int) carrierFlowValue {
	s.consume(1)
	if depth > 8 {
		panic(carrierFlowLimit{"startup-value-depth-budget"})
	}
	value.Unknowns = carrierFlowStrings(append(append([]string{}, value.Unknowns...), "startup-imported-prefix-unavailable"))
	if value.Aggregate != nil {
		copy := *value.Aggregate
		copy.Overrides = append([]carrierFlowOverride{}, copy.Overrides...)
		for i, o := range copy.Overrides {
			copy.Overrides[i].Value = s.taintImportedPrefix(o.Value, depth+1)
		}
		value.Aggregate = &copy
	}
	if value.Dispatch != nil {
		copy := *value.Dispatch
		copy.Unknowns = carrierFlowStrings(append(append([]string{}, copy.Unknowns...), "startup-imported-prefix-unavailable"))
		copy.Alternatives = append([]carrierDispatchAlternative{}, copy.Alternatives...)
		for i, a := range copy.Alternatives {
			if a.Receiver != nil {
				v := s.taintImportedPrefix(*a.Receiver, depth+1)
				copy.Alternatives[i].Receiver = &v
			}
			if a.Payload != nil {
				v := s.taintImportedPrefix(*a.Payload, depth+1)
				copy.Alternatives[i].Payload = &v
			}
		}
		value.Dispatch = &copy
	}
	return value
}
