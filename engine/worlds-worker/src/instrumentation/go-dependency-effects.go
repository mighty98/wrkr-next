// Restricted, source-backed nonlocal-state summaries. A verified summary is
// not a claim of totality, absence of panics, or whole-program causal closure.
package main

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
)

type goSourceCoordinates struct {
	Kind    string `json:"kind"`
	Version int    `json:"version"`
	Scope   string `json:"scope"`
}

func physicalSourceCoordinates() goSourceCoordinates {
	return goSourceCoordinates{Kind: "GoSourceCoordinates", Version: 1, Scope: "physical-file-utf8-v1"}
}
func requirePhysicalSourceCoordinates(value *goSourceCoordinates) {
	if value == nil || *value != physicalSourceCoordinates() {
		panic("selected native source coordinates must be physical-file-utf8-v1")
	}
}

const effectsPolicy = "go-input-effects-v3"
const effectMaxFunctions = 2048
const effectMaxPackages = 128
const effectMaxASTNodes = 20000

// Shared inference uses both this policy and the typed evaluation helper.
// Frame their digests explicitly so changing either source invalidates authority.
func sharedEffectPolicyDigest(policyFile string) string {
	if len(evaluationPolicyDigest) != 71 || !strings.HasPrefix(evaluationPolicyDigest, "sha256:") {
		panic("shared effects require an explicit evaluation helper SHA-256 policy digest")
	}
	for _, character := range evaluationPolicyDigest[7:] {
		if !(character >= '0' && character <= '9' || character >= 'a' && character <= 'f') {
			panic("shared effects require an explicit evaluation helper SHA-256 policy digest")
		}
	}
	policyDigest := fileDigest(policyFile)
	return digest([]byte(fmt.Sprintf("go-shared-effects-policy-v1\x00%d:%s%d:%s", len(policyDigest), policyDigest, len(evaluationPolicyDigest), evaluationPolicyDigest)))
}

type inputWriteRoot struct {
	Kind  string `json:"kind"`
	Index *int   `json:"index,omitempty"`
}
type inputWriteStep struct {
	Kind      string `json:"kind"`
	Package   string `json:"package,omitempty"`
	OwnerType string `json:"ownerType,omitempty"`
	Name      string `json:"name,omitempty"`
	Index     []int  `json:"index,omitempty"`
	Container string `json:"container,omitempty"`
}
type inputWriteWitness struct {
	StartOffset int `json:"startOffset"`
	EndOffset   int `json:"endOffset"`
	StartLine   int `json:"startLine"`
	EndLine     int `json:"endLine"`
}
type inputWriteVia struct {
	Function   string `json:"function"`
	WriteIndex int    `json:"writeIndex"`
}
type inputWrite struct {
	Root     inputWriteRoot    `json:"root"`
	RootType string            `json:"rootType"`
	Steps    []inputWriteStep  `json:"steps"`
	Mode     string            `json:"mode"`
	Witness  inputWriteWitness `json:"witness"`
	Via      *inputWriteVia    `json:"via,omitempty"`
}
type inputWriteEvidence struct {
	Version  int          `json:"version"`
	Complete bool         `json:"complete"`
	Writes   []inputWrite `json:"writes"`
	Unknowns []string     `json:"unknowns"`
}
type resultAliasCarrier struct {
	Kind string `json:"kind"`
	Type string `json:"type"`
}
type resultAliasVia struct {
	Function   string `json:"function"`
	AliasIndex int    `json:"aliasIndex"`
}
type resultAlias struct {
	ResultIndex int                `json:"resultIndex"`
	ResultSteps []inputWriteStep   `json:"resultSteps"`
	Root        inputWriteRoot     `json:"root"`
	RootType    string             `json:"rootType"`
	InputSteps  []inputWriteStep   `json:"inputSteps"`
	Carrier     resultAliasCarrier `json:"carrier"`
	Witness     inputWriteWitness  `json:"witness"`
	Via         *resultAliasVia    `json:"via,omitempty"`
}
type resultAliasEvidence struct {
	Version  int           `json:"version"`
	Complete bool          `json:"complete"`
	Aliases  []resultAlias `json:"aliases"`
	Unknowns []string      `json:"unknowns"`
}
type functionEffect struct {
	ResultCount         *int                `json:"resultCount"`
	ResultAliases       resultAliasEvidence `json:"resultAliases"`
	ID                  string              `json:"id"`
	Package             string              `json:"package"`
	PackageSourceDigest string              `json:"packageSourceDigest"`
	Path                string              `json:"path,omitempty"`
	FileDigest          string              `json:"fileDigest,omitempty"`
	BodyDigest          string              `json:"bodyDigest,omitempty"`
	StartLine           int                 `json:"startLine,omitempty"`
	StartOffset         int                 `json:"startOffset,omitempty"`
	EndOffset           int                 `json:"endOffset,omitempty"`
	InputWrites         inputWriteEvidence  `json:"inputWrites"`
	EndLine             int                 `json:"endLine,omitempty"`
	Status              string              `json:"status"`
	NonlocalState       string              `json:"nonlocalState"`
	ControlEffects      string              `json:"controlEffects"`
	Receiver            bool                `json:"receiver"`
	ParameterCount      int                 `json:"parameterCount"`
	InputInfluence      string              `json:"inputInfluence"`
	Calls               []string            `json:"calls"`
	Reasons             []string            `json:"reasons"`
}

type effectDeclaration struct {
	fn   *ast.FuncDecl
	obj  *types.Func
	file string
	body []byte
}
type effectCallableType struct {
	spec *ast.TypeSpec
	file string
	body []byte
}
type effectPackage struct {
	callableTypes    map[string]effectCallableType
	parsedFiles      map[*token.File]bool
	files            []*ast.File
	bodies           map[*ast.File][]byte
	paths            map[*ast.File]string
	typed            *types.Package
	info             *types.Info
	decls            map[string]effectDeclaration
	error            string
	linked           map[string]bool
	linknameExposure map[string]bool
}
type effectAnalyzer struct {
	instanceRequired  map[string]bool
	summaryDemand     *evaluationSummaryDemandState
	fset              *token.FileSet
	importer          types.Importer
	sizes             types.Sizes
	listed            map[string]listedPackage
	bindings          map[string]packageBinding
	loaded            map[string]*effectPackage
	results           map[string]*functionEffect
	visiting          map[string]bool
	foreign           map[string]*functionEffect
	accessed          map[string]bool
	writeWitnessLimit int
	// Only initializer refinement needs complete file/global AST residency.
	// Ordinary dependency/repository inference retains its existing declaration cache.
	retainInitializerUnits bool
}

func effectFunctionID(fn *types.Func) string {
	name := fn.Name()
	if recv := fn.Type().(*types.Signature).Recv(); recv != nil {
		t := recv.Type()
		if ptr, ok := t.(*types.Pointer); ok {
			t = ptr.Elem()
		}
		if named, ok := t.(*types.Named); ok {
			name = named.Obj().Name() + "." + name
		}
	}
	if fn.Pkg() == nil {
		return "builtin#" + name
	}
	return fn.Pkg().Path() + "#" + name
}

func effectSorted(values map[string]bool) []string {
	result := make([]string, 0, len(values))
	for value := range values {
		result = append(result, value)
	}
	sort.Strings(result)
	return result
}

// Basic Go values contain no mutable reference to caller/global storage. A
// string may share backing bytes, but legal Go cannot mutate those bytes.
// Unsafe and native code are outside this proof's supported source subset.
func effectBasic(t types.Type) bool {
	if t == nil {
		return false
	}
	basic, ok := t.Underlying().(*types.Basic)
	return ok && basic.Kind() != types.UnsafePointer && basic.Kind() != types.UntypedNil && basic.Kind() != types.Invalid
}

func effectBasicResult(t types.Type) bool {
	if tuple, ok := t.(*types.Tuple); ok {
		for i := 0; i < tuple.Len(); i++ {
			if !effectBasic(tuple.At(i).Type()) {
				return false
			}
		}
		return true
	}
	return effectBasic(t)
}

// A returned aggregate may retain aliases to its arguments. Constructing that
// fresh container does not itself read through or mutate those aliases. Keep
// all argument influence in the summary; this proves neither independence of
// the returned value nor the effects of a later method/callback invocation.
// Shared bounded copied-value evaluator. Optional context-specific leaves must
// preserve evaluation dependencies; they never imply returned-storage freshness.
func effectCopiedValue(expression ast.Expr, info *types.Info, copiedObject func(types.Object) bool, extra func(ast.Expr, func(ast.Expr) bool) (bool, bool), nodes *int) bool {
	return effectCopiedValueMetered(expression, info, copiedObject, extra, nodes, nil)
}

// The optional visit hook meters initialization refinement work only. Legacy
// callers retain exactly the same evaluation and per-expression bounds.
func effectCopiedValueMetered(expression ast.Expr, info *types.Info, copiedObject func(types.Object) bool, extra func(ast.Expr, func(ast.Expr) bool) (bool, bool), nodes *int, visit func() bool) bool {
	var copied func(ast.Expr) bool
	copied = func(expression ast.Expr) bool {
		if visit != nil && !visit() {
			return false
		}
		*nodes++
		if *nodes > effectMaxASTNodes {
			return false
		}
		// Allocation's type operand is not evaluated. Every runtime operand is
		// evaluated through this same context, including after an earlier
		// unsupported operand; allocation does not erase nested effects/reads.
		if call, ok := expression.(*ast.CallExpr); ok {
			if kind, operands, supported := goAllocationOperands(call, info); kind != "" {
				accepted := supported
				for _, operand := range operands {
					accepted = copied(operand) && accepted
				}
				return accepted
			}
		}
		if extra != nil {
			if accepted, handled := extra(expression, copied); handled {
				return accepted
			}
		}
		switch value := expression.(type) {
		case *ast.BasicLit:
			return true
		case *ast.Ident:
			object := info.Uses[value]
			if copiedObject(object) {
				return true
			}
			switch object.(type) {
			case *types.Const, *types.Nil:
				return true
			}
		case *ast.ParenExpr:
			return copied(value.X)
		case *ast.UnaryExpr:
			if value.Op == token.AND {
				_, fresh := value.X.(*ast.CompositeLit)
				return fresh && copied(value.X)
			}
			if value.Op == token.ADD || value.Op == token.SUB || value.Op == token.XOR || value.Op == token.NOT {
				return effectBasic(info.TypeOf(value)) && copied(value.X)
			}
		case *ast.CompositeLit:
			typ := info.TypeOf(value)
			if typ == nil {
				return false
			}
			_, structure := typ.Underlying().(*types.Struct)
			switch typ.Underlying().(type) {
			case *types.Struct, *types.Array, *types.Slice, *types.Map:
			default:
				return false
			}
			accepted := true
			for _, element := range value.Elts {
				if pair, keyed := element.(*ast.KeyValueExpr); keyed {
					if !structure {
						accepted = copied(pair.Key) && accepted
					}
					accepted = copied(pair.Value) && accepted
				} else {
					accepted = copied(element) && accepted
				}
			}
			return accepted
		}
		return false
	}
	return copied(expression)
}

func effectFreshConstructor(fn *ast.FuncDecl, signature *types.Signature, info *types.Info) bool {
	if fn.Body == nil || len(fn.Body.List) != 1 || signature.Recv() != nil || signature.TypeParams() != nil && signature.TypeParams().Len() != 0 {
		return false
	}
	statement, ok := fn.Body.List[0].(*ast.ReturnStmt)
	if !ok || len(statement.Results) == 0 || len(statement.Results) != signature.Results().Len() {
		return false
	}
	parameters := map[types.Object]bool{}
	for i := 0; i < signature.Params().Len(); i++ {
		parameters[signature.Params().At(i)] = true
	}
	nodes := 0
	copied := func(expression ast.Expr) bool {
		return effectCopiedValue(expression, info, func(object types.Object) bool { return parameters[object] }, nil, &nodes)
	}
	fresh := false
	for _, expression := range statement.Results {
		if !copied(expression) {
			return false
		}
		for {
			if parens, ok := expression.(*ast.ParenExpr); ok {
				expression = parens.X
				continue
			}
			break
		}
		if address, ok := expression.(*ast.UnaryExpr); ok && address.Op == token.AND {
			expression = address.X
		}
		if _, ok := expression.(*ast.CompositeLit); ok {
			fresh = true
		}
		if call, ok := expression.(*ast.CallExpr); ok {
			if kind, _, supported := goAllocationOperands(call, info); kind != "" && supported {
				fresh = true
			}
		}
	}
	return fresh
}

// Reads may traverse caller-owned aliases. This is explicitly weaker than
// nonlocalState:none: the result depends on every argument/receiver's reachable
// input state. Returned references/aggregates may keep those same aliases:
// copying them has no write effect, but does not make their later use pure.
// No read is a claim that the input is independent or immutable.
func effectInputReadOnly(fn *ast.FuncDecl, signature *types.Signature, info *types.Info, directCall func(*types.Func) bool) bool {
	if fn.Body == nil || signature.TypeParams() != nil && signature.TypeParams().Len() != 0 || signature.RecvTypeParams() != nil && signature.RecvTypeParams().Len() != 0 {
		return false
	}
	if signature.Results().Len() == 0 {
		return false
	}
	local := map[types.Object]bool{}
	if signature.Recv() != nil {
		local[signature.Recv()] = true
	}
	for i := 0; i < signature.Params().Len(); i++ {
		local[signature.Params().At(i)] = true
	}
	for i := 0; i < signature.Results().Len(); i++ {
		local[signature.Results().At(i)] = true
	}
	nodes, borrowed := 0, false
	bindLocal := func(expression ast.Expr) bool {
		identifier, ok := expression.(*ast.Ident)
		if !ok {
			return false
		}
		if identifier.Name == "_" {
			return true
		}
		variable, ok := info.ObjectOf(identifier).(*types.Var)
		if !ok || variable.Pos() < fn.Pos() || variable.Pos() > fn.End() {
			return false
		}
		local[variable] = true
		return true
	}
	var read func(ast.Expr) bool
	read = func(expression ast.Expr) bool {
		if typ := info.TypeOf(expression); typ != nil {
			if basic, ok := typ.Underlying().(*types.Basic); ok && basic.Kind() == types.UnsafePointer {
				return false
			}
		}
		nodes++
		if nodes > effectMaxASTNodes {
			return false
		}
		switch value := expression.(type) {
		case *ast.BasicLit:
			return true
		case *ast.Ident:
			object := info.Uses[value]
			if _, constant := object.(*types.Const); constant {
				return true
			}
			if _, nilValue := object.(*types.Nil); nilValue {
				return true
			}
			if !local[object] {
				return false
			}
			if basic, ok := info.TypeOf(value).Underlying().(*types.Basic); ok && basic.Kind() == types.UnsafePointer {
				return false
			}
			return true
		case *ast.ParenExpr:
			return read(value.X)
		case *ast.SelectorExpr:
			selection := evaluationSelection(info, value)
			if selection == nil || selection.Kind() != types.FieldVal {
				return false
			}
			borrowed = true
			return read(value.X)
		case *ast.StarExpr:
			if _, pointer := info.TypeOf(value.X).Underlying().(*types.Pointer); !pointer {
				return false
			}
			borrowed = true
			return read(value.X)
		case *ast.IndexExpr:
			switch info.TypeOf(value.X).Underlying().(type) {
			case *types.Array, *types.Slice, *types.Map:
				borrowed = true
			case *types.Basic:
				if !effectBasic(info.TypeOf(value.X)) {
					return false
				}
			default:
				return false
			}
			return read(value.X) && read(value.Index)
		case *ast.SliceExpr:
			switch info.TypeOf(value.X).Underlying().(type) {
			case *types.Array, *types.Slice:
				borrowed = true
			case *types.Basic:
				if !effectBasic(info.TypeOf(value.X)) {
					return false
				}
			default:
				return false
			}
			return read(value.X) && (value.Low == nil || read(value.Low)) && (value.High == nil || read(value.High)) && (value.Max == nil || read(value.Max))
		case *ast.UnaryExpr:
			return (value.Op == token.ADD || value.Op == token.SUB || value.Op == token.XOR || value.Op == token.NOT) && read(value.X)
		case *ast.BinaryExpr:
			return read(value.X) && read(value.Y)
		case *ast.CallExpr:
			if kind, operands, supported := goAllocationOperands(value, info); kind != "" {
				accepted := supported
				for _, operand := range operands {
					accepted = read(operand) && accepted
				}
				return accepted
			}
			if info.Types[value.Fun].IsType() {
				return len(value.Args) == 1 && effectBasic(info.TypeOf(value)) && read(value.Args[0])
			}
			object := effectObject(value.Fun, info)
			if function, ok := object.(*types.Func); ok {
				if function.Pkg() == nil || function.Pkg().Path() == "unsafe" {
					return false
				}
				// A method value evaluates its receiver; a method expression takes
				// the receiver as its first explicit argument. Interface methods
				// and generic instantiations retain their unsupported frontier.
				if selector, ok := unwrapStateEffectExpr(value.Fun).(*ast.SelectorExpr); ok {
					if selection := evaluationSelection(info, selector); selection != nil {
						if _, dynamic := selection.Recv().Underlying().(*types.Interface); dynamic {
							return false
						}
						if selection.Kind() == types.MethodVal && !read(selector.X) {
							return false
						}
					}
				}
				for _, argument := range value.Args {
					if !read(argument) {
						return false
					}
				}
				if !directCall(function) {
					return false
				}
				// Even a scalar-returning helper can read reachable input state.
				// Conservatively preserve that influence for every composed call.
				borrowed = true
				return true
			}
			builtin, ok := object.(*types.Builtin)
			if !ok {
				return false
			}
			switch builtin.Name() {
			case "len", "cap":
				if len(value.Args) != 1 {
					return false
				}
				switch info.TypeOf(value.Args[0]).Underlying().(type) {
				case *types.Array, *types.Slice, *types.Map:
					borrowed = true
				case *types.Basic:
					if !effectBasic(info.TypeOf(value.Args[0])) {
						return false
					}
				default:
					return false
				}
			case "complex", "real", "imag", "min", "max":
			default:
				return false
			}
			for _, argument := range value.Args {
				if !read(argument) {
					return false
				}
			}
			return true
		}
		return false
	}
	var statement func(ast.Stmt) bool
	statement = func(s ast.Stmt) bool {
		nodes++
		if nodes > effectMaxASTNodes {
			return false
		}
		switch value := s.(type) {
		case *ast.BlockStmt:
			for _, child := range value.List {
				if !statement(child) {
					return false
				}
			}
			return true
		case *ast.ReturnStmt:
			for _, result := range value.Results {
				if !read(result) {
					return false
				}
				// Preserve caller alias influence even for a direct parameter
				// return, which need not traverse a field, index or pointer here.
				if !effectBasic(info.TypeOf(result)) {
					borrowed = true
				}
			}
			return true
		case *ast.IfStmt:
			return (value.Init == nil || statement(value.Init)) && read(value.Cond) && statement(value.Body) && (value.Else == nil || statement(value.Else))
		case *ast.TypeSwitchStmt:
			if value.Init != nil && !statement(value.Init) {
				return false
			}
			var guard ast.Expr
			var binding *ast.Ident
			switch assignment := value.Assign.(type) {
			case *ast.ExprStmt:
				guard = assignment.X
			case *ast.AssignStmt:
				if assignment.Tok != token.DEFINE || len(assignment.Lhs) != 1 || len(assignment.Rhs) != 1 {
					return false
				}
				var ok bool
				binding, ok = assignment.Lhs[0].(*ast.Ident)
				if !ok {
					return false
				}
				guard = assignment.Rhs[0]
			default:
				return false
			}
			assertion, ok := guard.(*ast.TypeAssertExpr)
			if !ok || assertion.Type != nil {
				return false
			}
			guardType := info.TypeOf(assertion.X)
			if guardType == nil {
				return false
			}
			if _, ok := guardType.Underlying().(*types.Interface); !ok {
				return false
			}
			if !read(assertion.X) {
				return false
			}
			// Inspecting an interface's dynamic type invokes no methods, but
			// still depends on its input. Every case, including default, must
			// independently satisfy the same read-only expression rules.
			borrowed = true
			for _, child := range value.Body.List {
				clause, ok := child.(*ast.CaseClause)
				if !ok {
					return false
				}
				nodes += 1 + len(clause.List)
				if nodes > effectMaxASTNodes {
					return false
				}
				for _, candidate := range clause.List {
					if info.Types[candidate].IsType() {
						continue
					}
					identifier, ok := candidate.(*ast.Ident)
					if !ok {
						return false
					}
					if _, ok := info.Uses[identifier].(*types.Nil); !ok {
						return false
					}
				}
				if binding != nil && binding.Name != "_" {
					// go/types defines a distinct implicit variable for each
					// clause; the guard identifier itself has no shared Def.
					variable, ok := info.Implicits[clause].(*types.Var)
					if !ok || variable.Pos() < fn.Pos() || variable.Pos() > fn.End() {
						return false
					}
					local[variable] = true
				}
				for _, body := range clause.Body {
					if !statement(body) {
						return false
					}
				}
			}
			return true
		case *ast.ForStmt:
			return (value.Init == nil || statement(value.Init)) && (value.Cond == nil || read(value.Cond)) && statement(value.Body) && (value.Post == nil || statement(value.Post))
		case *ast.RangeStmt:
			// Channels schedule; range functions invoke callbacks. Neither is
			// admitted by an ordinary aggregate read proof.
			switch typ := info.TypeOf(value.X).Underlying().(type) {
			case *types.Array, *types.Slice, *types.Map:
				borrowed = true
			case *types.Basic:
				if typ.Info()&(types.IsString|types.IsInteger) == 0 {
					return false
				}
			default:
				return false
			}
			return read(value.X) && (value.Key == nil || bindLocal(value.Key)) && (value.Value == nil || bindLocal(value.Value)) && statement(value.Body)
		case *ast.IncDecStmt:
			return read(value.X) && bindLocal(value.X)
		case *ast.BranchStmt:
			return value.Label == nil && (value.Tok == token.BREAK || value.Tok == token.CONTINUE)
		case *ast.DeclStmt:
			declaration, ok := value.Decl.(*ast.GenDecl)
			if !ok || declaration.Tok != token.VAR {
				return false
			}
			for _, spec := range declaration.Specs {
				binding, ok := spec.(*ast.ValueSpec)
				if !ok {
					return false
				}
				for _, expression := range binding.Values {
					if !read(expression) {
						return false
					}
				}
				for _, name := range binding.Names {
					if !bindLocal(name) {
						return false
					}
				}
			}
			return true
		case *ast.AssignStmt:
			// Only local variable bindings can change. Field/index/pointer writes
			// are rejected even when the receiver appears freshly allocated.
			for _, rhs := range value.Rhs {
				if !read(rhs) {
					return false
				}
			}
			for _, lhs := range value.Lhs {
				if !bindLocal(lhs) {
					return false
				}
			}
			return true
		}
		return false
	}
	return statement(fn.Body) && borrowed
}

func unwrapStateEffectExpr(expression ast.Expr) ast.Expr {
	for {
		paren, ok := expression.(*ast.ParenExpr)
		if !ok {
			return expression
		}
		expression = paren.X
	}
}

// Source imports can be rewritten by the selected Go build (notably vendor
// packages). Only that package's go-list mapping authorizes a rewritten path.
// Missing selected exports remain errors; never resolve against another build.
type effectPackageImporter struct {
	base    types.Importer
	imports map[string]string
}

func (i effectPackageImporter) Import(path string) (*types.Package, error) {
	if selected, found := i.imports[path]; found {
		path = selected
	}
	return i.base.Import(path)
}

func (a *effectAnalyzer) load(path string) *effectPackage {
	if a.accessed != nil && !a.accessed[path] {
		if len(a.accessed) >= effectMaxPackages {
			return &effectPackage{error: "package-analysis-budget"}
		}
		a.accessed[path] = true
	}
	if loaded := a.loaded[path]; loaded != nil {
		return loaded
	}
	result := &effectPackage{callableTypes: map[string]effectCallableType{}, decls: map[string]effectDeclaration{}, linked: map[string]bool{}, linknameExposure: map[string]bool{}, parsedFiles: map[*token.File]bool{}}
	if a.accessed == nil && len(a.loaded) >= effectMaxPackages {
		result.error = "package-analysis-budget"
		return result
	}
	a.loaded[path] = result
	p, found := a.listed[path]
	if !found {
		result.error = "package-source-unavailable"
		return result
	}
	if len(p.CgoFiles) != 0 {
		result.error = "cgo-package"
		return result
	}
	files := []*ast.File{}
	bodies := map[*ast.File][]byte{}
	paths := map[*ast.File]string{}
	for _, name := range p.GoFiles {
		body, err := os.ReadFile(filepath.Join(p.Dir, name))
		if err != nil {
			result.error = "source-read-failed"
			return result
		}
		parsed, err := parser.ParseFile(a.fset, filepath.Join(p.Dir, name), body, parser.ParseComments|parser.SkipObjectResolution)
		if err != nil {
			result.error = "source-parse-failed"
			return result
		}
		files = append(files, parsed)
		result.parsedFiles[a.fset.File(parsed.Pos())] = true
		bodies[parsed] = body
		paths[parsed] = filepath.ToSlash(name)
		for _, group := range parsed.Comments {
			for _, comment := range group.List {
				parts := strings.Fields(comment.Text)
				if len(parts) >= 2 && parts[0] == "//go:linkname" {
					// Only an unambiguous one-argument directive exposes the existing
					// local symbol. Repeated or two-argument directives retain the barrier.
					result.linknameExposure[parts[1]] = len(parts) == 2 && !result.linked[parts[1]]
					result.linked[parts[1]] = true
				}
			}
		}
	}
	info := &types.Info{InitOrder: []*types.Initializer{}, Types: map[ast.Expr]types.TypeAndValue{}, Defs: map[*ast.Ident]types.Object{}, Uses: map[*ast.Ident]types.Object{}, Implicits: map[ast.Node]types.Object{}, Selections: map[*ast.SelectorExpr]*types.Selection{}, Instances: map[*ast.Ident]types.Instance{}}
	config := types.Config{Importer: effectPackageImporter{base: a.importer, imports: p.ImportMap}, Sizes: a.sizes}
	if p.Module != nil && p.Module.GoVersion != "" {
		config.GoVersion = "go" + p.Module.GoVersion
	}
	typed, err := config.Check(path, a.fset, files, info)
	if err != nil {
		result.error = "native-type-reconstruction-failed"
		return result
	}
	result.info = info
	if a.retainInitializerUnits {
		result.files, result.bodies, result.paths, result.typed = files, bodies, paths, typed
	}
	for _, file := range files {
		for _, declaration := range file.Decls {
			if group, ok := declaration.(*ast.GenDecl); ok && group.Tok == token.TYPE {
				for _, spec := range group.Specs {
					ts, ok := spec.(*ast.TypeSpec)
					if !ok || ts.Assign.IsValid() || ts.TypeParams != nil {
						continue
					}
					if _, ok := ts.Type.(*ast.FuncType); !ok {
						continue
					}
					if len(result.callableTypes) < 512 {
						result.callableTypes[ts.Name.Name] = effectCallableType{ts, paths[file], bodies[file]}
					}
				}
			}
			fn, ok := declaration.(*ast.FuncDecl)
			if !ok {
				continue
			}
			obj, ok := info.Defs[fn.Name].(*types.Func)
			if !ok {
				continue
			}
			result.decls[effectFunctionID(obj)] = effectDeclaration{fn: fn, obj: obj, file: paths[file], body: bodies[file]}
		}
	}
	return result
}

func effectObject(expr ast.Expr, info *types.Info) types.Object {
	switch e := expr.(type) {
	case *ast.Ident:
		return info.Uses[e]
	case *ast.SelectorExpr:
		if selection := evaluationSelection(info, e); selection != nil {
			return selection.Obj()
		}
		return info.Uses[e.Sel]
	case *ast.ParenExpr:
		return effectObject(e.X, info)
	}
	return nil
}

// Partial source witnesses are independent of a complete effect certificate.
// Locations denote possible input-reachable storage; absence never proves purity.
func (a *effectAnalyzer) inputRelativeWrites(fn *ast.FuncDecl, signature *types.Signature, info *types.Info, directCall func(*types.Func) *functionEffect) inputWriteEvidence {
	out := inputWriteEvidence{Version: 1, Writes: []inputWrite{}, Unknowns: []string{}}
	unknown := map[string]bool{"input-write-transfer-incomplete": true}
	if fn.Body == nil {
		out.Unknowns = []string{"native-body"}
		return out
	}
	type location struct {
		root     inputWriteRoot
		rootType string
		steps    []inputWriteStep
		typ      types.Type
		slot     bool
		widened  bool
		backing  string
	}
	typeName := func(t types.Type) string {
		return types.TypeString(t, func(p *types.Package) string { return p.Path() })
	}
	formals := map[types.Object]location{}
	addFormal := func(v *types.Var, root inputWriteRoot) {
		if v != nil {
			formals[v] = location{root: root, rootType: typeName(v.Type()), steps: []inputWriteStep{}, typ: v.Type()}
		}
	}
	addFormal(signature.Recv(), inputWriteRoot{Kind: "receiver"})
	for i := 0; i < signature.Params().Len(); i++ {
		index := i
		addFormal(signature.Params().At(i), inputWriteRoot{Kind: "argument", Index: &index})
	}
	aliases := map[types.Object][]ast.Expr{}
	reboundFormals := map[types.Object]bool{}
	addressedBindings := map[types.Object]bool{}
	nestedBindings := false
	nodes := 0
	ast.Inspect(fn.Body, func(n ast.Node) bool {
		if n == nil {
			return true
		}
		nodes++
		if nodes > effectMaxASTNodes {
			unknown["input-write-analysis-budget"] = true
			return false
		}
		if _, nested := n.(*ast.FuncLit); nested {
			nestedBindings = true
			for formal := range formals {
				reboundFormals[formal] = true
			}
			unknown["nested-function-effects-unmodeled"] = true
			return false
		}
		bind := func(id *ast.Ident, rhs ast.Expr) {
			if id == nil || rhs == nil {
				return
			}
			v, ok := info.ObjectOf(id).(*types.Var)
			if ok && v.Pos() >= fn.Pos() && v.Pos() < fn.End() {
				aliases[v] = append(aliases[v], rhs)
			}
		}
		switch v := n.(type) {
		case *ast.AssignStmt:
			for _, lhs := range v.Lhs {
				if id, ok := lhs.(*ast.Ident); ok {
					if _, formal := formals[info.ObjectOf(id)]; formal {
						reboundFormals[info.ObjectOf(id)] = true
					}
				}
			}
			if len(v.Lhs) == len(v.Rhs) && (v.Tok == token.ASSIGN || v.Tok == token.DEFINE) {
				for i, lhs := range v.Lhs {
					if id, ok := lhs.(*ast.Ident); ok {
						bind(id, v.Rhs[i])
					}
				}
			} else {
				unknown["tuple-or-compound-binding-unmodeled"] = true
			}
		case *ast.RangeStmt:
			for _, lhs := range []ast.Expr{v.Key, v.Value} {
				if id, ok := lhs.(*ast.Ident); ok {
					if _, formal := formals[info.ObjectOf(id)]; formal {
						reboundFormals[info.ObjectOf(id)] = true
					}
				}
			}
		case *ast.UnaryExpr:
			if v.Op == token.AND {
				operand := v.X
				for {
					if paren, ok := operand.(*ast.ParenExpr); ok {
						operand = paren.X
					} else {
						break
					}
				}
				if id, ok := operand.(*ast.Ident); ok {
					addressedBindings[info.ObjectOf(id)] = true
					if _, formal := formals[info.ObjectOf(id)]; formal {
						reboundFormals[info.ObjectOf(id)] = true
						unknown["formal-binding-address-escape"] = true
					}
				}
			}
		case *ast.ValueSpec:
			if len(v.Names) == len(v.Values) {
				for i, id := range v.Names {
					bind(id, v.Values[i])
				}
			} else {
				unknown["tuple-or-uninitialized-binding-unmodeled"] = true
			}
		}
		return true
	})
	appendStep := func(l location, step inputWriteStep) location {
		l.steps = append([]inputWriteStep{}, l.steps...)
		if l.widened {
			return l
		}
		if len(l.steps) >= 8 {
			l.steps = []inputWriteStep{}
			l.widened = true
			unknown["input-write-path-widened-to-formal"] = true
			return l
		}
		l.steps = append(l.steps, step)
		return l
	}
	deref := func(l location) (location, bool) {
		p, ok := l.typ.Underlying().(*types.Pointer)
		if !ok {
			return l, false
		}
		l = appendStep(l, inputWriteStep{Kind: "deref"})
		l.typ = p.Elem()
		l.slot = true
		return l, true
	}
	steps := 0
	visiting := map[types.Object]bool{}
	var resolve func(ast.Expr, int) []location
	resolve = func(expr ast.Expr, depth int) []location {
		if expr == nil {
			return nil
		}
		steps++
		if depth >= 64 || steps > effectMaxASTNodes {
			unknown["input-write-resolution-budget"] = true
			return nil
		}
		switch v := expr.(type) {
		case *ast.ParenExpr:
			return resolve(v.X, depth+1)
		case *ast.Ident:
			obj := info.ObjectOf(v)
			if addressedBindings[obj] {
				unknown["binding-address-escape-provenance-unmodeled"] = true
				return nil
			}
			if l, ok := formals[obj]; ok {
				if reboundFormals[obj] {
					unknown["reassigned-or-escaped-formal-provenance-unmodeled"] = true
					return nil
				}
				return []location{l}
			}
			if nestedBindings {
				unknown["captured-binding-provenance-unmodeled"] = true
				return nil
			}
			if visiting[obj] {
				unknown["input-write-alias-cycle"] = true
				return nil
			}
			visiting[obj] = true
			defer delete(visiting, obj)
			result := []location{}
			if len(aliases[obj]) > 1 {
				unknown["local-alias-union-not-exclusive"] = true
			}
			for _, rhs := range aliases[obj] {
				for _, l := range resolve(rhs, depth+1) {
					l.slot = false
					l.typ = info.TypeOf(v)
					result = append(result, l)
					if len(result) >= 256 {
						unknown["input-write-alias-union-budget"] = true
						return result
					}
				}
			}
			return result
		case *ast.StarExpr:
			result := []location{}
			for _, l := range resolve(v.X, depth+1) {
				if next, ok := deref(l); ok {
					result = append(result, next)
				}
			}
			return result
		case *ast.SelectorExpr:
			selection := evaluationSelection(info, v)
			if selection == nil || selection.Kind() != types.FieldVal {
				return nil
			}
			result := []location{}
			for _, l := range resolve(v.X, depth+1) {
				valid := true
				for _, index := range selection.Index() {
					if next, ok := deref(l); ok {
						l = next
					}
					structure, ok := l.typ.Underlying().(*types.Struct)
					if !ok || index >= structure.NumFields() {
						valid = false
						break
					}
					field := structure.Field(index)
					pkg := ""
					if field.Pkg() != nil {
						pkg = field.Pkg().Path()
					}
					l = appendStep(l, inputWriteStep{Kind: "field", Package: pkg, OwnerType: typeName(l.typ), Name: field.Name(), Index: []int{index}})
					l.typ = field.Type()
				}
				if valid {
					result = append(result, l)
				}
			}
			return result
		case *ast.IndexExpr:
			result := []location{}
			for _, l := range resolve(v.X, depth+1) {
				if next, ok := deref(l); ok {
					l = next
				}
				container := ""
				switch t := l.typ.Underlying().(type) {
				case *types.Slice:
					container = "slice"
					l.typ = t.Elem()
					l.slot = true
				case *types.Map:
					container = "map"
					l.typ = t.Elem()
					l.slot = true
				case *types.Array:
					container = "array"
					l.typ = t.Elem()
				}
				if container != "" {
					if l.backing != "" {
						container = l.backing
						l.backing = ""
					}
					l = appendStep(l, inputWriteStep{Kind: "element", Container: container})
					result = append(result, l)
				}
			}
			return result
		case *ast.SliceExpr:
			result := []location{}
			for _, l := range resolve(v.X, depth+1) {
				if next, ok := deref(l); ok {
					l = next
				}
				switch l.typ.Underlying().(type) {
				case *types.Array:
					l.backing = "array"
					if !l.slot {
						unknown["slice-of-local-value-storage"] = true
						continue
					}
				case *types.Slice:
				default:
					continue
				}
				l.typ = info.TypeOf(v)
				result = append(result, l)
			}
			return result
		case *ast.CallExpr:
			if builtin, ok := effectObject(v.Fun, info).(*types.Builtin); ok && builtin.Name() == "append" && len(v.Args) > 0 {
				unknown["append-result-may-alias-input-or-fresh"] = true
				return resolve(v.Args[0], depth+1)
			}
			unknown["call-return-alias-unmodeled"] = true
			return nil
		case *ast.UnaryExpr:
			if v.Op == token.AND {
				unknown["address-derived-alias-unmodeled"] = true
			}
			return nil
		}
		return nil
	}
	serialized := map[string]inputWrite{}
	emit := func(l location, n ast.Node, mode string, via *inputWriteVia) {
		if !l.slot {
			return
		}
		start, end := a.fset.PositionFor(n.Pos(), false), a.fset.PositionFor(n.End(), false)
		if l.widened {
			mode = "reachable"
		}
		if len(l.rootType) > 2048 {
			unknown["input-write-type-identity-budget"] = true
			return
		}
		write := inputWrite{Root: l.root, RootType: l.rootType, Steps: l.steps, Mode: mode, Witness: inputWriteWitness{StartOffset: start.Offset, EndOffset: end.Offset, StartLine: start.Line, EndLine: end.Line}, Via: via}
		bytes, _ := json.Marshal(write)
		key := string(bytes)
		if _, exists := serialized[key]; !exists && len(serialized) >= 256 {
			unknown["input-write-location-budget"] = true
			return
		}
		serialized[key] = write
	}
	target := func(expr ast.Expr, n ast.Node) {
		for _, l := range resolve(expr, 0) {
			emit(l, n, "replace", nil)
		}
	}
	compositionCalls := 0
	compose := func(call *ast.CallExpr) {
		function, ok := effectObject(call.Fun, info).(*types.Func)
		if !ok {
			unknown["dynamic-callee-write-transfer-unmodeled"] = true
			return
		}
		sig, ok := function.Type().(*types.Signature)
		if !ok {
			return
		}
		if function.Pkg() != nil && function.Pkg().Path() == "unsafe" {
			unknown["unsafe-write-transfer-unmodeled"] = true
			return
		}
		if sig.Variadic() || call.Ellipsis.IsValid() || sig.TypeParams() != nil && sig.TypeParams().Len() > 0 {
			unknown["variadic-or-generic-write-transfer-unmodeled"] = true
			return
		}
		actuals := append([]ast.Expr{}, call.Args...)
		var receiver ast.Expr
		if sig.Recv() != nil {
			selected, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				unknown["receiver-write-binding-unmodeled"] = true
				return
			}
			selection := evaluationSelection(info, selected)
			if selection == nil {
				unknown["receiver-write-binding-unmodeled"] = true
				return
			}
			switch selection.Kind() {
			case types.MethodVal:
				receiver = selected.X
			case types.MethodExpr:
				if len(actuals) == 0 {
					return
				}
				receiver = actuals[0]
				actuals = actuals[1:]
			default:
				return
			}
			typ := info.TypeOf(receiver)
			if typ == nil {
				return
			}
			if _, dynamic := typ.Underlying().(*types.Interface); dynamic {
				unknown["interface-write-transfer-unmodeled"] = true
				return
			}
			// Promoted methods need the compiler's complete embedded receiver path.
			if len(selection.Index()) != 1 {
				unknown["promoted-receiver-write-transfer-unmodeled"] = true
				return
			}
		}
		if len(actuals) != sig.Params().Len() {
			unknown["tuple-write-binding-unmodeled"] = true
			return
		}
		for _, expr := range actuals {
			if _, tuple := info.TypeOf(expr).(*types.Tuple); tuple {
				unknown["tuple-write-binding-unmodeled"] = true
				return
			}
		}
		compositionCalls++
		if compositionCalls > 32 {
			unknown["callee-write-composition-budget"] = true
			return
		}
		child := directCall(function)
		if child == nil {
			unknown["recursive-or-unavailable-callee-write-transfer"] = true
			return
		}
		if child.Status != "verified" {
			unknown["callee-effects-remain-unknown"] = true
		}
		for writeIndex, write := range child.InputWrites.Writes {
			var actual ast.Expr
			if write.Root.Kind == "receiver" {
				actual = receiver
			} else if write.Root.Index != nil && *write.Root.Index >= 0 && *write.Root.Index < len(actuals) {
				actual = actuals[*write.Root.Index]
			}
			if actual == nil {
				unknown["callee-formal-write-binding-unmodeled"] = true
				continue
			}
			childSteps := write.Steps
			for _, base := range resolve(actual, 0) {
				l := base
				pathSteps := childSteps
				actualType := typeName(l.typ)
				if actualType != write.RootType {
					if write.Root.Kind == "receiver" && write.RootType == "*"+actualType && len(pathSteps) > 0 && pathSteps[0].Kind == "deref" {
						// Implicit address names this exact slot, not the caller's formal slot.
						pathSteps = pathSteps[1:]
					} else if write.Root.Kind == "receiver" && actualType == "*"+write.RootType {
						next, ok := deref(l)
						if !ok {
							continue
						}
						l = next
						l.slot = false
					} else {
						unknown["callee-formal-type-transfer-unmodeled"] = true
						continue
					}
				}
				valid := true
				for _, step := range pathSteps {
					steps++
					if steps > effectMaxASTNodes {
						unknown["input-write-resolution-budget"] = true
						valid = false
						break
					}
					switch step.Kind {
					case "deref":
						next, ok := deref(l)
						if !ok {
							valid = false
						} else {
							l = next
						}
					case "field":
						structure, ok := l.typ.Underlying().(*types.Struct)
						if !ok || len(step.Index) != 1 || step.Index[0] < 0 || step.Index[0] >= structure.NumFields() || typeName(l.typ) != step.OwnerType {
							valid = false
							break
						}
						field := structure.Field(step.Index[0])
						pkg := ""
						if field.Pkg() != nil {
							pkg = field.Pkg().Path()
						}
						if field.Name() != step.Name || pkg != step.Package {
							valid = false
							break
						}
						l = appendStep(l, step)
						l.typ = field.Type()
					case "element":
						container := ""
						switch typ := l.typ.Underlying().(type) {
						case *types.Slice:
							container = "slice"
							l.typ = typ.Elem()
							l.slot = true
						case *types.Map:
							container = "map"
							l.typ = typ.Elem()
							l.slot = true
						case *types.Array:
							container = "array"
							l.typ = typ.Elem()
						}
						if container != step.Container {
							valid = false
							break
						}
						if l.backing != "" {
							step.Container = l.backing
							l.backing = ""
						}
						l = appendStep(l, step)
					default:
						valid = false
					}
					if !valid {
						break
					}
				}
				if !valid {
					unknown["callee-location-transfer-unmodeled"] = true
					continue
				}
				if len(childSteps) == 0 && write.Mode == "reachable" {
					l.widened = true
					l.steps = []inputWriteStep{}
					l.slot = true
					unknown["callee-write-widened-to-formal"] = true
				}
				emit(l, call, write.Mode, &inputWriteVia{Function: child.ID, WriteIndex: writeIndex})
			}
		}
	}

	nodes = 0
	ast.Inspect(fn.Body, func(n ast.Node) bool {
		if n == nil {
			return true
		}
		nodes++
		if nodes > effectMaxASTNodes {
			unknown["input-write-analysis-budget"] = true
			return false
		}
		if _, nested := n.(*ast.FuncLit); nested {
			unknown["nested-function-effects-unmodeled"] = true
			return false
		}
		switch v := n.(type) {
		case *ast.AssignStmt:
			for _, lhs := range v.Lhs {
				target(lhs, lhs)
			}
		case *ast.IncDecStmt:
			target(v.X, v.X)
		case *ast.RangeStmt:
			if v.Tok == token.ASSIGN {
				if v.Key != nil {
					target(v.Key, v.Key)
				}
				if v.Value != nil {
					target(v.Value, v.Value)
				}
			}
		case *ast.CallExpr:
			builtin, ok := effectObject(v.Fun, info).(*types.Builtin)
			if !ok {
				compose(v)
				break
			}
			name := builtin.Name()
			if name != "append" && name != "copy" && name != "delete" && name != "clear" {
				break
			}
			if len(v.Args) == 0 || name == "append" && len(v.Args) < 2 {
				break
			}
			if name == "append" {
				unknown["append-result-may-alias-input-or-fresh"] = true
			}
			for _, l := range resolve(v.Args[0], 0) {
				container := ""
				switch t := l.typ.Underlying().(type) {
				case *types.Slice:
					container = "slice"
					l.typ = t.Elem()
				case *types.Map:
					container = "map"
					l.typ = t.Elem()
				}
				if container != "" {
					if l.backing != "" {
						container = l.backing
						l.backing = ""
					}
					l = appendStep(l, inputWriteStep{Kind: "element", Container: container})
					l.slot = true
					emit(l, v, "reachable", nil)
				}
			}
		case *ast.GoStmt, *ast.DeferStmt:
			unknown["deferred-or-concurrent-transfer-unmodeled"] = true
		}
		return true
	})
	keys := make([]string, 0, len(serialized))
	for key := range serialized {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		out.Writes = append(out.Writes, serialized[key])
	}
	out.Unknowns = effectSorted(unknown)
	return out
}

func (a *effectAnalyzer) analyze(id string) *functionEffect {
	if found := a.foreign[id]; found != nil {
		return found
	}
	if found := a.results[id]; found != nil {
		return found
	}
	if len(a.results) >= effectMaxFunctions {
		return nil
	}
	separator := strings.IndexByte(id, '#')
	if separator <= 0 {
		return nil
	}
	path := id[:separator]
	binding, bound := a.bindings[path]
	if !bound {
		return nil
	}
	result := &functionEffect{ID: id, Package: path, PackageSourceDigest: binding.SourceDigest, Status: "unknown", NonlocalState: "unknown", ControlEffects: "may-panic-or-diverge", InputInfluence: "all-arguments-and-receiver", Calls: []string{}, Reasons: []string{}, InputWrites: inputWriteEvidence{Version: 1, Writes: []inputWrite{}, Unknowns: []string{"source-unavailable"}}, ResultAliases: resultAliasEvidence{Version: 1, Aliases: []resultAlias{}, Unknowns: []string{"source-unavailable"}}}
	a.results[id] = result
	a.visiting[id] = true
	defer delete(a.visiting, id)
	p := a.load(path)
	if p.error != "" {
		result.Reasons = []string{p.error}
		return result
	}
	declaration, found := p.decls[id]
	if !found {
		result.Reasons = []string{"source-declaration-unavailable"}
		return result
	}
	fn, info := declaration.fn, p.info
	result.Path = declaration.file
	result.FileDigest = digest(declaration.body)
	start, end := a.fset.PositionFor(fn.Pos(), false), a.fset.PositionFor(fn.End(), false)
	result.StartLine, result.EndLine = start.Line, end.Line
	result.StartOffset, result.EndOffset = start.Offset, end.Offset
	result.BodyDigest = digest(declaration.body[start.Offset:end.Offset])
	signature := declaration.obj.Type().(*types.Signature)
	result.Receiver = signature.Recv() != nil
	result.ParameterCount = signature.Params().Len()
	resultCount := signature.Results().Len()
	result.ResultCount = &resultCount
	if p.linked[fn.Name.Name] {
		result.ResultAliases = resultAliasEvidence{Version: 1, Aliases: []resultAlias{}, Unknowns: []string{"compiler-linkname-directive"}}
	} else {
		result.ResultAliases = a.partialResultAliases(fn, signature, info, func(*types.Func) *functionEffect { return nil })
	}
	reasons := map[string]bool{}
	calls := map[string]bool{}
	// Required roots and their value/read-only proof closure have priority over
	// optional write composition. This first pass retains direct source writes
	// without letting a mutable frontier consume the shared function budget.
	result.InputWrites = a.inputRelativeWrites(fn, signature, info, func(*types.Func) *functionEffect { return nil })
	result.Calls = effectSorted(calls)
	if p.linked[fn.Name.Name] {
		reasons["compiler-linkname-directive"] = true
	}
	if signature.Recv() != nil && !effectBasic(signature.Recv().Type()) {
		reasons["mutable-or-reference-receiver"] = true
	}
	for i := 0; i < signature.Params().Len(); i++ {
		if !effectBasic(signature.Params().At(i).Type()) {
			reasons["non-value-parameter"] = true
		}
	}
	for i := 0; i < signature.Results().Len(); i++ {
		if !effectBasic(signature.Results().At(i).Type()) {
			reasons["non-value-result"] = true
		}
	}
	if signature.TypeParams() != nil && signature.TypeParams().Len() != 0 {
		reasons["generic-type-parameter"] = true
	}
	if fn.Body == nil {
		reasons["native-body"] = true
	}
	if fn.Doc != nil {
		for _, c := range fn.Doc.List {
			if strings.HasPrefix(c.Text, "//go:") && strings.Contains(c.Text, "linkname") {
				reasons["compiler-linkname-directive"] = true
			}
		}
	}
	if len(result.InputWrites.Writes) == 0 && !reasons["compiler-linkname-directive"] && effectFreshConstructor(fn, signature, info) {
		result.Status, result.NonlocalState = "verified", "none"
		return result
	}
	readonlyCall := func(function *types.Func) bool {
		callee := effectFunctionID(function)
		calls[callee] = true
		if a.visiting[callee] {
			return false
		}
		child := a.analyze(callee)
		return child != nil && child.Status == "verified" && (child.NonlocalState == "none" || child.NonlocalState == "input-read-only")
	}
	if len(result.InputWrites.Writes) == 0 && !reasons["compiler-linkname-directive"] && effectInputReadOnly(fn, signature, info, readonlyCall) {
		result.Status, result.NonlocalState = "verified", "input-read-only"
		result.Calls = effectSorted(calls)
		return result
	}
	result.Calls = effectSorted(calls)
	if len(result.InputWrites.Writes) > 0 {
		reasons["input-relative-write-provenance-partial"] = true
	}
	// Unsupported signatures are explicit frontier nodes. Do not recursively
	// traverse thousands of implementation details that cannot yet be closed.
	if len(reasons) != 0 {
		result.Reasons = effectSorted(reasons)
		return result
	}
	nodes := 0
	ast.Inspect(fn.Body, func(node ast.Node) bool {
		if node == nil {
			return true
		}
		nodes++
		if nodes > effectMaxASTNodes {
			reasons["function-analysis-budget"] = true
			return false
		}
		switch n := node.(type) {
		case *ast.BlockStmt, *ast.ReturnStmt, *ast.IfStmt, *ast.ForStmt, *ast.RangeStmt, *ast.SwitchStmt, *ast.CaseClause, *ast.BranchStmt, *ast.LabeledStmt, *ast.EmptyStmt, *ast.ExprStmt, *ast.DeclStmt, *ast.GenDecl, *ast.ValueSpec:
		case *ast.AssignStmt:
			for _, lhs := range n.Lhs {
				identifier, ok := lhs.(*ast.Ident)
				if !ok {
					reasons["indirect-write"] = true
					continue
				}
				if identifier.Name == "_" {
					continue
				}
				variable, ok := info.ObjectOf(identifier).(*types.Var)
				if !ok || variable.Pos() < fn.Pos() || variable.Pos() > fn.End() {
					reasons["nonlocal-write"] = true
				}
			}
		case *ast.IncDecStmt:
			identifier, ok := n.X.(*ast.Ident)
			if !ok {
				reasons["indirect-write"] = true
				break
			}
			variable, ok := info.ObjectOf(identifier).(*types.Var)
			if !ok || variable.Pos() < fn.Pos() || variable.Pos() > fn.End() {
				reasons["nonlocal-write"] = true
			}
		case *ast.CallExpr:
			if value := info.Types[n.Fun]; value.IsType() {
				if !effectBasic(info.TypeOf(n)) {
					reasons["non-value-conversion"] = true
				}
				break
			}
			switch object := effectObject(n.Fun, info).(type) {
			case *types.Builtin:
				switch object.Name() {
				case "len", "cap", "complex", "real", "imag", "min", "max":
				default:
					reasons["unsupported-builtin"] = true
				}
			case *types.Func:
				if object.Pkg() != nil && object.Pkg().Path() == "unsafe" {
					reasons["unsafe-operation"] = true
					break
				}
				calls[effectFunctionID(object)] = true
			default:
				reasons["dynamic-call"] = true
			}
		case *ast.Ident:
			if variable, ok := info.Uses[n].(*types.Var); ok {
				if variable.Pos() < fn.Pos() || variable.Pos() > fn.End() {
					reasons["nonlocal-read"] = true
				}
				if !effectBasic(variable.Type()) {
					reasons["non-value-storage"] = true
				}
			}
		case *ast.BasicLit, *ast.ParenExpr, *ast.BinaryExpr, *ast.IndexExpr, *ast.SliceExpr, *ast.SelectorExpr:
		case *ast.UnaryExpr:
			if n.Op == token.AND || n.Op == token.ARROW {
				reasons["reference-or-channel-operation"] = true
			}
		default:
			reasons["unsupported-syntax"] = true
		}
		if expression, ok := node.(ast.Expr); ok {
			value, recorded := info.Types[expression]
			if recorded && !value.IsType() && !effectBasicResult(value.Type) {
				// Function references are analyzed at their CallExpr; package
				// names and builtins do not denote mutable values themselves.
				_, namedFunction := effectObject(expression, info).(*types.Func)
				_, builtin := effectObject(expression, info).(*types.Builtin)
				if !namedFunction && !builtin {
					reasons["non-value-expression"] = true
				}
			}
		}
		return true
	})
	result.Calls = effectSorted(calls)
	readsInput := false
	for _, callee := range result.Calls {
		if a.visiting[callee] {
			reasons["recursive-call-cycle"] = true
			continue
		}
		child := a.analyze(callee)
		if child == nil {
			reasons["callee-analysis-unavailable"] = true
		} else if child.Status != "verified" {
			reasons["callee-effects-unknown"] = true
		} else if child.NonlocalState == "input-read-only" {
			readsInput = true
		}
	}
	result.Reasons = effectSorted(reasons)
	if len(reasons) == 0 {
		result.Status, result.NonlocalState = "verified", "none"
		if readsInput {
			result.NonlocalState = "input-read-only"
		}
	}
	return result
}

// enrichWrites runs only after every required root has had the same bounded
// proof-analysis opportunity. A child's final write ordering is fixed before
// its parent records a via index; visiting cycles never supply provisional
// evidence. Verified summaries already prove no writes and need no enrichment.
// The sidecar policy bounds emitted certificate depth. Legacy dependency
// output keeps its existing policy; direct writes have no via edges.
func (a *effectAnalyzer) inputWriteWitnessBounded(write inputWrite) bool {
	if a.writeWitnessLimit <= 0 {
		return true
	}
	for depth := 0; write.Via != nil; depth++ {
		if depth >= a.writeWitnessLimit {
			return false
		}
		child := a.results[write.Via.Function]
		if child == nil {
			child = a.foreign[write.Via.Function]
		}
		if child == nil || write.Via.WriteIndex < 0 || write.Via.WriteIndex >= len(child.InputWrites.Writes) {
			return false
		}
		write = child.InputWrites.Writes[write.Via.WriteIndex]
	}
	return true
}

func (a *effectAnalyzer) enrichWrites(id string, visiting, finished map[string]bool) *functionEffect {
	if visiting[id] {
		return nil
	}
	result := a.analyze(id)
	if result == nil || finished[id] || result.Status == "verified" {
		return result
	}
	visiting[id] = true
	defer func() { delete(visiting, id); finished[id] = true }()
	p := a.loaded[result.Package]
	if p == nil || p.error != "" {
		return result
	}
	declaration, found := p.decls[id]
	if !found {
		return result
	}
	calls := map[string]bool{}
	for _, callee := range result.Calls {
		calls[callee] = true
	}
	directWrites := result.InputWrites
	enriched := a.inputRelativeWrites(declaration.fn, declaration.obj.Type().(*types.Signature), p.info, func(function *types.Func) *functionEffect {
		callee := effectFunctionID(function)
		calls[callee] = true
		return a.enrichWrites(callee, visiting, finished)
	})
	// Optional composition shares a per-function work budget. It must not
	// displace direct source writes already established by the first pass.
	writes, unknowns := map[string]inputWrite{}, map[string]bool{}
	for _, reason := range append(directWrites.Unknowns, enriched.Unknowns...) {
		unknowns[reason] = true
	}
	for _, batch := range [][]inputWrite{directWrites.Writes, enriched.Writes} {
		for _, write := range batch {
			if !a.inputWriteWitnessBounded(write) {
				unknowns["input-write-witness-unavailable-or-depth-budget"] = true
				continue
			}
			raw, _ := json.Marshal(write)
			key := string(raw)
			if _, found := writes[key]; !found && len(writes) >= 256 {
				unknowns["input-write-location-budget"] = true
				continue
			}
			writes[key] = write
		}
	}
	keys := map[string]bool{}
	for key := range writes {
		keys[key] = true
	}
	enriched.Writes = []inputWrite{}
	for _, key := range effectSorted(keys) {
		enriched.Writes = append(enriched.Writes, writes[key])
	}
	enriched.Unknowns = effectSorted(unknowns)
	result.InputWrites = enriched
	result.Calls = effectSorted(calls)
	if len(result.InputWrites.Writes) > 0 {
		reasons := map[string]bool{"input-relative-write-provenance-partial": true}
		for _, reason := range result.Reasons {
			reasons[reason] = true
		}
		result.Reasons = effectSorted(reasons)
	}
	return result
}

func dependencyEffects(listed []listedPackage, bindings []packageBinding, factsFile, policyFile, arch string) interface{} {
	record, _ := dependencyEffectsWithAnalyzer(listed, bindings, factsFile, policyFile, arch)
	return record
}

func dependencyEffectsWithAnalyzer(listed []listedPackage, bindings []packageBinding, factsFile, policyFile, arch string) (interface{}, *effectAnalyzer) {
	policyDigest := sharedEffectPolicyDigest(policyFile)
	raw, err := os.ReadFile(factsFile)
	must(err)
	var facts struct {
		Kind, Compiler, Target string
		SourceDigests          map[string]string
		SourceCoordinates      *goSourceCoordinates `json:"sourceCoordinates"`
		Symbols                []struct {
			ID string `json:"id"`
		}
		Calls []struct{ Kind, Target string }
	}
	must(json.Unmarshal(raw, &facts))
	requirePhysicalSourceCoordinates(facts.SourceCoordinates)
	if facts.Kind != "GoCompilerSourceFacts" || facts.Compiler != runtime.Version() {
		panic("effects require facts from the selected native compiler")
	}
	a := &effectAnalyzer{fset: token.NewFileSet(), sizes: types.SizesFor("gc", arch), listed: map[string]listedPackage{}, bindings: map[string]packageBinding{}, loaded: map[string]*effectPackage{}, results: map[string]*functionEffect{}, visiting: map[string]bool{}}
	if a.sizes == nil {
		panic("unsupported selected compiler architecture")
	}
	for _, p := range listed {
		a.listed[p.ImportPath] = p
	}
	for _, p := range bindings {
		a.bindings[p.ImportPath] = p
	}
	a.importer = importer.ForCompiler(a.fset, "gc", func(path string) (io.ReadCloser, error) {
		p, found := a.listed[path]
		if !found || p.Export == "" {
			return nil, fmt.Errorf("selected compiler export unavailable")
		}
		return os.Open(p.Export)
	})
	local := map[string]bool{}
	for _, symbol := range facts.Symbols {
		local[symbol.ID] = true
	}
	roots := map[string]bool{}
	for _, call := range facts.Calls {
		separator := strings.IndexByte(call.Target, '#')
		if call.Kind == "direct" && separator > 0 && !local[call.Target] {
			if _, external := a.bindings[call.Target[:separator]]; external {
				roots[call.Target] = true
			}
		}
	}
	omitted := a.analyzeEffectRoots(roots)
	functions := make([]*functionEffect, 0, len(a.results))
	for _, summary := range a.results {
		functions = append(functions, summary)
	}
	sort.Slice(functions, func(i, j int) bool { return functions[i].ID < functions[j].ID })
	result := map[string]interface{}{"kind": "GoDependencyEffects", "sourceCoordinates": physicalSourceCoordinates(), "version": 3, "policy": effectsPolicy, "policyDigest": policyDigest, "compilerFactsDigest": digest(raw), "limits": map[string]int{"maxFunctions": effectMaxFunctions, "maxPackages": effectMaxPackages, "maxAstNodes": effectMaxASTNodes}, "functions": functions, "omittedRoots": omitted}
	if evaluationPolicyDigest != "" {
		records := []map[string]interface{}{}
		for _, function := range functions {
			encoded, _ := json.Marshal(function)
			record := map[string]interface{}{}
			must(json.Unmarshal(encoded, &record))
			record["domain"] = "dependency"
			records = append(records, record)
		}
		raw, _ := json.Marshal(result)
		carrier := newCarrierAdapterCapability(carrierAdapterPolicy(evaluationPolicyDigest), true)
		carrier.verifyDemandContext(facts.Compiler, facts.Target, facts.SourceDigests)
		if carrier != nil && carrier.demand != nil {
			carrier.authority = "dependency-effects"
			result["carrierDemand"] = carrier.demandReceipt()
			raw, _ = json.Marshal(result)
		}
		summaryDemand := newGoEvaluationSummaryDemand("dependency-effects")
		if summaryDemand != nil {
			result["evaluationSummaryDemand"] = summaryDemand.receipt
			a.summaryDemand = summaryDemand
			raw, _ = json.Marshal(result)
		}
		if capability := a.evaluationSummaries(records, "dependency-effects", nil, len(raw), summaryDemand, carrier); capability != nil {
			result["evaluationProvenance"] = capability
		}
		if carrier != nil {
			current, _ := json.Marshal(result)
			reserve := 0
			if carrier.demand != nil {
				reserve = 32768
			}
			if selected := carrierAdapterFit(carrier, len(current)+reserve, 8*1024*1024); selected != nil {
				result["carrierFlow"] = selected
			}
		}
	}
	return result, a
}

func (a *effectAnalyzer) analyzeEffectRoots(roots map[string]bool) []string {
	return a.analyzeEffectRootOrder(effectSorted(roots))
}

func (a *effectAnalyzer) analyzeEffectRootOrder(roots []string) []string {
	omitted := []string{}
	for _, root := range roots {
		if a.analyze(root) == nil {
			omitted = append(omitted, root)
		}
	}
	// Freeze the first-pass set before optional discovery so the new transfer
	// domain cannot evict required roots or their already-established proofs.
	retained := map[string]bool{}
	for id := range a.results {
		retained[id] = true
	}
	writeVisiting, writeFinished := map[string]bool{}, map[string]bool{}
	for _, id := range effectSorted(retained) {
		a.enrichWrites(id, writeVisiting, writeFinished)
	}
	// Return aliases are optional after the existing root-first write phase.
	aliasRetained := map[string]bool{}
	for id := range a.results {
		aliasRetained[id] = true
	}
	aliasVisiting, aliasFinished, aliasBudget := map[string]bool{}, map[string]bool{}, 8192
	for _, id := range effectSorted(aliasRetained) {
		a.enrichResultAliases(id, aliasVisiting, aliasFinished, 0, &aliasBudget)
	}
	return omitted
}

// A pair relates reference values inside a copied result and an input. It
// never aliases the surrounding value-copy fields or the reference header.
func (a *effectAnalyzer) partialResultAliases(fn *ast.FuncDecl, sig *types.Signature, info *types.Info, child func(*types.Func) *functionEffect) resultAliasEvidence {
	out := resultAliasEvidence{Version: 1, Aliases: []resultAlias{}, Unknowns: []string{}}
	unknown := map[string]bool{"result-alias-transfer-incomplete": true}
	finish := func() resultAliasEvidence { out.Unknowns = effectSorted(unknown); return out }
	if fn.Body == nil {
		unknown["native-body"] = true
		return finish()
	}
	if sig.Results().Len() > 64 || sig.Variadic() || sig.TypeParams().Len() > 0 || sig.RecvTypeParams().Len() > 0 {
		unknown["result-signature-unmapped"] = true
		return finish()
	}
	type location struct {
		root     inputWriteRoot
		rootType string
		steps    []inputWriteStep
		typ      types.Type
	}
	type binding struct {
		value ast.Expr
		end   token.Pos
	}
	typeName := func(t types.Type) string {
		if t == nil {
			return ""
		}
		return types.TypeString(t, func(p *types.Package) string { return p.Path() })
	}
	formals := map[types.Object]location{}
	addFormal := func(v *types.Var, root inputWriteRoot) {
		if v != nil {
			formals[v] = location{root: root, rootType: typeName(v.Type()), steps: []inputWriteStep{}, typ: v.Type()}
		}
	}
	addFormal(sig.Recv(), inputWriteRoot{Kind: "receiver"})
	for i := 0; i < sig.Params().Len(); i++ {
		ordinal := i
		addFormal(sig.Params().At(i), inputWriteRoot{Kind: "argument", Index: &ordinal})
	}
	locals := map[types.Object]binding{}
	writes := map[types.Object]int{}
	bad := map[types.Object]bool{}
	markAddressedRoot := func(expression ast.Expr) {
		for depth := 0; expression != nil && depth < 64; depth++ {
			switch value := unwrapStateEffectExpr(expression).(type) {
			case *ast.Ident:
				bad[info.ObjectOf(value)] = true
				return
			case *ast.SelectorExpr:
				expression = value.X
			case *ast.IndexExpr:
				expression = value.X
			case *ast.StarExpr:
				expression = value.X
			default:
				return
			}
		}
	}
	nodes := 0
	unsupportedMutation := false
	ast.Inspect(fn.Body, func(n ast.Node) bool {
		if n == nil {
			return true
		}
		nodes++
		if nodes > effectMaxASTNodes {
			unknown["result-alias-ast-budget"] = true
			unsupportedMutation = true
			return false
		}
		if _, ok := n.(*ast.FuncLit); ok {
			unknown["result-capture-unmapped"] = true
			unsupportedMutation = true
			return false
		}
		bind := func(lhs ast.Expr, rhs ast.Expr, end token.Pos) {
			id, ok := lhs.(*ast.Ident)
			if !ok {
				unsupportedMutation = true
				unknown["result-local-mutation-unmapped"] = true
				return
			}
			obj := info.ObjectOf(id)
			writes[obj]++
			if rhs != nil {
				locals[obj] = binding{rhs, end}
			}
			if _, formal := formals[obj]; formal {
				bad[obj] = true
			}
		}
		switch n := n.(type) {
		case *ast.AssignStmt:
			for i, lhs := range n.Lhs {
				var rhs ast.Expr
				if n.Tok == token.DEFINE && len(n.Lhs) == len(n.Rhs) {
					rhs = n.Rhs[i]
				}
				bind(lhs, rhs, n.End())
			}
		case *ast.ValueSpec:
			for i, id := range n.Names {
				var rhs ast.Expr
				if len(n.Names) == len(n.Values) {
					rhs = n.Values[i]
				}
				bind(id, rhs, n.End())
			}
		case *ast.IncDecStmt:
			bind(n.X, nil, n.End())
		case *ast.RangeStmt:
			if n.Key != nil {
				bind(n.Key, nil, n.End())
			}
			if n.Value != nil {
				bind(n.Value, nil, n.End())
			}
		case *ast.UnaryExpr:
			if n.Op == token.AND {
				markAddressedRoot(n.X)
			}
		case *ast.SelectorExpr:
			if selection := evaluationSelection(info, n); selection != nil && selection.Kind() == types.MethodVal {
				if function, ok := selection.Obj().(*types.Func); ok {
					method, _ := function.Type().(*types.Signature)
					if method != nil && method.Recv() != nil {
						_, pointerReceiver := method.Recv().Type().Underlying().(*types.Pointer)
						actual := info.TypeOf(n.X)
						if pointerReceiver && actual != nil {
							if _, pointerValue := actual.Underlying().(*types.Pointer); !pointerValue {
								markAddressedRoot(n.X)
								unknown["result-implicit-receiver-address-unmapped"] = true
							}
						}
					}
				}
			}
		}
		return true
	})
	if unsupportedMutation {
		return finish()
	}
	remaining := 8192
	visiting := map[types.Object]bool{}
	step := func(l location, s inputWriteStep, t types.Type) (location, bool) {
		if len(l.steps) >= 8 {
			unknown["result-alias-path-budget"] = true
			return l, false
		}
		l.steps = append(append([]inputWriteStep{}, l.steps...), s)
		l.typ = t
		return l, true
	}
	var locate func(ast.Expr, int) []location
	locate = func(expr ast.Expr, depth int) []location {
		if expr == nil {
			return nil
		}
		remaining--
		if remaining < 0 || depth >= 64 {
			unknown["result-alias-resolution-budget"] = true
			return nil
		}
		switch v := unwrapStateEffectExpr(expr).(type) {
		case *ast.Ident:
			obj := info.ObjectOf(v)
			if bad[obj] {
				unknown["result-binding-escaped-or-reassigned"] = true
				return nil
			}
			if l, ok := formals[obj]; ok {
				return []location{l}
			}
			b, ok := locals[obj]
			if ok && writes[obj] == 1 && b.value != nil && v.Pos() >= b.end && !visiting[obj] {
				visiting[obj] = true
				found := locate(b.value, depth+1)
				delete(visiting, obj)
				return found
			}
		case *ast.StarExpr:
			found := []location{}
			for _, l := range locate(v.X, depth+1) {
				if p, ok := l.typ.Underlying().(*types.Pointer); ok {
					if next, yes := step(l, inputWriteStep{Kind: "deref"}, p.Elem()); yes {
						found = append(found, next)
					}
				}
			}
			return found
		case *ast.SelectorExpr:
			selection := evaluationSelection(info, v)
			if selection == nil || selection.Kind() != types.FieldVal {
				return nil
			}
			found := []location{}
			for _, l := range locate(v.X, depth+1) {
				valid := true
				for _, index := range selection.Index() {
					if p, ok := l.typ.Underlying().(*types.Pointer); ok {
						l, valid = step(l, inputWriteStep{Kind: "deref"}, p.Elem())
						if !valid {
							break
						}
					}
					structure, ok := l.typ.Underlying().(*types.Struct)
					if !ok || index >= structure.NumFields() {
						valid = false
						break
					}
					field := structure.Field(index)
					pkg := ""
					if field.Pkg() != nil {
						pkg = field.Pkg().Path()
					}
					l, valid = step(l, inputWriteStep{Kind: "field", Package: pkg, OwnerType: typeName(l.typ), Name: field.Name(), Index: []int{index}}, field.Type())
					if !valid {
						break
					}
				}
				if valid {
					found = append(found, l)
				}
			}
			return found
		case *ast.IndexExpr:
			found := []location{}
			for _, l := range locate(v.X, depth+1) {
				container := ""
				var elem types.Type
				switch t := l.typ.Underlying().(type) {
				case *types.Array:
					container, elem = "array", t.Elem()
				case *types.Slice:
					container, elem = "slice", t.Elem()
				case *types.Map:
					container, elem = "map", t.Elem()
				}
				if elem != nil {
					if next, yes := step(l, inputWriteStep{Kind: "element", Container: container}, elem); yes {
						found = append(found, next)
					}
				}
			}
			return found
		case *ast.SliceExpr:
			found := []location{}
			for _, l := range locate(v.X, depth+1) {
				if _, ok := l.typ.Underlying().(*types.Slice); ok {
					l.typ = info.TypeOf(v)
					found = append(found, l)
				} else {
					unknown["array-slice-backing-unmapped"] = true
				}
			}
			return found
		}
		return nil
	}
	serialized := map[string]resultAlias{}
	emit := func(value resultAlias) {
		if len(value.ResultSteps) > 8 || len(value.InputSteps) > 8 || len(value.RootType) > 2048 || len(value.Carrier.Type) > 2048 {
			unknown["result-alias-path-or-type-budget"] = true
			return
		}
		raw, _ := json.Marshal(value)
		key := string(raw)
		if _, ok := serialized[key]; !ok && len(serialized) >= 256 {
			unknown["result-alias-pair-budget"] = true
			return
		}
		serialized[key] = value
	}
	witness := func(n ast.Node) inputWriteWitness {
		start, end := a.fset.PositionFor(n.Pos(), false), a.fset.PositionFor(n.End(), false)
		return inputWriteWitness{StartOffset: start.Offset, EndOffset: end.Offset, StartLine: start.Line, EndLine: end.Line}
	}
	var carriers func(location, []inputWriteStep, int, inputWriteWitness, map[types.Type]bool)
	carriers = func(l location, resultSteps []inputWriteStep, result int, w inputWriteWitness, seen map[types.Type]bool) {
		remaining--
		if remaining < 0 || len(resultSteps) > 8 || len(l.steps) > 8 {
			unknown["result-alias-carrier-budget"] = true
			return
		}
		if l.typ == nil {
			return
		}
		if seen[l.typ] {
			unknown["recursive-result-type-unmapped"] = true
			return
		}
		seen[l.typ] = true
		defer delete(seen, l.typ)
		kind := ""
		switch l.typ.Underlying().(type) {
		case *types.Pointer:
			kind = "pointer"
		case *types.Map:
			kind = "map"
		case *types.Slice:
			kind = "slice"
		}
		if kind != "" {
			emit(resultAlias{ResultIndex: result, ResultSteps: append([]inputWriteStep{}, resultSteps...), Root: l.root, RootType: l.rootType, InputSteps: append([]inputWriteStep{}, l.steps...), Carrier: resultAliasCarrier{Kind: kind, Type: typeName(l.typ)}, Witness: w})
			return
		}
		switch t := l.typ.Underlying().(type) {
		case *types.Struct:
			for i := 0; i < t.NumFields(); i++ {
				f := t.Field(i)
				pkg := ""
				if f.Pkg() != nil {
					pkg = f.Pkg().Path()
				}
				s := inputWriteStep{Kind: "field", Package: pkg, OwnerType: typeName(l.typ), Name: f.Name(), Index: []int{i}}
				next, ok := step(l, s, f.Type())
				if ok {
					carriers(next, append(append([]inputWriteStep{}, resultSteps...), s), result, w, seen)
				}
			}
		case *types.Array:
			if t.Len() > 0 {
				s := inputWriteStep{Kind: "element", Container: "array"}
				next, ok := step(l, s, t.Elem())
				if ok {
					carriers(next, append(append([]inputWriteStep{}, resultSteps...), s), result, w, seen)
				}
			}
		case *types.Interface, *types.Chan, *types.Signature:
			unknown["dynamic-result-carrier-unmapped"] = true
		case *types.Basic:
			if t.Kind() == types.UnsafePointer {
				unknown["unsafe-result-carrier-unmapped"] = true
			}
		default:
			unknown["result-carrier-unmapped"] = true
		}
	}
	var returns func(ast.Expr, int, int, ast.Node)
	returns = func(expr ast.Expr, resultOrdinal, childOrdinal int, returnNode ast.Node) {
		if expr == nil {
			return
		}
		expressionType := info.TypeOf(expr)
		if tuple, ok := expressionType.(*types.Tuple); ok {
			if childOrdinal < 0 || childOrdinal >= tuple.Len() {
				unknown["result-type-adaptation-unmapped"] = true
				return
			}
			expressionType = tuple.At(childOrdinal).Type()
		}
		if resultOrdinal < 0 || resultOrdinal >= sig.Results().Len() || expressionType == nil || !types.Identical(expressionType, sig.Results().At(resultOrdinal).Type()) {
			unknown["result-type-adaptation-unmapped"] = true
			return
		}
		locations := locate(expr, 0)
		if len(locations) > 0 {
			for _, l := range locations {
				carriers(l, []inputWriteStep{}, resultOrdinal, witness(returnNode), map[types.Type]bool{})
			}
			return
		}
		call, ok := unwrapStateEffectExpr(expr).(*ast.CallExpr)
		if !ok {
			unknown["result-origin-unmapped"] = true
			return
		}
		function, ok := effectObject(call.Fun, info).(*types.Func)
		if !ok || function.Pkg() == nil || function.Pkg().Path() == "unsafe" {
			unknown["result-call-unmapped"] = true
			return
		}
		signature, ok := function.Type().(*types.Signature)
		if !ok || signature.Variadic() || call.Ellipsis.IsValid() || signature.TypeParams().Len() > 0 || signature.RecvTypeParams().Len() > 0 {
			unknown["result-call-signature-unmapped"] = true
			return
		}
		actuals := append([]ast.Expr{}, call.Args...)
		receiverCount := 0
		if signature.Recv() != nil {
			selector, ok := unwrapStateEffectExpr(call.Fun).(*ast.SelectorExpr)
			if !ok {
				unknown["result-receiver-unmapped"] = true
				return
			}
			selection := evaluationSelection(info, selector)
			if selection == nil || len(selection.Index()) != 1 {
				unknown["result-receiver-unmapped"] = true
				return
			}
			if _, dynamic := selection.Recv().Underlying().(*types.Interface); dynamic {
				unknown["result-interface-unmapped"] = true
				return
			}
			receiverCount = 1
			if selection.Kind() == types.MethodVal {
				actuals = append([]ast.Expr{selector.X}, actuals...)
			} else if selection.Kind() != types.MethodExpr {
				unknown["result-receiver-unmapped"] = true
				return
			}
		}
		if len(actuals) != signature.Params().Len()+receiverCount {
			unknown["result-call-arity-unmapped"] = true
			return
		}
		summary := child(function)
		if summary == nil {
			unknown["result-callee-aliases-unavailable"] = true
			return
		}
		for aliasIndex, alias := range summary.ResultAliases.Aliases {
			if alias.ResultIndex != childOrdinal {
				continue
			}
			ordinal := 0
			if alias.Root.Kind == "argument" {
				if alias.Root.Index == nil {
					continue
				}
				ordinal = *alias.Root.Index + receiverCount
			} else if receiverCount == 0 {
				continue
			}
			if ordinal >= len(actuals) {
				continue
			}
			for _, l := range locate(actuals[ordinal], 0) {
				if typeName(l.typ) != alias.RootType {
					unknown["result-call-input-adjustment-unmapped"] = true
					continue
				}
				if len(l.steps)+len(alias.InputSteps) > 8 {
					unknown["result-alias-path-budget"] = true
					continue
				}
				next := alias
				next.ResultIndex = resultOrdinal
				next.Root = l.root
				next.RootType = l.rootType
				next.InputSteps = append(append([]inputWriteStep{}, l.steps...), alias.InputSteps...)
				next.ResultSteps = append([]inputWriteStep{}, alias.ResultSteps...)
				next.Witness = witness(returnNode)
				next.Via = &resultAliasVia{Function: summary.ID, AliasIndex: aliasIndex}
				emit(next)
			}
		}
		unknown["composed-result-alias-transfer-partial"] = true
	}
	ast.Inspect(fn.Body, func(n ast.Node) bool {
		if n == nil {
			return true
		}
		if _, ok := n.(*ast.FuncLit); ok {
			return false
		}
		if ret, ok := n.(*ast.ReturnStmt); ok {
			if len(ret.Results) == sig.Results().Len() {
				for i, expr := range ret.Results {
					returns(expr, i, 0, ret)
				}
			} else if len(ret.Results) == 1 {
				if tuple, ok := info.TypeOf(ret.Results[0]).(*types.Tuple); ok && tuple.Len() == sig.Results().Len() {
					for i := 0; i < tuple.Len(); i++ {
						returns(ret.Results[0], i, i, ret)
					}
				} else {
					unknown["result-return-arity-unmapped"] = true
				}
			} else {
				unknown["named-or-bare-return-unmapped"] = true
			}
		}
		return true
	})
	keys := make([]string, 0, len(serialized))
	for key := range serialized {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		out.Aliases = append(out.Aliases, serialized[key])
	}
	return finish()
}

// This optional phase cannot consume the mandatory root/proof budget first.
// Finalize child ordering before retaining any via alias index.
func (a *effectAnalyzer) resultAliasWitnessBounded(alias resultAlias) bool {
	// Discovery depth is not certificate depth: a cached, finalized child can
	// already carry a long witness. Check the emitted chain without changing
	// any child ordering or alias indices. Missing and cyclic chains fail closed.
	for depth := 0; alias.Via != nil; depth++ {
		if depth >= 16 {
			return false
		}
		child := a.results[alias.Via.Function]
		if child == nil {
			child = a.foreign[alias.Via.Function]
		}
		if child == nil || alias.Via.AliasIndex < 0 || alias.Via.AliasIndex >= len(child.ResultAliases.Aliases) {
			return false
		}
		alias = child.ResultAliases.Aliases[alias.Via.AliasIndex]
	}
	return true
}

func (a *effectAnalyzer) enrichResultAliases(id string, visiting, finished map[string]bool, depth int, remaining *int) *functionEffect {
	if found := a.foreign[id]; found != nil {
		return found
	}
	if visiting[id] || depth >= 16 || *remaining <= 0 {
		return nil
	}
	result := a.analyze(id)
	if result == nil || finished[id] {
		return result
	}
	*remaining--
	visiting[id] = true
	defer func() { delete(visiting, id); finished[id] = true }()
	p := a.loaded[result.Package]
	if p == nil || p.error != "" {
		return result
	}
	declaration, ok := p.decls[id]
	if !ok {
		return result
	}
	calls := map[string]bool{}
	for _, callee := range result.Calls {
		calls[callee] = true
	}
	if p.linked[declaration.fn.Name.Name] {
		return result
	}
	direct := result.ResultAliases
	enriched := a.partialResultAliases(declaration.fn, declaration.obj.Type().(*types.Signature), p.info, func(function *types.Func) *functionEffect {
		callee := effectFunctionID(function)
		calls[callee] = true
		return a.enrichResultAliases(callee, visiting, finished, depth+1, remaining)
	})
	values := map[string]resultAlias{}
	unknown := map[string]bool{}
	for _, reason := range append(direct.Unknowns, enriched.Unknowns...) {
		unknown[reason] = true
	}
	for _, batch := range [][]resultAlias{direct.Aliases, enriched.Aliases} {
		for _, alias := range batch {
			if !a.resultAliasWitnessBounded(alias) {
				unknown["result-alias-witness-unavailable-or-depth-budget"] = true
				continue
			}
			raw, _ := json.Marshal(alias)
			key := string(raw)
			if _, found := values[key]; !found && len(values) >= 256 {
				unknown["result-alias-pair-budget"] = true
				continue
			}
			values[key] = alias
		}
	}
	keys := []string{}
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	enriched.Aliases = []resultAlias{}
	for _, key := range keys {
		enriched.Aliases = append(enriched.Aliases, values[key])
	}
	enriched.Unknowns = effectSorted(unknown)
	result.ResultAliases = enriched
	result.Calls = effectSorted(calls)
	return result
}

// Read forests are optional, source-bound observations over already loaded typed
// declarations. They neither request new analysis roots nor mutate old summaries.
func (a *effectAnalyzer) evaluationSummaries(records []map[string]interface{}, authority string, repositorySources map[string]string, baselineBytes int, summaryDemand *evaluationSummaryDemandState, carrierCaps ...*carrierAdapterCapability) *evaluationFunctionCapability {
	var carrier *carrierAdapterCapability
	if len(carrierCaps) > 0 {
		carrier = carrierCaps[0]
	}
	if carrier != nil {
		carrier.authority = authority
		carrier.registry = map[string]map[string]interface{}{}
		for _, record := range records {
			carrier.registry[record["id"].(string)] = record
		}
	}
	if carrier != nil {
		carrier.planDemandPrerequisites()
	}
	cap := &evaluationFunctionCapability{Kind: "GoFunctionEvaluationProvenance", Version: 3, Scope: "typed-function-evaluation-v1", PolicyDigest: evaluationPolicyDigest, Limits: evaluationLimits(true), Summaries: []map[string]interface{}{}}
	sort.Slice(records, func(i, j int) bool {
		return evaluationRefKey(records[i]["domain"].(string), authority, records[i]["id"].(string)) < evaluationRefKey(records[j]["domain"].(string), authority, records[j]["id"].(string))
	})
	for _, record := range records {
		id := record["id"].(string)
		pkg := record["package"].(string)
		loaded := a.loaded[pkg]
		flowRef := map[string]interface{}{"domain": record["domain"], "authority": authority, "function": id}
		wantedSummary := summaryDemand.want(record, authority)
		evaluationUnavailable := len(cap.Summaries) >= 2048 || cap.Work.Exhausted
		demandedCarrier := carrier != nil && carrier.demand != nil && carrier.demandWant(id)
		if (evaluationUnavailable && !demandedCarrier) || loaded == nil || loaded.error != "" {
			carrier.unavailable(id, flowRef, "carrier-resident-prerequisite-unavailable")
			if wantedSummary && evaluationUnavailable {
				summaryDemand.budget(record, authority)
			}
			cap.OmittedSummaryCount++
			cap.Truncated = true
			continue
		}
		decl, ok := loaded.decls[id]
		if !ok || decl.fn.Body == nil || (loaded.linked[decl.obj.Name()] && !evaluationLocalLinknameBody(loaded.linknameExposure[decl.obj.Name()], decl.fn)) {
			carrier.unavailable(id, flowRef, "carrier-resident-prerequisite-unavailable")
			cap.OmittedSummaryCount++
			cap.Truncated = true
			continue
		}
		path, ok := record["path"].(string)
		if !ok || path == "" {
			carrier.unavailable(id, flowRef, "carrier-resident-prerequisite-unavailable")
			cap.OmittedSummaryCount++
			cap.Truncated = true
			continue
		}
		signature := decl.obj.Type().(*types.Signature)
		if signature.Params().Len() > 64 || signature.Results().Len() > 64 {
			carrier.unavailable(id, flowRef, "carrier-resident-prerequisite-unavailable")
			cap.OmittedSummaryCount++
			cap.Truncated = true
			continue
		}
		context := &evaluationContext{fset: a.fset, info: loaded.info, owner: id, packagePath: pkg, path: path, fileDigest: record["fileDigest"].(string), body: decl.fn.Body, signature: signature, work: &cap.Work, parsedFiles: loaded.parsedFiles}
		context.declarations = func(pos token.Pos, width int) *evaluationDeclaration {
			first := a.fset.PositionFor(pos, false)
			last := a.fset.PositionFor(pos+token.Pos(width), false)
			if first.Filename != last.Filename {
				return nil
			}
			selectedPath := ""
			selectedDigest := ""
			p := a.listed[pkg]
			relative, err := filepath.Rel(p.Dir, first.Filename)
			if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
				return nil
			}
			relative = filepath.ToSlash(relative)
			if record["domain"] == "repository" {
				directory := strings.TrimSuffix(path, decl.file)
				candidate := directory + relative
				if digest, found := repositorySources[candidate]; found {
					selectedPath = candidate
					selectedDigest = digest
				}
			} else if binding, found := a.bindings[pkg]; found {
				for _, file := range binding.Files {
					if file.Kind == "go" && file.Path == relative {
						selectedPath = relative
						selectedDigest = file.Digest
						break
					}
				}
			}
			if selectedPath == "" || selectedDigest == "" {
				return nil
			}
			return &evaluationDeclaration{selectedPath, selectedDigest, evaluationRange{first.Offset, last.Offset, first.Line, last.Line, first.Column, last.Column}}
		}
		if carrier != nil && loaded.linked[decl.obj.Name()] {
			// Read-expression admission does not grant carrier, alias, or effect
			// authority through a compiler linkage directive.
			carrier.unavailable(id, flowRef, "carrier-resident-prerequisite-unavailable")
		} else if carrier != nil {
			carrier.stage(context, decl.fn, decl.body, map[string]interface{}{"domain": record["domain"], "authority": authority, "function": id}, nil)
		}
		if !wantedSummary || evaluationUnavailable {
			if wantedSummary {
				summaryDemand.budget(record, authority)
			}
			cap.OmittedSummaryCount++
			cap.Truncated = true
			continue
		}
		roots, nodes, coverage, unknowns := collectGoFunctionEvaluation(context)
		summaryDemand.mark(record, authority)
		parameters, results := []string{}, []string{}
		for i := 0; i < signature.Params().Len(); i++ {
			parameters = append(parameters, evaluationType(signature.Params().At(i).Type()))
		}
		for i := 0; i < signature.Results().Len(); i++ {
			results = append(results, evaluationType(signature.Results().At(i).Type()))
		}
		var receiver *string
		if signature.Recv() != nil {
			value := evaluationType(signature.Recv().Type())
			receiver = &value
		}
		summary := map[string]interface{}{"ref": map[string]interface{}{"domain": record["domain"], "authority": authority, "function": id}, "path": path, "fileDigest": record["fileDigest"], "bodyDigest": record["bodyDigest"], "startOffset": record["startOffset"], "endOffset": record["endOffset"], "receiver": signature.Recv() != nil, "receiverType": receiver, "parameterTypes": parameters, "resultTypes": results, "roots": roots, "syntaxCoverage": coverage, "nodes": nodes, "unknowns": unknowns}
		raw, _ := json.Marshal(summary)
		if cap.retainedBytes+len(raw)+1 > 1048576-4096 {
			cap.OmittedSummaryCount++
			cap.Truncated = true
			continue
		}
		cap.retainedBytes += len(raw) + 1
		cap.Summaries = append(cap.Summaries, summary)
	}
	carrier.finish()
	return evaluationFitFunctions(cap, baselineBytes)
}
