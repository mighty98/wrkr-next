package main

// This visitor describes evaluated inputs. It does not change effect, alias,
// freshness, or write classifications. Both native executables compile these
// exact bytes; the optional capability binds their digest independently.
import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/constant"
	"go/token"
	"go/types"
	"sort"
	"strings"
)

var evaluationPolicyDigest string

// A specialization keeps the original AST and source coordinates. Only compiler
// types and objects are substituted, in a private Info, never in the declaration
// cache. Selection objects have no public constructor, so their substituted
// receiver is resolved again by go/types and its original path is checked.
type evaluationSelectionView interface {
	Kind() types.SelectionKind
	Recv() types.Type
	Obj() types.Object
	Type() types.Type
	Index() []int
	Indirect() bool
}
type evaluationSpecializedSelection struct {
	kind     types.SelectionKind
	receiver types.Type
	object   types.Object
	typ      types.Type
	index    []int
	indirect bool
}

func (s *evaluationSpecializedSelection) Kind() types.SelectionKind { return s.kind }
func (s *evaluationSpecializedSelection) Recv() types.Type          { return s.receiver }
func (s *evaluationSpecializedSelection) Obj() types.Object         { return s.object }
func (s *evaluationSpecializedSelection) Type() types.Type          { return s.typ }
func (s *evaluationSpecializedSelection) Index() []int              { return append([]int(nil), s.index...) }
func (s *evaluationSpecializedSelection) Indirect() bool            { return s.indirect }

var evaluationSpecializedSelections = map[*types.Info]map[*ast.SelectorExpr]evaluationSelectionView{}

func evaluationSelection(info *types.Info, expression *ast.SelectorExpr) evaluationSelectionView {
	if selections, found := evaluationSpecializedSelections[info]; found {
		return selections[expression]
	}
	if selection := info.Selections[expression]; selection != nil {
		return selection
	}
	return nil
}

type evaluationTypeSubstitution struct {
	bindings map[*types.TypeParam]types.Type
	types    map[types.Type]types.Type
	active   map[types.Type]bool
	objects  map[types.Object]types.Object
	context  *types.Context
}

func evaluationUsesParameters(root types.Type, wanted map[*types.TypeParam]bool) bool {
	seen := map[types.Type]bool{}
	var walk func(types.Type, int) bool
	walk = func(t types.Type, depth int) bool {
		if t == nil || seen[t] {
			return false
		}
		if depth > 64 || len(seen) > 16384 {
			return true
		}
		seen[t] = true
		switch x := types.Unalias(t).(type) {
		case *types.TypeParam:
			return wanted[x]
		case *types.Pointer:
			return walk(x.Elem(), depth+1)
		case *types.Slice:
			return walk(x.Elem(), depth+1)
		case *types.Array:
			return walk(x.Elem(), depth+1)
		case *types.Map:
			return walk(x.Key(), depth+1) || walk(x.Elem(), depth+1)
		case *types.Chan:
			return walk(x.Elem(), depth+1)
		case *types.Named:
			for i := 0; i < x.TypeArgs().Len(); i++ {
				if walk(x.TypeArgs().At(i), depth+1) {
					return true
				}
			}
		case *types.Tuple:
			for i := 0; i < x.Len(); i++ {
				if walk(x.At(i).Type(), depth+1) {
					return true
				}
			}
		case *types.Signature:
			if x.Recv() != nil && walk(x.Recv().Type(), depth+1) {
				return true
			}
			return walk(x.Params(), depth+1) || walk(x.Results(), depth+1)
		case *types.Struct:
			for i := 0; i < x.NumFields(); i++ {
				if walk(x.Field(i).Type(), depth+1) {
					return true
				}
			}
		case *types.Interface:
			for i := 0; i < x.NumMethods(); i++ {
				if walk(x.Method(i).Type(), depth+1) {
					return true
				}
			}
			for i := 0; i < x.NumEmbeddeds(); i++ {
				if walk(x.EmbeddedType(i), depth+1) {
					return true
				}
			}
		case *types.Union:
			for i := 0; i < x.Len(); i++ {
				if walk(x.Term(i).Type(), depth+1) {
					return true
				}
			}
		}
		return false
	}
	return walk(root, 0)
}

func newEvaluationTypeSubstitution(bindings map[*types.TypeParam]types.Type) *evaluationTypeSubstitution {
	return &evaluationTypeSubstitution{bindings: bindings, types: map[types.Type]types.Type{}, active: map[types.Type]bool{}, objects: map[types.Object]types.Object{}, context: types.NewContext()}
}
func (s *evaluationTypeSubstitution) variable(v *types.Var, depth int) (*types.Var, error) {
	if v == nil {
		return nil, nil
	}
	o, err := s.object(v, depth)
	if err != nil {
		return nil, err
	}
	return o.(*types.Var), nil
}
func (s *evaluationTypeSubstitution) tuple(t *types.Tuple, depth int) (*types.Tuple, error) {
	values := make([]*types.Var, t.Len())
	changed := false
	for i := range values {
		var err error
		values[i], err = s.variable(t.At(i), depth+1)
		if err != nil {
			return nil, err
		}
		changed = changed || values[i] != t.At(i)
	}
	if !changed {
		return t, nil
	}
	return types.NewTuple(values...), nil
}
func (s *evaluationTypeSubstitution) object(o types.Object, depth int) (types.Object, error) {
	if o == nil {
		return nil, nil
	}
	if v, ok := s.objects[o]; ok {
		return v, nil
	}
	t, err := s.apply(o.Type(), depth+1)
	if err != nil {
		return nil, err
	}
	if t == o.Type() {
		s.objects[o] = o
		return o, nil
	}
	var v types.Object
	switch x := o.(type) {
	case *types.Var:
		if x.IsField() {
			v = types.NewField(x.Pos(), x.Pkg(), x.Name(), t, x.Embedded())
		} else {
			v = types.NewVar(x.Pos(), x.Pkg(), x.Name(), t)
		}
	case *types.Func:
		sig, ok := t.(*types.Signature)
		if !ok {
			return nil, fmt.Errorf("specialized function signature unavailable")
		}
		v = types.NewFunc(x.Pos(), x.Pkg(), x.Name(), sig)
	case *types.Const:
		v = types.NewConst(x.Pos(), x.Pkg(), x.Name(), t, x.Val())
	case *types.TypeName:
		v = types.NewTypeName(x.Pos(), x.Pkg(), x.Name(), t)
	default:
		return nil, fmt.Errorf("unsupported specialized object")
	}
	s.objects[o] = v
	return v, nil
}
func (s *evaluationTypeSubstitution) apply(t types.Type, depth int) (types.Type, error) {
	if t == nil {
		return nil, nil
	}
	if depth > 64 || len(s.types) > 16384 {
		return nil, fmt.Errorf("specialized type work bound")
	}
	if v, ok := s.types[t]; ok {
		return v, nil
	}
	if s.active[t] {
		return nil, fmt.Errorf("recursive specialized structural type")
	}
	s.active[t] = true
	defer delete(s.active, t)
	var result types.Type = t
	switch x := types.Unalias(t).(type) {
	case *types.TypeParam:
		if v, ok := s.bindings[x]; ok {
			result = v
		}
	case *types.Basic:
	case *types.Pointer:
		e, err := s.apply(x.Elem(), depth+1)
		if err != nil {
			return nil, err
		}
		if e != x.Elem() {
			result = types.NewPointer(e)
		}
	case *types.Slice:
		e, err := s.apply(x.Elem(), depth+1)
		if err != nil {
			return nil, err
		}
		if e != x.Elem() {
			result = types.NewSlice(e)
		}
	case *types.Array:
		e, err := s.apply(x.Elem(), depth+1)
		if err != nil {
			return nil, err
		}
		if e != x.Elem() {
			result = types.NewArray(e, x.Len())
		}
	case *types.Map:
		k, err := s.apply(x.Key(), depth+1)
		if err != nil {
			return nil, err
		}
		e, err := s.apply(x.Elem(), depth+1)
		if err != nil {
			return nil, err
		}
		if k != x.Key() || e != x.Elem() {
			result = types.NewMap(k, e)
		}
	case *types.Chan:
		e, err := s.apply(x.Elem(), depth+1)
		if err != nil {
			return nil, err
		}
		if e != x.Elem() {
			result = types.NewChan(x.Dir(), e)
		}
	case *types.Tuple:
		v, err := s.tuple(x, depth+1)
		if err != nil {
			return nil, err
		}
		result = v
	case *types.Named:
		// Local nominal types may capture an enclosing binder without TypeArgs.
		// They need their own scoped nominal instantiation, not a structural copy.
		if x.Obj().Pkg() != nil && x.Obj().Parent() != x.Obj().Pkg().Scope() {
			return nil, fmt.Errorf("local named specialization unavailable")
		}
		args := make([]types.Type, x.TypeArgs().Len())
		changed := false
		for i := range args {
			var err error
			args[i], err = s.apply(x.TypeArgs().At(i), depth+1)
			if err != nil {
				return nil, err
			}
			changed = changed || args[i] != x.TypeArgs().At(i)
		}
		if changed {
			v, err := types.Instantiate(s.context, x.Origin(), args, true)
			if err != nil {
				return nil, err
			}
			result = v
		}
	case *types.Signature:
		params, err := s.tuple(x.Params(), depth+1)
		if err != nil {
			return nil, err
		}
		results, err := s.tuple(x.Results(), depth+1)
		if err != nil {
			return nil, err
		}
		recv, err := s.variable(x.Recv(), depth+1)
		if err != nil {
			return nil, err
		}
		bound := func(list *types.TypeParamList) (bool, error) {
			if list.Len() == 0 {
				return false, nil
			}
			for i := 0; i < list.Len(); i++ {
				if _, ok := s.bindings[list.At(i)]; !ok {
					return false, nil
				}
			}
			return true, nil
		}
		functions, _ := bound(x.TypeParams())
		receivers, _ := bound(x.RecvTypeParams())
		if !receivers && x.RecvTypeParams().Len() > 0 {
			wanted := map[*types.TypeParam]bool{}
			for i := 0; i < x.RecvTypeParams().Len(); i++ {
				wanted[x.RecvTypeParams().At(i)] = true
			}
			receivers = (recv == nil || !evaluationUsesParameters(recv.Type(), wanted)) && !evaluationUsesParameters(params, wanted) && !evaluationUsesParameters(results, wanted)
		}
		if params != x.Params() || results != x.Results() || recv != x.Recv() || functions || receivers {
			if x.TypeParams().Len() > 0 && !functions || x.RecvTypeParams().Len() > 0 && !receivers {
				receiver := "none"
				if x.Recv() != nil {
					receiver = types.TypeString(x.Recv().Type(), func(pkg *types.Package) string { return pkg.Path() })
				}
				return nil, fmt.Errorf("partially specialized signature: receiver=%s functionBinders=%d receiverBinders=%d signature=%s", receiver, x.TypeParams().Len(), x.RecvTypeParams().Len(), types.TypeString(x, func(pkg *types.Package) string { return pkg.Path() }))
			}
			result = types.NewSignatureType(recv, nil, nil, params, results, x.Variadic())
		}
	case *types.Struct:
		fields := make([]*types.Var, x.NumFields())
		tags := make([]string, len(fields))
		changed := false
		for i := range fields {
			var err error
			fields[i], err = s.variable(x.Field(i), depth+1)
			if err != nil {
				return nil, err
			}
			tags[i] = x.Tag(i)
			changed = changed || fields[i] != x.Field(i)
		}
		if changed {
			result = types.NewStruct(fields, tags)
		}
	case *types.Interface:
		methods := make([]*types.Func, x.NumExplicitMethods())
		embedded := make([]types.Type, x.NumEmbeddeds())
		changed := false
		for i := range methods {
			o, err := s.object(x.ExplicitMethod(i), depth+1)
			if err != nil {
				return nil, err
			}
			methods[i] = o.(*types.Func)
			changed = changed || methods[i] != x.ExplicitMethod(i)
		}
		for i := range embedded {
			var err error
			embedded[i], err = s.apply(x.EmbeddedType(i), depth+1)
			if err != nil {
				return nil, err
			}
			changed = changed || embedded[i] != x.EmbeddedType(i)
		}
		if changed {
			result = types.NewInterfaceType(methods, embedded).Complete()
		}
	case *types.Union:
		terms := make([]*types.Term, x.Len())
		changed := false
		for i := range terms {
			typ, err := s.apply(x.Term(i).Type(), depth+1)
			if err != nil {
				return nil, err
			}
			terms[i] = types.NewTerm(x.Term(i).Tilde(), typ)
			changed = changed || typ != x.Term(i).Type()
		}
		if changed {
			result = types.NewUnion(terms)
		}
	default:
		return nil, fmt.Errorf("unsupported specialized type")
	}
	s.types[t] = result
	return result, nil
}

func (s *evaluationTypeSubstitution) bodyInfo(original *types.Info, body *ast.BlockStmt) (*types.Info, func(), error) {
	info := &types.Info{Types: map[ast.Expr]types.TypeAndValue{}, Defs: map[*ast.Ident]types.Object{}, Uses: map[*ast.Ident]types.Object{}, Implicits: map[ast.Node]types.Object{}, Selections: map[*ast.SelectorExpr]*types.Selection{}, Instances: map[*ast.Ident]types.Instance{}}
	selected := map[*ast.SelectorExpr]evaluationSelectionView{}
	var failure error
	ast.Inspect(body, func(node ast.Node) bool {
		if failure != nil || node == nil {
			return false
		}
		if expr, ok := node.(ast.Expr); ok {
			if value, found := original.Types[expr]; found {
				value.Type, failure = s.apply(value.Type, 0)
				if failure != nil {
					return false
				}
				info.Types[expr] = value
			}
		}
		if ident, ok := node.(*ast.Ident); ok {
			if o, found := original.Defs[ident]; found {
				info.Defs[ident], failure = s.object(o, 0)
			}
			if failure == nil {
				if o, found := original.Uses[ident]; found {
					info.Uses[ident], failure = s.object(o, 0)
				}
			}
		}
		if failure == nil {
			if o, found := original.Implicits[node]; found {
				info.Implicits[node], failure = s.object(o, 0)
			}
		}
		if selector, ok := node.(*ast.SelectorExpr); ok && failure == nil {
			if old := original.Selections[selector]; old != nil {
				recv, err := s.apply(old.Recv(), 0)
				if err != nil {
					failure = err
					return false
				}
				typ, err := s.apply(old.Type(), 0)
				if err != nil {
					failure = err
					return false
				}
				object, index, indirect := types.LookupFieldOrMethod(recv, original.Types[selector.X].Addressable(), old.Obj().Pkg(), old.Obj().Name())
				if object == nil {
					failure = fmt.Errorf("specialized selection path unavailable")
					return false
				}
				if types.Identical(recv, old.Recv()) && (len(index) != len(old.Index()) || indirect != old.Indirect()) {
					failure = fmt.Errorf("unchanged selection path differs")
					return false
				}
				for i, n := range index {
					if types.Identical(recv, old.Recv()) && n != old.Index()[i] {
						failure = fmt.Errorf("specialized selection path differs")
						return false
					}
				}
				expected, err := s.apply(old.Obj().Type(), 0)
				if err != nil || !types.Identical(object.Type(), expected) {
					failure = fmt.Errorf("specialized selection object differs")
					return false
				}
				selected[selector] = &evaluationSpecializedSelection{old.Kind(), recv, object, typ, append([]int(nil), index...), indirect}
			}
		}
		return failure == nil
	})
	if failure != nil {
		return nil, func() {}, failure
	}
	evaluationSpecializedSelections[info] = selected
	return info, func() { delete(evaluationSpecializedSelections, info) }, nil
}

// A single-argument linkname only exposes a locally defined package function.
// This permits read-expression extraction, not effect, alias, or carrier claims.
// External aliases, ambiguous directives and declarations without bodies retain
// their existing unavailable frontier. These semantics bind the evaluation policy.
func evaluationLocalLinknameBody(exposure bool, declaration *ast.FuncDecl) bool {
	return exposure && declaration != nil && declaration.Body != nil && declaration.Recv == nil
}

const evaluationMaxVisits = 65536
const evaluationMaxNodes = 256
const evaluationMaxDepth = 64

type evaluationRange struct {
	StartOffset int `json:"startOffset"`
	EndOffset   int `json:"endOffset"`
	StartLine   int `json:"startLine"`
	EndLine     int `json:"endLine"`
	StartColumn int `json:"startColumn"`
	EndColumn   int `json:"endColumn"`
}
type evaluationWork struct {
	VisitedNodes int  `json:"visitedNodes"`
	Exhausted    bool `json:"exhausted"`
}
type evaluationOperand struct {
	Node       int    `json:"node"`
	Evaluation string `json:"evaluation"`
}
type evaluationRoot struct {
	Node       int    `json:"node"`
	Evaluation string `json:"evaluation"`
	Guard      any    `json:"guard"`
}
type evaluationCall struct {
	Owner       string  `json:"owner"`
	Path        string  `json:"path"`
	Target      *string `json:"target"`
	StartOffset int     `json:"startOffset"`
	EndOffset   int     `json:"endOffset"`
	InstanceID  string  `json:"instanceId,omitempty"`
}
type evaluationReceiverAdjustment struct {
	Kind             string           `json:"kind"`
	Version          int              `json:"version"`
	ActualIndex      int              `json:"actualIndex"`
	ActualTypeKey    string           `json:"actualTypeKey"`
	ProjectedTypeKey string           `json:"projectedTypeKey"`
	ReceiverTypeKey  string           `json:"receiverTypeKey"`
	Passing          string           `json:"passing"`
	Steps            []map[string]any `json:"steps"`
	MayPanic         bool             `json:"mayPanic"`
}
type evaluationNativeInstanceContext struct {
	CallerNonGeneric bool    `json:"callerNonGeneric"`
	CalleeNonGeneric bool    `json:"calleeNonGeneric"`
	CalleeInstanceID *string `json:"calleeInstanceId"`
}
type evaluationExpression struct {
	NativeInstanceContext *evaluationNativeInstanceContext `json:"nativeInstanceContext,omitempty"`
	Call                  evaluationCall                   `json:"call"`
	ActualIndex           int                              `json:"actualIndex"`
	SourceDigest          string                           `json:"sourceDigest"`
	Type                  string                           `json:"type"`
	TypeKey               string                           `json:"typeKey,omitempty"`
	Root                  int                              `json:"rootNode"`
	SyntaxCoverage        string                           `json:"syntaxCoverage"`
	Nodes                 []map[string]interface{}         `json:"nodes"`
	Unknowns              []string                         `json:"unknowns"`
}
type evaluationCapability struct {
	retainedBytes          int
	Kind                   string                 `json:"kind"`
	Version                int                    `json:"version"`
	Scope                  string                 `json:"scope"`
	Complete               bool                   `json:"complete"`
	PolicyDigest           string                 `json:"policyDigest"`
	Limits                 map[string]int         `json:"limits"`
	Expressions            []evaluationExpression `json:"expressions"`
	OmittedExpressionCount int                    `json:"omittedExpressionCount"`
	Truncated              bool                   `json:"truncated"`
	Work                   evaluationWork         `json:"work"`
}
type evaluationFunctionCapability struct {
	retainedBytes       int
	Kind                string                   `json:"kind"`
	Version             int                      `json:"version"`
	Scope               string                   `json:"scope"`
	Complete            bool                     `json:"complete"`
	PolicyDigest        string                   `json:"policyDigest"`
	Limits              map[string]int           `json:"limits"`
	Summaries           []map[string]interface{} `json:"summaries"`
	OmittedSummaryCount int                      `json:"omittedSummaryCount"`
	Truncated           bool                     `json:"truncated"`
	Work                evaluationWork           `json:"work"`
}
type evaluationDeclaration struct {
	Path       string          `json:"path"`
	FileDigest string          `json:"fileDigest"`
	Source     evaluationRange `json:"source"`
}
type evaluationLocal struct {
	identifier        *ast.Ident
	rhs               ast.Expr
	resultIndex       *int
	count             int
	invalid           bool
	referentMutated   bool
	capturedReference bool
}
type evaluationContext struct {
	sliceAppends, sliceReads, sliceBindings, sliceRanges []map[string]any

	callableReturns    []map[string]any
	namedCallableProof func(*types.Named) (map[string]any, error)

	literalID       string
	capturedObjects map[types.Object]map[string]any
	literalCallable func(*ast.FuncLit, map[string]any, map[types.Object]map[string]any) (string, error)

	controlFlow                          map[string]any
	storageAssignments                   []map[string]any
	fset                                 *token.FileSet
	info                                 *types.Info
	owner, packagePath, path, fileDigest string
	body                                 *ast.BlockStmt
	signature                            *types.Signature
	work                                 *evaluationWork
	declarations                         func(token.Pos, int) *evaluationDeclaration
	parsedFiles                          map[*token.File]bool
	locals                               map[types.Object]*evaluationLocal
	formals                              map[types.Object]map[string]interface{}
	prepared                             bool
	prepareUnknown                       string
	invalidFormals                       map[types.Object]bool
	typeKey                              func(types.Type) (string, error)
	instanceID                           string
	callInstances                        map[*ast.CallExpr]string
	receiverAdjustment                   func(ast.Expr, evaluationSelectionView, *types.Signature) (*evaluationReceiverAdjustment, error)
}
type evaluationBuilder struct {
	context         *evaluationContext
	nodes           []map[string]interface{}
	unknowns        map[string]bool
	partial         bool
	localVisiting   map[types.Object]bool
	depths          []int
	definitionNodes int
	tupleCalls      map[*ast.CallExpr]int
	tupleResults    map[*ast.CallExpr]map[int]int
}
type evaluationLimit struct{ reason string }

func evaluationDigest(raw []byte) string {
	h := sha256.Sum256(raw)
	return "sha256:" + hex.EncodeToString(h[:])
}
func evaluationType(t types.Type) string {
	if t == nil {
		return "unknown"
	}
	s := types.TypeString(t, func(p *types.Package) string { return p.Path() })
	if len(s) > 2048 {
		return "unknown"
	}
	return s
}
func evaluationLimits(functions bool) map[string]int {
	out := map[string]int{"maxNodesPerExpression": 256, "maxVisitedNodes": 65536, "maxDepth": 64, "maxLocalDefinitions": 64, "maxPathSteps": 8, "maxBytes": 2097152}
	if functions {
		delete(out, "maxNodesPerExpression")
		out["maxNodesPerSummary"] = 256
		out["maxSummaries"] = 2048
		out["maxBytes"] = 1048576
	} else {
		out["maxExpressions"] = 8192
	}
	return out
}
func evaluationSorted(values map[string]bool) []string {
	out := []string{}
	for v := range values {
		out = append(out, v)
	}
	sort.Strings(out)
	return out
}
func (c *evaluationContext) span(n ast.Node) evaluationRange {
	a, b := c.fset.PositionFor(n.Pos(), false), c.fset.PositionFor(n.End(), false)
	return evaluationRange{a.Offset, b.Offset, a.Line, b.Line, a.Column, b.Column}
}
func (c *evaluationContext) charge() {
	if c.work.VisitedNodes >= evaluationMaxVisits {
		c.work.Exhausted = true
		panic(evaluationLimit{"evaluation-work-budget"})
	}
	c.work.VisitedNodes++
}
func evaluationObjectID(c *evaluationContext, obj types.Object) string {
	if obj == nil {
		return ""
	}
	if obj.Pkg() != nil && obj.Parent() == obj.Pkg().Scope() {
		return obj.Pkg().Path() + "#var:" + obj.Name()
	}
	p := c.fset.PositionFor(obj.Pos(), false)
	return fmt.Sprintf("%s#object:%s:%d", c.packagePath, c.path, p.Offset)
}
func (c *evaluationContext) object(obj types.Object) map[string]interface{} {
	if obj == nil {
		return map[string]interface{}{"kind": "unknown"}
	}
	if f := c.formals[obj]; f != nil {
		return f
	}
	id := evaluationObjectID(c, obj)
	if obj.Pkg() != nil && obj.Parent() == obj.Pkg().Scope() {
		return map[string]interface{}{"kind": "package", "id": id}
	}
	return map[string]interface{}{"kind": "local", "id": id, "owner": c.owner}
}
func (c *evaluationContext) ownsObject(obj types.Object) bool {
	if obj == nil {
		return false
	}
	if obj.Pkg() != nil && obj.Parent() == obj.Pkg().Scope() {
		return true
	}
	if c.formals[obj] != nil {
		return true
	}
	return c.body != nil && obj.Pos() >= c.body.Pos() && obj.Pos() < c.body.End() && c.fset.File(obj.Pos()) == c.fset.File(c.body.Pos())
}
func (c *evaluationContext) declaration(obj types.Object) *evaluationDeclaration {
	// Export data can use a synthetic token.File bearing a real source filename.
	// Only this package's actual parsed file identity supplies physical offsets.
	if obj == nil || obj.Pkg() == nil || obj.Pkg().Path() != c.packagePath || !obj.Pos().IsValid() || c.declarations == nil || !c.parsedFiles[c.fset.File(obj.Pos())] {
		return nil
	}
	return c.declarations(obj.Pos(), len(obj.Name()))
}
func evaluationStorage(t types.Type, depth int) string {
	if t == nil || depth > 8 {
		return "unknown"
	}
	switch x := t.Underlying().(type) {
	case *types.Basic:
		if x.Kind() == types.Invalid || x.Kind() == types.UnsafePointer {
			return "unknown"
		}
		return "value-only"
	case *types.Pointer, *types.Slice, *types.Map, *types.Chan, *types.Signature:
		return "reference-bearing"
	case *types.Interface:
		return "unknown"
	case *types.Array:
		return evaluationStorage(x.Elem(), depth+1)
	case *types.Struct:
		r := "value-only"
		for i := 0; i < x.NumFields(); i++ {
			s := evaluationStorage(x.Field(i).Type(), depth+1)
			if s == "unknown" {
				return s
			}
			if s == "reference-bearing" {
				r = s
			}
		}
		return r
	}
	return "unknown"
}
func (c *evaluationContext) prepare() {
	if c.prepared {
		return
	}
	c.prepared = true
	c.locals = map[types.Object]*evaluationLocal{}
	c.formals = map[types.Object]map[string]interface{}{}
	c.invalidFormals = map[types.Object]bool{}
	if c.signature != nil {
		add := func(v *types.Var, kind string, index int) {
			if v == nil {
				return
			}
			m := map[string]interface{}{"kind": "formal", "id": evaluationObjectID(c, v), "owner": c.owner, "formalKind": kind}
			if kind == "argument" {
				m["index"] = index
			}
			c.formals[v] = m
		}
		add(c.signature.Recv(), "receiver", 0)
		for i := 0; i < c.signature.Params().Len(); i++ {
			add(c.signature.Params().At(i), "argument", i)
		}
	}
	if c.body == nil {
		return
	}
	defer func() {
		if p := recover(); p != nil {
			if e, ok := p.(evaluationLimit); ok {
				c.prepareUnknown = e.reason
				for _, l := range c.locals {
					l.invalid = true
				}
			} else {
				panic(p)
			}
		}
	}()
	conditional := 0
	stack := []bool{}
	mark := func(id *ast.Ident, rhs ast.Expr, resultIndex *int, bad bool) {
		obj := c.info.Defs[id]
		if obj == nil {
			obj = c.info.Uses[id]
		}
		if obj == nil {
			return
		}
		if c.formals[obj] != nil {
			c.invalidFormals[obj] = true
			return
		}
		if obj.Pkg() != nil && obj.Parent() == obj.Pkg().Scope() {
			return
		}
		l := c.locals[obj]
		if l == nil {
			if len(c.locals) >= 64 {
				c.prepareUnknown = "evaluation-local-definition-budget"
				return
			}
			l = &evaluationLocal{}
			c.locals[obj] = l
		}
		l.count++
		if l.identifier == nil {
			l.identifier = id
			l.rhs = rhs
			l.resultIndex = resultIndex
		}
		// A lexical declaration inside a branch or loop still dominates uses of
		// that exact typed local. Conditional writes to an outer local do not.
		// Repeated writes, captures, escapes and unresolved RHS inputs retain
		// their independent refusal paths below and during expression traversal.
		l.invalid = l.invalid || bad || (conditional > 0 && c.info.Defs[id] != obj) || rhs == nil
	}
	invalidate := func(obj types.Object) {
		variable, ok := obj.(*types.Var)
		if c.formals[obj] != nil {
			c.invalidFormals[obj] = true
			return
		}
		if !ok || variable.IsField() || (obj.Pkg() != nil && obj.Parent() == obj.Pkg().Scope()) {
			return
		}
		local := c.locals[obj]
		if local == nil {
			if len(c.locals) >= 64 {
				c.prepareUnknown = "evaluation-local-definition-budget"
				return
			}
			local = &evaluationLocal{}
			c.locals[obj] = local
		}
		local.invalid = true
	}
	var invalidateExpression func(ast.Expr)
	invalidateExpression = func(e ast.Expr) {
		if e == nil {
			return
		}
		c.charge()
		switch x := evaluationUnparen(e).(type) {
		case *ast.Ident:
			invalidate(c.info.Uses[x])
		case *ast.SelectorExpr:
			invalidateExpression(x.X)
		case *ast.IndexExpr:
			invalidateExpression(x.X)
		case *ast.StarExpr:
			invalidateExpression(x.X)
		}
	}
	// A write through a reference changes reachable storage, not the local
	// reference binding. Keep its initializer provenance while recording that
	// storage state is unresolved. Address escapes and captures stay separate.
	var markReferentRoot func(ast.Expr) bool
	markReferentRoot = func(e ast.Expr) bool {
		c.charge()
		switch x := evaluationUnparen(e).(type) {
		case *ast.Ident:
			obj := c.info.Uses[x]
			v, ok := obj.(*types.Var)
			if !ok || v.IsField() || c.formals[obj] != nil || (obj.Pkg() != nil && obj.Parent() == obj.Pkg().Scope()) {
				return false
			}
			local := c.locals[obj]
			if local == nil {
				if len(c.locals) >= 64 {
					c.prepareUnknown = "evaluation-local-definition-budget"
					return false
				}
				local = &evaluationLocal{}
				c.locals[obj] = local
			}
			local.referentMutated = true
			return true
		case *ast.SelectorExpr:
			return markReferentRoot(x.X)
		case *ast.IndexExpr:
			return markReferentRoot(x.X)
		case *ast.StarExpr:
			return markReferentRoot(x.X)
		}
		return false
	}
	var referentWrite func(ast.Expr) bool
	referentWrite = func(e ast.Expr) bool {
		c.charge()
		switch x := evaluationUnparen(e).(type) {
		case *ast.SelectorExpr:
			if t := c.info.TypeOf(x.X); t != nil {
				if _, ok := t.Underlying().(*types.Pointer); ok {
					return markReferentRoot(x.X)
				}
			}
			return referentWrite(x.X)
		case *ast.IndexExpr:
			if t := c.info.TypeOf(x.X); t != nil {
				switch t.Underlying().(type) {
				case *types.Slice, *types.Map, *types.Pointer:
					return markReferentRoot(x.X)
				}
			}
			return referentWrite(x.X)
		case *ast.StarExpr:
			return markReferentRoot(x.X)
		}
		return false
	}
	ast.Inspect(c.body, func(n ast.Node) bool {
		if n == nil {
			if len(stack) > 0 {
				if stack[len(stack)-1] {
					conditional--
				}
				stack = stack[:len(stack)-1]
			}
			return false
		}
		c.charge()
		if lit, ok := n.(*ast.FuncLit); ok {
			// A captured reference binding remains the same value only when the
			// complete nested literal census has no binding writes or escapes.
			// This never establishes a version of the referenced storage.
			seen, unsafe := map[types.Object]bool{}, map[types.Object]bool{}
			used := []types.Object{}
			var unsafeRoot func(ast.Expr)
			unsafeRoot = func(e ast.Expr) {
				c.charge()
				switch x := evaluationUnparen(e).(type) {
				case *ast.Ident:
					unsafe[c.info.ObjectOf(x)] = true
				case *ast.SelectorExpr:
					unsafeRoot(x.X)
				case *ast.IndexExpr:
					unsafeRoot(x.X)
				case *ast.StarExpr:
					unsafeRoot(x.X)
				}
			}
			var unsafeBindingWrite func(ast.Expr)
			unsafeBindingWrite = func(e ast.Expr) {
				c.charge()
				switch x := evaluationUnparen(e).(type) {
				case *ast.SelectorExpr:
					if t := c.info.TypeOf(x.X); t != nil {
						if _, ok := t.Underlying().(*types.Pointer); ok {
							return
						}
					}
					unsafeBindingWrite(x.X)
				case *ast.IndexExpr:
					if t := c.info.TypeOf(x.X); t != nil {
						switch t.Underlying().(type) {
						case *types.Pointer, *types.Slice, *types.Map:
							return
						}
					}
					unsafeBindingWrite(x.X)
				case *ast.StarExpr:
					// The pointer binding is read; only its referent is written.
					return
				default:
					unsafeRoot(e)
				}
			}

			ast.Inspect(lit.Body, func(inner ast.Node) bool {
				if inner == nil {
					return false
				}
				c.charge()
				switch x := inner.(type) {
				case *ast.Ident:
					obj := c.info.Uses[x]
					if obj != nil && !seen[obj] {
						seen[obj] = true
						used = append(used, obj)
					}
				case *ast.AssignStmt:
					for _, lhs := range x.Lhs {
						unsafeBindingWrite(lhs)
					}
				case *ast.RangeStmt:
					if x.Key != nil {
						unsafeRoot(x.Key)
					}
					if x.Value != nil {
						unsafeRoot(x.Value)
					}
				case *ast.IncDecStmt:
					unsafeRoot(x.X)
				case *ast.UnaryExpr:
					if x.Op == token.AND {
						unsafeRoot(x.X)
					}
				case *ast.CallExpr:
					if selector, ok := evaluationUnparen(x.Fun).(*ast.SelectorExpr); ok {
						if selection := evaluationSelection(c.info, selector); selection != nil && selection.Kind() == types.MethodVal {
							if fn, ok := selection.Obj().(*types.Func); ok {
								if pointer, ok := fn.Type().(*types.Signature).Recv().Type().(*types.Pointer); ok && types.Identical(pointer.Elem(), c.info.TypeOf(selector.X)) {
									unsafeRoot(selector.X)
								}
							}
						}
					}
				}
				return true
			})
			for _, obj := range used {
				variable, ok := obj.(*types.Var)
				eligible := ok && !variable.IsField() && c.formals[obj] == nil && c.ownsObject(obj) && !unsafe[obj]
				if eligible {
					switch variable.Type().Underlying().(type) {
					case *types.Pointer, *types.Slice, *types.Map:
					default:
						eligible = false
					}
				}
				if !eligible {
					invalidate(obj)
					continue
				}
				local := c.locals[obj]
				if local == nil {
					if len(c.locals) >= 64 {
						c.prepareUnknown = "evaluation-local-definition-budget"
						invalidate(obj)
						continue
					}
					local = &evaluationLocal{}
					c.locals[obj] = local
				}
				local.capturedReference = true
			}
			return false
		}
		branch := false
		switch n.(type) {
		case *ast.IfStmt, *ast.ForStmt, *ast.RangeStmt, *ast.SwitchStmt, *ast.TypeSwitchStmt, *ast.SelectStmt:
			branch = true
		}
		stack = append(stack, branch)
		if branch {
			conditional++
		}
		switch x := n.(type) {
		case *ast.AssignStmt:
			for i, lhs := range x.Lhs {
				if id, ok := lhs.(*ast.Ident); ok {
					rhs, resultIndex := evaluationAssignmentRHS(x.Rhs, len(x.Lhs), i, c.info, c.typeKey != nil, c.owner)
					mark(id, rhs, resultIndex, x.Tok != token.DEFINE && x.Tok != token.ASSIGN)
				} else {
					if !referentWrite(lhs) {
						invalidateExpression(lhs)
					}
				}
			}
		case *ast.ValueSpec:
			for i, id := range x.Names {
				rhs, resultIndex := evaluationAssignmentRHS(x.Values, len(x.Names), i, c.info, c.typeKey != nil, c.owner)
				if resultIndex != nil && x.Type != nil {
					rhs, resultIndex = nil, nil
				}
				mark(id, rhs, resultIndex, false)
			}
		case *ast.IncDecStmt:
			if id, ok := x.X.(*ast.Ident); ok {
				mark(id, nil, nil, true)
			}
		case *ast.UnaryExpr:
			if x.Op == token.AND {
				invalidateExpression(x.X)
			}
		case *ast.CallExpr:
			if selector, ok := evaluationUnparen(x.Fun).(*ast.SelectorExpr); ok {
				if selection := evaluationSelection(c.info, selector); selection != nil && selection.Kind() == types.MethodVal {
					if fn, ok := selection.Obj().(*types.Func); ok {
						signature := fn.Type().(*types.Signature)
						if pointer, ok := signature.Recv().Type().(*types.Pointer); ok && types.Identical(pointer.Elem(), c.info.TypeOf(selector.X)) {
							invalidateExpression(selector.X)
						}
					}
				}
			}

		}
		return true
	})
}

// Typed calls and explicitly supported comma-ok assertions supply result ordinals.
// Map/receive expressions and mismatched arities remain unresolved.
func evaluationAssertionSourceSupported(e ast.Expr, info *types.Info, owner string, depth int) bool {
	if depth > 16 {
		return false
	}
	switch x := evaluationUnparen(e).(type) {
	case *ast.StarExpr:
		return evaluationAssertionSourceSupported(x.X, info, owner, depth+1)
	case *ast.Ident:
		object, ok := info.ObjectOf(x).(*types.TypeName)
		if !ok || object.IsAlias() {
			return false
		}
		switch t := object.Type().(type) {
		case *types.Basic:
			return t.Name() == x.Name
		case *types.Named:
			return t.TypeArgs().Len() == 0 && object.Pkg() != nil && object.Pkg().Path() == strings.Split(owner, "#")[0] && object.Name() == x.Name
		}
	}
	return false
}
func evaluationAssignmentRHS(values []ast.Expr, count, index int, info *types.Info, typedAssertion bool, owner string) (ast.Expr, *int) {
	if len(values) == count {
		return values[index], nil
	}
	if len(values) != 1 || count < 2 || count > 64 {
		return nil, nil
	}
	expression := evaluationUnparen(values[0])
	switch x := expression.(type) {
	case *ast.CallExpr:
	case *ast.TypeAssertExpr:
		if !typedAssertion || x.Type == nil || count != 2 || !evaluationAssertionSourceSupported(x.Type, info, owner, 0) {
			return nil, nil
		}
	default:
		return nil, nil
	}
	tuple, ok := info.TypeOf(expression).(*types.Tuple)
	if !ok || tuple.Len() != count {
		return nil, nil
	}
	ordinal := index
	return values[0], &ordinal
}
func (b *evaluationBuilder) tupleResult(expression ast.Expr, ordinal, depth int) int {
	if assertion, ok := evaluationUnparen(expression).(*ast.TypeAssertExpr); ok && assertion.Type != nil && b.context.typeKey != nil {
		tuple, ok := b.context.info.TypeOf(assertion).(*types.Tuple)
		if !ok || tuple.Len() != 2 || ordinal < 0 || ordinal > 1 {
			return b.unknown(expression, "evaluation-comma-ok-result-unresolved")
		}
		operation := b.visit(assertion, depth+1, false)
		if b.nodes[operation]["kind"] != "operation" || b.nodes[operation]["operation"] != "type-assert" {
			return b.unknown(expression, "evaluation-comma-ok-result-unresolved")
		}
		key, err := b.context.typeKey(tuple.At(ordinal).Type())
		if err != nil {
			return b.unknown(expression, "evaluation-comma-ok-result-type-unresolved")
		}
		return b.emit("comma-ok-result", assertion, []evaluationOperand{{operation, "always"}}, map[string]any{"tuple": operation, "resultIndex": ordinal, "type": evaluationType(tuple.At(ordinal).Type()), "typeKey": key}, "evaluation-dynamic-type-assertion-unresolved")
	}

	call, ok := evaluationUnparen(expression).(*ast.CallExpr)
	if !ok {
		return b.unknown(expression, "evaluation-tuple-result-unresolved")
	}
	tuple, ok := b.context.info.TypeOf(call).(*types.Tuple)
	if !ok || tuple.Len() < 2 || tuple.Len() > 64 || ordinal < 0 || ordinal >= tuple.Len() {
		return b.unknown(expression, "evaluation-tuple-result-unresolved")
	}
	if previous, ok := b.tupleResults[call][ordinal]; ok {
		return previous
	}
	invocation := b.call(call, depth+1, false)
	if b.nodes[invocation]["kind"] != "call-result" || b.nodes[invocation]["resultTypes"] == nil {
		return b.emit("unknown", call, []evaluationOperand{{invocation, "always"}}, nil, "evaluation-tuple-result-unresolved")
	}
	selectedType := evaluationType(tuple.At(ordinal).Type())
	if selectedType == "unknown" {
		return b.emit("unknown", call, []evaluationOperand{{invocation, "always"}}, nil, "evaluation-tuple-result-type-unresolved")
	}
	extra := map[string]interface{}{"tuple": invocation, "resultIndex": ordinal, "type": selectedType}
	if b.context.typeKey != nil {
		key, err := b.context.typeKey(tuple.At(ordinal).Type())
		if err != nil {
			panic(evaluationLimit{"evaluation-specialized-type-identity-unavailable"})
		}
		extra["typeKey"] = key
	}
	result := b.emit("tuple-result", call, []evaluationOperand{{invocation, "always"}}, extra)
	if b.tupleResults[call] == nil {
		b.tupleResults[call] = map[int]int{}
	}
	b.tupleResults[call][ordinal] = result
	return result
}
func (b *evaluationBuilder) emit(kind string, n ast.Node, operands []evaluationOperand, extra map[string]interface{}, unknowns ...string) int {
	if kind != "unknown" || len(b.nodes) > 0 {
		b.context.charge()
	}
	if len(b.nodes) >= evaluationMaxNodes {
		panic(evaluationLimit{"evaluation-node-budget"})
	}
	if operands == nil {
		operands = []evaluationOperand{}
	}
	u := map[string]bool{}
	for _, v := range unknowns {
		if v != "" {
			u[v] = true
			b.unknowns[v] = true
		}
	}
	depth := 1
	for _, edge := range operands {
		if edge.Node < 0 || edge.Node >= len(b.nodes) {
			panic("invalid evaluation operand")
		}
		if candidate := b.depths[edge.Node] + 1; candidate > depth {
			depth = candidate
		}
	}
	if depth > 64 {
		panic(evaluationLimit{"evaluation-depth-budget"})
	}
	if kind == "definition" {
		b.definitionNodes++
		if b.definitionNodes > 64 {
			panic(evaluationLimit{"evaluation-local-definition-budget"})
		}
	}
	b.depths = append(b.depths, depth)
	m := map[string]interface{}{"id": len(b.nodes), "kind": kind, "type": "unknown", "source": b.context.span(n), "operands": operands, "unknowns": evaluationSorted(u)}
	if e, ok := n.(ast.Expr); ok {
		m["type"] = evaluationType(b.context.info.TypeOf(e))
		if b.context.typeKey == nil && b.context.info.TypeOf(e) != nil {
			// A display type without its structural identity is not source-bound
			// authority. Preserve the node as an explicit unknown instead.
			m["type"] = "unknown"
			b.partial = true
			b.unknowns["evaluation-structural-type-unavailable"] = true
			u["evaluation-structural-type-unavailable"] = true
			m["unknowns"] = evaluationSorted(u)
		}
		if b.context.typeKey != nil && b.context.info.TypeOf(e) != nil {
			key, err := b.context.typeKey(b.context.info.TypeOf(e))
			if err != nil {
				if kind != "unknown" {
					panic(evaluationLimit{"evaluation-specialized-type-identity-unavailable"})
				}
				m["type"] = "unknown"
				b.partial = true
				b.unknowns["evaluation-specialized-type-identity-unavailable"] = true
				u["evaluation-specialized-type-identity-unavailable"] = true
				m["unknowns"] = evaluationSorted(u)
			} else {
				m["typeKey"] = key
			}
		}
	}
	for k, v := range extra {
		m[k] = v
	}
	b.nodes = append(b.nodes, m)
	return len(b.nodes) - 1
}

// Closure creation binds storage identities; it does not execute the body or
// snapshot mutable values. Invocation/loop-carried storage remain separate.
func (c *evaluationContext) sliceValues() map[string]any {
	if len(c.sliceRanges) > 0 {
		return map[string]any{"version": 2, "appends": c.sliceAppends, "reads": c.sliceReads, "bindings": c.sliceBindings, "ranges": c.sliceRanges}
	}
	return map[string]any{"version": 1, "appends": c.sliceAppends, "reads": c.sliceReads, "bindings": c.sliceBindings}
}
func (c *evaluationContext) resetSliceValues() {
	c.sliceAppends = []map[string]any{}
	c.sliceReads = []map[string]any{}
	c.sliceBindings = []map[string]any{}
	c.sliceRanges = []map[string]any{}
}
func (c *evaluationContext) sliceKeys(t types.Type) (string, string, bool) {
	if c.typeKey == nil || t == nil {
		return "", "", false
	}
	slice, ok := types.Unalias(t).(*types.Slice)
	if !ok {
		return "", "", false
	}
	key, err := c.typeKey(t)
	if err != nil {
		return "", "", false
	}
	element, err := c.typeKey(slice.Elem())
	return key, element, err == nil
}

// A range value is a possible copied element, never an ordered iteration state.
func (b *evaluationBuilder) sliceRange(s *ast.RangeStmt, depth int) (int, bool) {
	c := b.context
	if len(c.sliceRanges) >= 256 || s.Tok != token.DEFINE || s.Body == nil {
		return 0, false
	}
	key, element, ok := c.sliceKeys(c.info.TypeOf(s.X))
	if !ok {
		return 0, false
	}
	id, ok := s.Value.(*ast.Ident)
	if !ok || id.Name == "_" {
		return 0, false
	}
	index, ok := s.Key.(*ast.Ident)
	if !ok || index.Name != "_" {
		return 0, false
	}
	obj, ok := c.info.Defs[id].(*types.Var)
	if !ok {
		return 0, false
	}
	typeKey, err := c.typeKey(obj.Type())
	if err != nil || typeKey != element {
		return 0, false
	}
	safe := true
	ast.Inspect(s.Body, func(n ast.Node) bool {
		if n == nil {
			return false
		}
		c.charge()
		switch x := n.(type) {
		case *ast.FuncLit, *ast.RangeStmt, *ast.ForStmt, *ast.DeclStmt:
			safe = false
			return false
		case *ast.AssignStmt:
			for _, lhs := range x.Lhs {
				if i, yes := lhs.(*ast.Ident); yes && i.Name == id.Name {
					safe = false
				}
			}
		case *ast.IncDecStmt:
			if i, yes := x.X.(*ast.Ident); yes && i.Name == id.Name {
				safe = false
			}
		case *ast.UnaryExpr:
			if x.Op == token.AND {
				ast.Inspect(x.X, func(z ast.Node) bool {
					if i, yes := z.(*ast.Ident); yes && c.info.ObjectOf(i) == obj {
						safe = false
					}
					return true
				})
			}
		}
		return true
	})
	if !safe {
		return 0, false
	}
	declaration := c.declaration(obj)
	if declaration == nil {
		return 0, false
	}
	value := b.visit(s.X, depth+1, false)
	c.sliceRanges = append(c.sliceRanges, map[string]any{"source": c.span(s), "body": c.span(s.Body), "value": c.span(id), "objectId": c.object(obj)["id"], "declaration": declaration, "collectionNode": value, "sliceTypeKey": key, "elementTypeKey": element, "execution": "zero-or-more-unordered"})
	return value, true
}
func (b *evaluationBuilder) sliceBinding(s *ast.AssignStmt, value int) {
	c := b.context
	if len(s.Lhs) != 1 || len(s.Rhs) != 1 || (s.Tok != token.ASSIGN && s.Tok != token.DEFINE) || len(c.sliceBindings) >= 256 {
		return
	}
	id, ok := s.Lhs[0].(*ast.Ident)
	if !ok {
		return
	}
	obj := c.info.ObjectOf(id)
	variable, ok := obj.(*types.Var)
	if !ok || variable.IsField() || !c.ownsObject(variable) || c.formals[variable] != nil || variable.Pkg() != nil && variable.Parent() == variable.Pkg().Scope() {
		return
	}
	key, _, ok := c.sliceKeys(variable.Type())
	if !ok || b.nodes[value]["typeKey"] != key {
		return
	}
	decl := c.declaration(variable)
	if decl == nil {
		return
	}
	c.sliceBindings = append(c.sliceBindings, map[string]any{"objectId": c.object(variable)["id"], "declaration": decl, "source": c.span(s), "lhs": c.span(id), "rhs": c.span(s.Rhs[0]), "valueNode": value, "sliceTypeKey": key, "execution": "conditional-unordered"})
}
func (b *evaluationBuilder) storedClosure(literal *ast.FuncLit, depth int) int {
	c := b.context
	captures := map[types.Object]map[string]any{}
	unknowns := map[string]bool{}
	uses := 0
	selectorMembers := map[*ast.Ident]bool{}
	ast.Inspect(literal, func(node ast.Node) bool {
		if selected, ok := node.(*ast.SelectorExpr); ok {
			selectorMembers[selected.Sel] = true
		}
		return true
	})
	ast.Inspect(literal, func(node ast.Node) bool {
		if node == nil {
			return false
		}
		c.charge()
		if inner, ok := node.(*ast.FuncLit); ok && inner != literal {
			unknowns["closure-capture-lexical-scope-unresolved"] = true
		}
		id, ok := node.(*ast.Ident)
		if !ok {
			return true
		}
		if defined, ok := c.info.Defs[id].(*types.Var); ok && !defined.IsField() {
			unknowns["closure-capture-lexical-scope-unresolved"] = true
		}
		variable, ok := c.info.Uses[id].(*types.Var)
		if !ok && id.Pos() >= literal.Body.Pos() && id.End() <= literal.Body.End() && !selectorMembers[id] && c.info.Uses[id] != nil {
			unknowns["closure-capture-immutable-reference-unresolved"] = true
		}
		if !ok || variable.IsField() {
			return true
		}
		if variable.Pos() >= literal.Pos() && variable.Pos() < literal.End() && c.fset.File(variable.Pos()) == c.fset.File(literal.Pos()) {
			return true
		}
		if !c.ownsObject(variable) && c.capturedObjects[variable] == nil {
			unknowns["closure-capture-owner-unavailable"] = true
			return true
		}
		declaration := c.declaration(variable)
		if declaration == nil {
			unknowns["closure-capture-declaration-unavailable"] = true
			return true
		}
		if uses >= 256 {
			unknowns["closure-capture-use-bound"] = true
			return true
		}
		uses++
		row := captures[variable]
		if row == nil {
			if len(captures) >= 64 {
				unknowns["closure-capture-count-bound"] = true
				return true
			}
			key, err := c.typeKey(variable.Type())
			if err != nil {
				unknowns["closure-capture-type-unavailable"] = true
				return true
			}
			object := c.object(variable)
			if captured := c.capturedObjects[variable]; captured != nil {
				object = captured["object"].(map[string]any)
			}
			row = map[string]any{"object": object, "declaration": declaration, "typeKey": key, "storage": evaluationStorage(variable.Type(), 0), "uses": []evaluationRange{}}
			captures[variable] = row
		}
		row["uses"] = append(row["uses"].([]evaluationRange), c.span(id))
		return true
	})
	rows := []map[string]any{}
	for _, row := range captures {
		ranges := row["uses"].([]evaluationRange)
		sort.Slice(ranges, func(i, j int) bool { return ranges[i].StartOffset < ranges[j].StartOffset })
		row["uses"] = ranges
		rows = append(rows, row)
	}
	sort.Slice(rows, func(i, j int) bool {
		return rows[i]["object"].(map[string]interface{})["id"].(string) < rows[j]["object"].(map[string]interface{})["id"].(string)
	})
	reasons := []string{"evaluation-closure-invocation-unresolved"}
	if len(rows) > 0 {
		reasons = append(reasons, "evaluation-closure-captured-storage-unresolved")
	}
	inventory := map[string]any{"version": 1, "captures": rows, "complete": len(unknowns) == 0, "unknowns": evaluationSorted(unknowns)}
	if c.literalCallable != nil {
		id, err := c.literalCallable(literal, inventory, captures)
		if err != nil {
			reasons = append(reasons, "evaluation-literal-body-unavailable")
		} else if id != "" {
			inventory["literalId"] = id
		}
	}
	return b.emit("stored-function", literal, nil, map[string]any{"closure": inventory}, reasons...)
}

func (b *evaluationBuilder) unknown(n ast.Node, reason string) int {
	b.partial = true
	return b.emit("unknown", n, nil, nil, reason)
}
func (b *evaluationBuilder) unevaluated(e ast.Expr, reason string) int {
	return b.emit("unevaluated", e, nil, map[string]interface{}{"reason": reason})
}
func (b *evaluationBuilder) objectRead(id *ast.Ident, whole ast.Expr, depth int) int {
	c := b.context
	obj := c.info.Uses[id]
	if obj == nil {
		obj = c.info.Defs[id]
	}
	if _, ok := obj.(*types.Var); !ok {
		return b.unknown(whole, "evaluation-object-unavailable")
	}
	if capture := c.capturedObjects[obj]; capture != nil {
		return b.emit("capture-read", whole, nil, map[string]any{"captureObjectId": capture["object"].(map[string]any)["id"], "declaration": capture["declaration"]}, "evaluation-captured-storage-version-unresolved")
	}
	if !c.ownsObject(obj) {
		return b.unknown(whole, "evaluation-captured-or-unbound-object")
	}
	declaration := c.declaration(obj)
	var def *int
	ops := []evaluationOperand{}
	reasons := []string{}
	if declaration == nil {
		reasons = append(reasons, "evaluation-declaration-unavailable")
	}
	if evaluationStorage(obj.Type(), 0) == "unknown" {
		reasons = append(reasons, "evaluation-storage-type-unresolved")
	}
	if local := c.locals[obj]; local != nil {
		if local.capturedReference {
			reasons = append(reasons, "evaluation-captured-storage-version-unresolved")
		}
		if local.referentMutated {
			reasons = append(reasons, "evaluation-local-referent-mutated")
		}
		if local.count == 1 && !local.invalid && local.rhs != nil && local.identifier.Pos() < id.Pos() && !b.localVisiting[obj] {
			b.localVisiting[obj] = true
			var v int
			if local.resultIndex != nil {
				v = b.tupleResult(local.rhs, *local.resultIndex, depth+1)
			} else {
				v = b.visit(local.rhs, depth+1, false)
			}
			delete(b.localVisiting, obj)
			d := b.emit("definition", local.identifier, []evaluationOperand{{v, "always"}}, map[string]interface{}{"object": c.object(obj), "identifier": c.span(local.identifier), "initializer": c.span(local.rhs), "value": v})
			def = &d
			ops = append(ops, evaluationOperand{d, "always"})
		} else {
			reasons = append(reasons, "evaluation-local-definition-unresolved")
		}
	}
	if c.prepareUnknown != "" {
		reasons = append(reasons, c.prepareUnknown)
	}
	if c.invalidFormals[obj] {
		reasons = append(reasons, "evaluation-formal-storage-reassigned-or-escaped")
	}
	return b.emit("object-read", whole, ops, map[string]interface{}{"object": c.object(obj), "storage": evaluationStorage(obj.Type(), 0), "definition": def, "declaration": declaration}, reasons...)
}
func evaluationUnparen(e ast.Expr) ast.Expr {
	for {
		p, ok := e.(*ast.ParenExpr)
		if !ok {
			return e
		}
		e = p.X
	}
}
func evaluationSelected(e ast.Expr, info *types.Info) types.Object {
	switch x := evaluationUnparen(e).(type) {
	case *ast.Ident:
		return info.Uses[x]
	case *ast.SelectorExpr:
		if s := evaluationSelection(info, x); s != nil {
			return s.Obj()
		}
		return info.Uses[x.Sel]
	}
	return nil
}
func evaluationFunctionID(fn *types.Func) string {
	name := fn.Name()
	sig, _ := fn.Type().(*types.Signature)
	if sig != nil && sig.Recv() != nil {
		t := sig.Recv().Type()
		if p, ok := t.(*types.Pointer); ok {
			t = p.Elem()
		}
		if n, ok := t.(*types.Named); ok {
			name = n.Obj().Name() + "." + name
		}
	}
	if fn.Pkg() == nil {
		return "builtin#" + name
	}
	return fn.Pkg().Path() + "#" + name
}

// Shared evaluation rule: a constant short-circuit left operand prevents any
// evaluation of the right operand, including in initialization prerequisites.
func goEvaluationShortCircuits(expression *ast.BinaryExpr, info *types.Info) bool {
	value := info.Types[expression.X].Value
	return value != nil && value.Kind() == constant.Bool &&
		((expression.Op == token.LAND && !constant.BoolVal(value)) || (expression.Op == token.LOR && constant.BoolVal(value)))
}

func (b *evaluationBuilder) visit(e ast.Expr, depth int, discard bool) int {
	c := b.context
	c.charge()
	if depth > 64 {
		panic(evaluationLimit{"evaluation-depth-budget"})
	}
	if e == nil {
		panic(evaluationLimit{"evaluation-expression-unavailable"})
	}
	if tv, ok := c.info.Types[e]; ok && tv.Value != nil {
		if call, ok := e.(*ast.CallExpr); ok {
			if fn, ok := evaluationSelected(call.Fun, c.info).(*types.Builtin); ok && (fn.Name() == "len" || fn.Name() == "cap") && len(call.Args) == 1 {
				n := b.unevaluated(call.Args[0], "compiler-constant-operand")
				return b.emit("operation", e, []evaluationOperand{{n, "unevaluated"}}, map[string]interface{}{"operation": fn.Name(), "conditionalGuard": nil})
			}
		}
		return b.emit("constant", e, nil, map[string]interface{}{"constantKind": "value"})
	}
	switch x := e.(type) {
	case *ast.Ident:
		if x.Name == "nil" && c.info.Uses[x] == types.Universe.Lookup("nil") {
			return b.emit("constant", e, nil, map[string]interface{}{"constantKind": "nil"})
		}
		return b.objectRead(x, e, depth)
	case *ast.ParenExpr:
		v := b.visit(x.X, depth+1, false)
		return b.emit("operation", e, []evaluationOperand{{v, "always"}}, map[string]interface{}{"operation": "paren", "conditionalGuard": nil})
	case *ast.BinaryExpr:
		left := b.visit(x.X, depth+1, false)
		mode := "always"
		var guard *int
		var right int
		if x.Op == token.LAND || x.Op == token.LOR {
			mode = "conditional"
			guard = &left
			if goEvaluationShortCircuits(x, c.info) {
				mode = "unevaluated"
				right = b.unevaluated(x.Y, "constant-short-circuit")
			} else {
				right = b.visit(x.Y, depth+1, false)
			}
		} else {
			right = b.visit(x.Y, depth+1, false)
		}
		return b.emit("operation", e, []evaluationOperand{{left, "always"}, {right, mode}}, map[string]interface{}{"operation": x.Op.String(), "conditionalGuard": guard})
	case *ast.UnaryExpr:
		if x.Op == token.AND {
			return b.address(x.X, e, depth+1)
		}
		v := b.visit(x.X, depth+1, false)
		reasons := []string{}
		if x.Op == token.ARROW {
			b.partial = true
			return b.emit("unknown", e, []evaluationOperand{{v, "always"}}, nil, "evaluation-channel-state-unresolved")
		}
		return b.emit("operation", e, []evaluationOperand{{v, "always"}}, map[string]interface{}{"operation": x.Op.String(), "conditionalGuard": nil}, reasons...)
	case *ast.StarExpr:
		v := b.visit(x.X, depth+1, false)
		return b.emit("storage-read", e, []evaluationOperand{{v, "always"}}, map[string]interface{}{"operation": "deref", "steps": []interface{}{map[string]interface{}{"kind": "deref"}}, "base": v}, "evaluation-backing-storage-unresolved")
	case *ast.SelectorExpr:
		if evaluationSelection(c.info, x) == nil {
			if _, ok := c.info.Uses[x.Sel].(*types.Var); ok {
				value := b.objectRead(x.Sel, x.Sel, depth)
				return b.emit("operation", e, []evaluationOperand{{value, "always"}}, map[string]interface{}{"operation": "package-selector", "conditionalGuard": nil})
			}
			return b.unknown(e, "evaluation-selector-unresolved")
		}
		sel := evaluationSelection(c.info, x)
		if sel.Kind() != types.FieldVal {
			return b.unknown(e, "evaluation-method-value-capture")
		}
		v := b.visit(x.X, depth+1, false)
		steps := []interface{}{}
		if len(sel.Index()) > 8 {
			b.partial = true
			return b.emit("unknown", e, []evaluationOperand{{v, "always"}}, nil, "evaluation-storage-path-budget")
		}
		field, ok := sel.Obj().(*types.Var)
		if !ok {
			return b.unknown(e, "evaluation-field-unavailable")
		}
		pkg := ""
		if field.Pkg() != nil {
			pkg = field.Pkg().Path()
		}
		steps = append(steps, map[string]interface{}{"kind": "field", "ownerType": evaluationType(sel.Recv()), "package": pkg, "name": field.Name(), "index": sel.Index()})
		return b.emit("storage-read", e, []evaluationOperand{{v, "always"}}, map[string]interface{}{"operation": "field", "steps": steps, "base": v}, "evaluation-storage-origin-unresolved")
	case *ast.IndexExpr:
		base := b.visit(x.X, depth+1, false)
		index := b.visit(x.Index, depth+1, false)
		container := "unknown"
		if t := c.info.TypeOf(x.X); t != nil {
			switch t.Underlying().(type) {
			case *types.Array:
				container = "array"
			case *types.Slice:
				container = "slice"
			case *types.Map:
				container = "map"
			case *types.Basic:
				container = "string"
			}
		}
		steps := []interface{}{}
		if container == "slice" || container == "map" || container == "array" {
			steps = append(steps, map[string]interface{}{"kind": "element", "container": container})
		}
		id := b.emit("storage-read", e, []evaluationOperand{{base, "always"}, {index, "always"}}, map[string]interface{}{"operation": "index", "steps": steps, "base": base}, "evaluation-backing-storage-unresolved")
		indexBasic, indexOK := c.info.TypeOf(x.Index).(*types.Basic)
		if key, element, ok := c.sliceKeys(c.info.TypeOf(x.X)); ok && indexOK && indexBasic.Info()&types.IsInteger != 0 && len(c.sliceReads) < 256 && b.nodes[id]["typeKey"] == element {
			c.sliceReads = append(c.sliceReads, map[string]any{"node": id, "baseNode": base, "indexNode": index, "sliceTypeKey": key, "elementTypeKey": element})
		}
		return id
	case *ast.SliceExpr:
		base := b.visit(x.X, depth+1, false)
		ops := []evaluationOperand{{base, "always"}}
		for _, part := range []ast.Expr{x.Low, x.High, x.Max} {
			if part != nil {
				ops = append(ops, evaluationOperand{b.visit(part, depth+1, false), "always"})
			}
		}
		return b.emit("storage-read", e, ops, map[string]interface{}{"operation": "slice", "steps": []interface{}{}, "base": base}, "evaluation-backing-storage-unresolved")
	case *ast.CallExpr:
		return b.call(x, depth, discard)
	case *ast.CompositeLit:
		ops := []evaluationOperand{}
		kind := "unknown"
		if t := c.info.TypeOf(e); t != nil {
			switch t.Underlying().(type) {
			case *types.Struct:
				kind = "struct"
			case *types.Array:
				kind = "array"
			case *types.Slice:
				kind = "slice"
			case *types.Map:
				kind = "map"
			}
		}
		for _, part := range x.Elts {
			if pair, ok := part.(*ast.KeyValueExpr); ok {
				if kind != "struct" {
					ops = append(ops, evaluationOperand{b.visit(pair.Key, depth+1, false), "always"})
				}
				ops = append(ops, evaluationOperand{b.visit(pair.Value, depth+1, false), "always"})
			} else {
				ops = append(ops, evaluationOperand{b.visit(part, depth+1, false), "always"})
			}
		}
		if kind == "unknown" {
			b.partial = true
			return b.emit("unknown", e, ops, nil, "evaluation-composite-type-unavailable")
		}
		return b.emit("composite", e, ops, map[string]interface{}{"compositeKind": kind})
	case *ast.FuncLit:
		if c.typeKey != nil {
			return b.storedClosure(x, depth)
		}
		return b.emit("stored-function", e, nil, nil)
	case *ast.TypeAssertExpr:
		v := b.visit(x.X, depth+1, false)
		return b.emit("operation", e, []evaluationOperand{{v, "always"}}, map[string]interface{}{"operation": "type-assert", "conditionalGuard": nil}, "evaluation-dynamic-type-unresolved")
	default:
		return b.unknown(e, "evaluation-expression-unsupported")
	}
}
func (b *evaluationBuilder) address(lhs ast.Expr, whole ast.Expr, depth int) int {
	c := b.context
	c.charge()
	if depth > 64 {
		panic(evaluationLimit{"evaluation-depth-budget"})
	}
	ops := []evaluationOperand{}
	var base func(ast.Expr) int
	base = func(e ast.Expr) int {
		if t := c.info.TypeOf(e); t != nil {
			switch t.Underlying().(type) {
			case *types.Struct, *types.Array:
				return b.address(e, e, depth+1)
			}
		}
		return b.visit(e, depth+1, false)
	}
	switch x := evaluationUnparen(lhs).(type) {
	case *ast.Ident: // A variable's address does not evaluate its stored value.
	case *ast.SelectorExpr:
		if evaluationSelection(c.info, x) != nil {
			ops = append(ops, evaluationOperand{base(x.X), "always"})
		}
	case *ast.IndexExpr:
		ops = append(ops, evaluationOperand{base(x.X), "always"}, evaluationOperand{b.visit(x.Index, depth+1, false), "always"})
	case *ast.StarExpr:
		ops = append(ops, evaluationOperand{b.visit(x.X, depth+1, false), "always"})
	default:
		return b.unknown(whole, "evaluation-address-unsupported")
	}
	target, reasons := b.addressTarget(lhs, depth)
	return b.emit("operation", whole, ops, map[string]interface{}{"operation": "address", "conditionalGuard": nil, "addressTarget": target}, reasons...)
}

// A location witness does not evaluate the stored object value. In particular,
// an implicit &receiver can name its package variable without inventing a read
// of every field. Pointer/index evaluation remains in address's operand DAG;
// reading through the resulting location still needs callee/storage evidence.
func (b *evaluationBuilder) addressTarget(expression ast.Expr, depth int) (interface{}, []string) {
	c := b.context
	steps := []interface{}{}
	reasons := []string{}
	var identifier *ast.Ident
	var locate func(ast.Expr, int) bool
	locate = func(expression ast.Expr, level int) bool {
		c.charge()
		if level > 64 {
			panic(evaluationLimit{"evaluation-depth-budget"})
		}
		switch x := evaluationUnparen(expression).(type) {
		case *ast.Ident:
			if _, ok := c.info.ObjectOf(x).(*types.Var); !ok {
				return false
			}
			identifier = x
			return true
		case *ast.SelectorExpr:
			selection := evaluationSelection(c.info, x)
			if selection == nil {
				if _, ok := c.info.Uses[x.Sel].(*types.Var); !ok {
					return false
				}
				identifier = x.Sel
				return true
			}
			if selection.Kind() != types.FieldVal || len(selection.Index()) > 8 || !locate(x.X, level+1) {
				return false
			}
			field, ok := selection.Obj().(*types.Var)
			if !ok {
				return false
			}
			pkg := ""
			if field.Pkg() != nil {
				pkg = field.Pkg().Path()
			}
			steps = append(steps, map[string]interface{}{"kind": "field", "ownerType": evaluationType(selection.Recv()), "package": pkg, "name": field.Name(), "index": selection.Index()})
			reasons = append(reasons, "evaluation-address-storage-origin-unresolved")
		case *ast.IndexExpr:
			if !locate(x.X, level+1) {
				return false
			}
			typ := c.info.TypeOf(x.X)
			if typ == nil {
				return false
			}
			if pointer, ok := typ.Underlying().(*types.Pointer); ok {
				typ = pointer.Elem()
				steps = append(steps, map[string]interface{}{"kind": "deref"})
			}
			container := ""
			switch typ.Underlying().(type) {
			case *types.Array:
				container = "array"
			case *types.Slice:
				container = "slice"
			case *types.Map:
				container = "map"
			default:
				return false
			}
			steps = append(steps, map[string]interface{}{"kind": "element", "container": container})
			reasons = append(reasons, "evaluation-backing-storage-unresolved")
		case *ast.StarExpr:
			if !locate(x.X, level+1) {
				return false
			}
			steps = append(steps, map[string]interface{}{"kind": "deref"})
			reasons = append(reasons, "evaluation-backing-storage-unresolved")
		default:
			return false
		}
		return len(steps) <= 8
	}
	if !locate(expression, depth) || identifier == nil || len(steps) > 8 {
		return nil, []string{"evaluation-address-origin-unresolved"}
	}
	object := c.info.ObjectOf(identifier)
	if !c.ownsObject(object) {
		return nil, []string{"evaluation-captured-or-unbound-object"}
	}
	declaration := c.declaration(object)
	if declaration == nil {
		reasons = append(reasons, "evaluation-declaration-unavailable")
	}
	if c.locals[object] != nil {
		reasons = append(reasons, "evaluation-address-local-value-unresolved")
	}
	if c.invalidFormals[object] {
		reasons = append(reasons, "evaluation-formal-storage-reassigned-or-escaped")
	}
	storage := evaluationStorage(c.info.TypeOf(expression), 0)
	if storage == "unknown" {
		reasons = append(reasons, "evaluation-storage-type-unresolved")
	}
	target := map[string]interface{}{"object": c.object(object), "declaration": declaration, "identifier": c.span(identifier), "steps": steps, "targetType": evaluationType(c.info.TypeOf(expression)), "storage": storage}
	if c.typeKey != nil {
		key, err := c.typeKey(c.info.TypeOf(expression))
		if err != nil {
			reasons = append(reasons, "evaluation-specialized-address-type-unavailable")
		} else {
			target["targetTypeKey"] = key
		}
	}
	return target, reasons
}

// goAllocationOperands describes only compiler-recognized allocation builtins.
// Type arguments are unevaluated; every value argument remains observable even
// when the particular allocation form is not supported by this policy.
func goAllocationOperands(call *ast.CallExpr, info *types.Info) (kind string, operands []ast.Expr, supported bool) {
	builtin, ok := evaluationSelected(call.Fun, info).(*types.Builtin)
	if !ok || (builtin.Name() != "make" && builtin.Name() != "new") {
		return "", nil, false
	}
	kind = builtin.Name()
	operands = []ast.Expr{}
	for _, argument := range call.Args {
		if !info.Types[argument].IsType() {
			operands = append(operands, argument)
		}
	}
	if len(call.Args) == 0 || !info.Types[call.Args[0]].IsType() || call.Ellipsis.IsValid() {
		return kind, operands, false
	}
	allocated, result := info.TypeOf(call.Args[0]), info.TypeOf(call)
	if allocated == nil || result == nil {
		return kind, operands, false
	}
	if kind == "new" {
		pointer, ok := result.(*types.Pointer)
		return kind, operands, ok && len(call.Args) == 1 && types.Identical(pointer.Elem(), allocated)
	}
	if !types.Identical(allocated, result) {
		return kind, operands, false
	}
	switch allocated.Underlying().(type) {
	case *types.Slice:
		supported = len(call.Args) == 2 || len(call.Args) == 3
	case *types.Map, *types.Chan:
		supported = len(call.Args) == 1 || len(call.Args) == 2
	}
	return kind, operands, supported
}

// goAllocationInitializedValue recognizes the Go 1.26 value form separately
// from new(T). The compiler supplies the operand's defaulted/assigned type;
// older language versions cannot produce a valid typed call in this form.
// Ordinary effect/evaluation certificates still use goAllocationOperands and
// retain their existing unsupported-form boundary.
func goAllocationInitializedValue(call *ast.CallExpr, info *types.Info) ast.Expr {
	builtin, ok := evaluationSelected(call.Fun, info).(*types.Builtin)
	if !ok || builtin.Name() != "new" || len(call.Args) != 1 || call.Ellipsis.IsValid() || info.Types[call.Args[0]].IsType() {
		return nil
	}
	pointer, ok := info.TypeOf(call).(*types.Pointer)
	operandType := info.TypeOf(call.Args[0])
	if !ok || operandType == nil || !types.Identical(pointer.Elem(), types.Default(operandType)) {
		return nil
	}
	return call.Args[0]
}

func (b *evaluationBuilder) call(x *ast.CallExpr, depth int, discard bool) int {
	c := b.context
	if previous, ok := b.tupleCalls[x]; ok {
		return previous
	}
	ops := []evaluationOperand{}
	obj := evaluationSelected(x.Fun, c.info)
	dispatch := "unknown"
	var target *string
	var receiver *int
	passing := "value"
	var adjustment *evaluationReceiverAdjustment
	arguments := []int{}
	unknowns := []string{}
	if tv, ok := c.info.Types[x.Fun]; ok && tv.IsType() {
		for _, a := range x.Args {
			ops = append(ops, evaluationOperand{b.visit(a, depth+1, false), "always"})
		}
		reasons := []string{}
		unsafeType := func(t types.Type) bool {
			if t == nil {
				return true
			}
			if basic, ok := t.Underlying().(*types.Basic); ok && basic.Kind() == types.UnsafePointer {
				return true
			}
			_, generic := t.(*types.TypeParam)
			return generic
		}
		if unsafeType(c.info.TypeOf(x)) {
			reasons = append(reasons, "evaluation-unsafe-or-generic-conversion")
		}
		for _, arg := range x.Args {
			if unsafeType(c.info.TypeOf(arg)) {
				reasons = append(reasons, "evaluation-unsafe-or-generic-conversion")
			}
		}
		return b.emit("operation", x, ops, map[string]interface{}{"operation": "conversion", "conditionalGuard": nil}, reasons...)
	}
	if kind, runtimeOperands, supported := goAllocationOperands(x, c.info); supported && evaluationType(c.info.TypeOf(x.Args[0])) != "unknown" && evaluationType(c.info.TypeOf(x)) != "unknown" {
		for _, operand := range runtimeOperands {
			ops = append(ops, evaluationOperand{b.visit(operand, depth+1, false), "always"})
		}
		// Evaluation provenance only: no alias, freshness, successful allocation,
		// panic-freedom or termination claim follows from this node.
		return b.emit("allocation", x, ops, map[string]interface{}{"allocationKind": kind, "allocatedType": evaluationType(c.info.TypeOf(x.Args[0])), "typeArgument": c.span(x.Args[0])})
	}
	switch f := obj.(type) {
	case *types.Func:
		dispatch = "direct"
		id := evaluationFunctionID(f)
		target = &id
		sig, _ := f.Type().(*types.Signature)
		if sig != nil && (sig.TypeParams().Len() > 0 || sig.RecvTypeParams().Len() > 0 || sig.Variadic()) {
			unknowns = append(unknowns, "evaluation-generic-or-variadic-call")
		}
	case *types.Builtin:
		dispatch = "builtin"
		unknowns = append(unknowns, "evaluation-builtin-effects-unresolved")
	case *types.Var:
		dispatch = "function-value"
		unknowns = append(unknowns, "evaluation-dynamic-call-unresolved")
	default:
		if typ := c.info.TypeOf(x.Fun); typ != nil {
			if _, callable := typ.Underlying().(*types.Signature); callable {
				dispatch = "function-value"
			}
		}
		unknowns = append(unknowns, "evaluation-dynamic-call-unresolved")
	}
	argumentStart := 0
	if selExpr, ok := evaluationUnparen(x.Fun).(*ast.SelectorExpr); ok {
		if sel := evaluationSelection(c.info, selExpr); sel != nil && (sel.Kind() == types.MethodVal || sel.Kind() == types.MethodExpr) {
			var expression ast.Expr
			if sel.Kind() == types.MethodVal {
				expression = selExpr.X
			} else if len(x.Args) > 0 {
				expression = x.Args[0]
				argumentStart = 1
			}
			if expression != nil {
				if _, ok := sel.Recv().Underlying().(*types.Interface); ok {
					dispatch = "interface"
					target = nil
					unknowns = append(unknowns, "evaluation-interface-call-unresolved")
				}
				if fn, ok := sel.Obj().(*types.Func); ok {
					sig := fn.Type().(*types.Signature)
					if len(sel.Index()) > 1 && c.receiverAdjustment != nil {
						if certificate, err := c.receiverAdjustment(expression, sel, sig); err == nil {
							adjustment = certificate
							passing = certificate.Passing
						}
					}
					actual, formal := c.info.TypeOf(expression), sig.Recv().Type()
					if adjustment == nil && !types.Identical(actual, formal) {
						passing = "unknown"
						if pointer, ok := formal.(*types.Pointer); ok && types.Identical(pointer.Elem(), actual) {
							passing = "implicit-address"
						}
						if pointer, ok := actual.(*types.Pointer); ok && types.Identical(pointer.Elem(), formal) {
							passing = "implicit-deref"
						}
						unknowns = append(unknowns, "evaluation-receiver-adjustment-unresolved")
					}
				}
				var v int
				if adjustment != nil {
					v = b.visit(expression, depth+1, false)
				} else if passing == "implicit-address" {
					v = b.address(expression, expression, depth+1)
				} else {
					v = b.visit(expression, depth+1, false)
					if passing == "implicit-deref" {
						v = b.emit("storage-read", expression, []evaluationOperand{{v, "always"}}, map[string]interface{}{"operation": "deref", "steps": []interface{}{map[string]interface{}{"kind": "deref"}}, "base": v}, "evaluation-backing-storage-unresolved")
					}
				}
				receiver = &v
				ops = append(ops, evaluationOperand{v, "always"})
			} else {
				unknowns = append(unknowns, "evaluation-receiver-unavailable")
			}
			if len(sel.Index()) > 1 && adjustment == nil {
				unknowns = append(unknowns, "evaluation-promoted-receiver-unresolved")
			}
		}
	}
	if dispatch == "function-value" || dispatch == "unknown" {
		v := b.visit(x.Fun, depth+1, false)
		ops = append(ops, evaluationOperand{v, "always"})
	}
	for _, a := range x.Args[argumentStart:] {
		v := b.visit(a, depth+1, false)
		arguments = append(arguments, v)
		ops = append(ops, evaluationOperand{v, "always"})
	}
	var result *int
	var resultTypes []string
	if tuple, ok := c.info.TypeOf(x).(*types.Tuple); ok && tuple.Len() > 1 {
		if tuple.Len() > 64 {
			return b.emit("unknown", x, ops, nil, "evaluation-tuple-result-bound")
		}
		for i := 0; i < tuple.Len(); i++ {
			resultTypes = append(resultTypes, evaluationType(tuple.At(i).Type()))
		}
	} else if !discard {
		zero := 0
		result = &zero
	}
	if dispatch == "direct" {
		unknowns = append(unknowns, "evaluation-callee-read-transfer-required")
	}
	r := c.span(x)
	call := evaluationCall{c.owner, c.path, target, r.StartOffset, r.EndOffset, ""}
	extra := map[string]interface{}{"call": call, "resultIndex": result, "dispatch": dispatch, "receiver": receiver, "receiverPassing": passing, "arguments": arguments}
	if adjustment != nil {
		extra["receiverAdjustment"] = adjustment
	}
	if c.typeKey != nil && (c.instanceID != "" || c.literalID != "" || c.callInstances[x] != "") {
		qualified := map[string]interface{}{"owner": call.Owner, "path": call.Path, "target": call.Target, "startOffset": call.StartOffset, "endOffset": call.EndOffset}
		if c.literalID != "" {
			qualified["callerLiteralId"] = c.literalID
		} else if c.instanceID != "" {
			qualified["callerInstanceId"] = c.instanceID
		}
		if id := c.callInstances[x]; id != "" {
			qualified["instanceId"] = id
		}
		extra["call"] = qualified
	}
	if resultTypes != nil {
		extra["resultTypes"] = resultTypes
		if c.typeKey != nil {
			keys := []string{}
			tuple := c.info.TypeOf(x).(*types.Tuple)
			for i := 0; i < tuple.Len(); i++ {
				key, err := c.typeKey(tuple.At(i).Type())
				if err != nil {
					panic(evaluationLimit{"evaluation-specialized-result-type-unavailable"})
				}
				keys = append(keys, key)
			}
			extra["resultTypeKeys"] = keys
		}
	}
	id := b.emit("call-result", x, ops, extra, unknowns...)
	if builtin, ok := obj.(*types.Builtin); ok && builtin.Name() == "append" && len(arguments) > 1 && len(c.sliceAppends) < 256 {
		if key, element, valid := c.sliceKeys(c.info.TypeOf(x)); valid && b.nodes[arguments[0]]["typeKey"] == key {
			valid = true
			expected := element
			if x.Ellipsis.IsValid() {
				expected = key
			}
			for _, arg := range arguments[1:] {
				if b.nodes[arg]["typeKey"] != expected {
					valid = false
				}
			}
			if valid {
				c.sliceAppends = append(c.sliceAppends, map[string]any{"node": id, "baseNode": arguments[0], "elements": arguments[1:], "spread": x.Ellipsis.IsValid(), "sliceTypeKey": key, "elementTypeKey": element})
			}
		}
	}

	if resultTypes != nil {
		b.tupleCalls[x] = id
	}
	return id
}
func newEvaluationBuilder(c *evaluationContext) *evaluationBuilder {
	return &evaluationBuilder{context: c, nodes: []map[string]interface{}{}, unknowns: map[string]bool{}, localVisiting: map[types.Object]bool{}, tupleCalls: map[*ast.CallExpr]int{}, tupleResults: map[*ast.CallExpr]map[int]int{}}
}
func collectGoEvaluation(c *evaluationContext, e ast.Expr) (root int, nodes []map[string]interface{}, coverage string, unknowns []string) {
	return collectGoEvaluationPassing(c, e, "value")
}
func collectGoEvaluationPassing(c *evaluationContext, e ast.Expr, passing string) (root int, nodes []map[string]interface{}, coverage string, unknowns []string) {
	c.prepare()
	b := newEvaluationBuilder(c)
	defer func() {
		if p := recover(); p != nil {
			if limit, ok := p.(evaluationLimit); ok {
				b = newEvaluationBuilder(c)
				root = b.unknown(e, limit.reason)
				nodes = b.nodes
				coverage = "partial"
				unknowns = evaluationSorted(b.unknowns)
			} else {
				panic(p)
			}
		}
	}()
	if passing == "implicit-address" {
		root = b.address(e, e, 0)
	} else {
		root = b.visit(e, 0, false)
		if passing == "implicit-deref" {
			root = b.emit("storage-read", e, []evaluationOperand{{root, "always"}}, map[string]interface{}{"operation": "deref", "steps": []interface{}{map[string]interface{}{"kind": "deref"}}, "base": root}, "evaluation-backing-storage-unresolved")
		}
	}
	coverage = "complete"
	if b.partial || c.prepareUnknown != "" {
		coverage = "partial"
		if c.prepareUnknown != "" {
			b.unknowns[c.prepareUnknown] = true
		}
	}
	return root, b.nodes, coverage, evaluationSorted(b.unknowns)
}

// Function forests share the exact expression visitor. Unsupported control is
// explicit; assignment targets evaluate only address/base/index inputs.
func collectGoFunctionEvaluation(c *evaluationContext) (roots []evaluationRoot, nodes []map[string]interface{}, coverage string, unknowns []string) {
	if c.instanceID != "" || c.literalID != "" {
		return collectGoFunctionEvaluationFlow(c)
	}
	c.prepare()
	b := newEvaluationBuilder(c)
	roots = []evaluationRoot{}
	coverage = "complete"
	defer func() {
		if p := recover(); p != nil {
			if limit, ok := p.(evaluationLimit); ok {
				b = newEvaluationBuilder(c)
				n := b.unknown(c.body, limit.reason)
				roots = []evaluationRoot{{n, "always", nil}}
				nodes = b.nodes
				coverage = "partial"
				unknowns = evaluationSorted(b.unknowns)
			} else {
				panic(p)
			}
		}
	}()
	add := func(e ast.Expr, depth int, mode string, guard *int, discard bool) {
		n := b.visit(e, depth, discard)
		roots = append(roots, evaluationRoot{n, mode, guard})
	}
	// The returned guard describes a conservative continuation condition after a
	// branch that can exit. Multiple conditions remain an explicit control join.
	var visit func(ast.Stmt, int, string, *int) (bool, *int)
	visit = func(statement ast.Stmt, depth int, mode string, guard *int) (bool, *int) {
		c.charge()
		if depth > 64 {
			panic(evaluationLimit{"evaluation-depth-budget"})
		}
		switch s := statement.(type) {
		case *ast.BlockStmt:
			continuation := guard
			var exitGuard *int
			for _, next := range s.List {
				falls, condition := visit(next, depth+1, mode, continuation)
				if !falls {
					return false, condition
				}
				if condition != nil {
					mode = "conditional"
					continuation = condition
					exitGuard = condition
					b.unknowns["evaluation-control-flow-join-unresolved"] = true
				}
			}
			return true, exitGuard
		case *ast.ReturnStmt:
			for _, e := range s.Results {
				add(e, depth+1, mode, guard, false)
			}
			return false, guard
		case *ast.ExprStmt:
			add(s.X, depth+1, mode, guard, true)
		case *ast.AssignStmt:
			for _, e := range s.Rhs {
				add(e, depth+1, mode, guard, false)
			}
			for _, e := range s.Lhs {
				if s.Tok != token.ASSIGN && s.Tok != token.DEFINE {
					add(e, depth+1, mode, guard, false)
				} else if _, ok := e.(*ast.Ident); !ok {
					n := b.address(e, e, depth+1)
					roots = append(roots, evaluationRoot{n, mode, guard})
				}
			}
		case *ast.DeclStmt:
			if gen, ok := s.Decl.(*ast.GenDecl); ok {
				for _, spec := range gen.Specs {
					if value, ok := spec.(*ast.ValueSpec); ok {
						for _, e := range value.Values {
							add(e, depth+1, mode, guard, false)
						}
					}
				}
			}
		case *ast.IfStmt:
			if s.Init != nil {
				visit(s.Init, depth+1, mode, guard)
			}
			condition := b.visit(s.Cond, depth+1, false)
			roots = append(roots, evaluationRoot{condition, mode, guard})
			left, leftExit := visit(s.Body, depth+1, "conditional", &condition)
			right := true
			var rightExit *int
			if s.Else != nil {
				right, rightExit = visit(s.Else, depth+1, "conditional", &condition)
			}
			if !left && !right {
				return false, &condition
			}
			if !left || !right || leftExit != nil || rightExit != nil {
				return true, &condition
			}
		case *ast.IncDecStmt:
			add(s.X, depth+1, mode, guard, false)
		case *ast.EmptyStmt:
		default:
			n := b.unknown(statement, "evaluation-statement-unsupported")
			roots = append(roots, evaluationRoot{n, mode, guard})
		}
		return true, nil
	}
	if c.body != nil {
		visit(c.body, 0, "always", nil)
	}
	if b.partial || c.prepareUnknown != "" {
		coverage = "partial"
		if c.prepareUnknown != "" {
			b.unknowns[c.prepareUnknown] = true
		}
	}
	return roots, b.nodes, coverage, evaluationSorted(b.unknowns)
}

func evaluationAppendBounded(capability *evaluationCapability, expression evaluationExpression) {
	if len(capability.Expressions) >= 8192 {
		capability.OmittedExpressionCount++
		capability.Truncated = true
		return
	}
	raw, _ := json.Marshal(expression)
	if capability.retainedBytes+len(raw)+1 > 2097152-4096 {
		capability.OmittedExpressionCount++
		capability.Truncated = true
		return
	}
	capability.retainedBytes += len(raw) + 1
	capability.Expressions = append(capability.Expressions, expression)
}
func evaluationFitCaller(capability *evaluationCapability, baselineBytes int) *evaluationCapability {
	if capability == nil {
		return nil
	}
	all := capability.Expressions
	omitted, truncated := capability.OmittedExpressionCount, capability.Truncated
	fits := func(count int) bool {
		capability.Expressions = all[:count]
		capability.OmittedExpressionCount = omitted + len(all) - count
		capability.Truncated = truncated || count < len(all)
		raw, _ := json.Marshal(capability)
		return len(raw) <= 2097152 && baselineBytes+len(raw)+len(`,"evaluationProvenance":`) < 8388608
	}
	if fits(len(all)) {
		return capability
	}
	if !fits(0) {
		return nil
	}
	low, high := 0, len(all)
	for low < high {
		mid := (low + high + 1) / 2
		if fits(mid) {
			low = mid
		} else {
			high = mid - 1
		}
	}
	fits(low)
	return capability
}
func evaluationFitFunctions(capability *evaluationFunctionCapability, baselineBytes int) *evaluationFunctionCapability {
	if capability == nil {
		return nil
	}
	all := capability.Summaries
	omitted, truncated := capability.OmittedSummaryCount, capability.Truncated
	fits := func(count int) bool {
		capability.Summaries = all[:count]
		capability.OmittedSummaryCount = omitted + len(all) - count
		capability.Truncated = truncated || count < len(all)
		raw, _ := json.Marshal(capability)
		return len(raw) <= 1048576 && baselineBytes+len(raw)+len(`,"evaluationProvenance":`) < 8388608
	}
	if fits(len(all)) {
		return capability
	}
	if !fits(0) {
		return nil
	}
	low, high := 0, len(all)
	for low < high {
		mid := (low + high + 1) / 2
		if fits(mid) {
			low = mid
		} else {
			high = mid - 1
		}
	}
	fits(low)
	return capability
}

func evaluationRefKey(domain, authority, id string) string {
	raw, _ := json.Marshal([]string{domain, authority, id})
	return string(raw)
}
func evaluationPackageOf(id string) string {
	if i := strings.IndexByte(id, '#'); i >= 0 {
		return id[:i]
	}
	return ""
}

// Guards are control identities, never fabricated Go expression nodes. Only
// original typed predicates contribute data dependencies to the guard DAG.
type evaluationFlowBuilder struct {
	guards   []map[string]any
	keys     map[string]int
	branches []map[string]any
	returns  []map[string]any
	unknowns map[string]bool
}

func newEvaluationFlowBuilder() *evaluationFlowBuilder {
	return &evaluationFlowBuilder{guards: []map[string]any{{"id": 0, "kind": "true"}, {"id": 1, "kind": "false"}}, keys: map[string]int{}, branches: []map[string]any{}, returns: []map[string]any{}, unknowns: map[string]bool{}}
}
func (f *evaluationFlowBuilder) intern(value map[string]any) int {
	raw, err := json.Marshal(value)
	must(err)
	key := string(raw)
	if id, ok := f.keys[key]; ok {
		return id
	}
	if len(f.guards) >= 4096 {
		panic(evaluationLimit{"evaluation-control-guard-bound"})
	}
	id := len(f.guards)
	value["id"] = id
	f.guards = append(f.guards, value)
	f.keys[key] = id
	return id
}
func (f *evaluationFlowBuilder) combine(kind string, operands ...int) int {
	identity, annihilator := 0, 1
	if kind == "or" {
		identity, annihilator = 1, 0
	}
	seen := map[int]bool{}
	var add func(int)
	add = func(id int) {
		if id == identity {
			return
		}
		if id == annihilator {
			seen[annihilator] = true
			return
		}
		node := f.guards[id]
		if node["kind"] == kind {
			for _, child := range node["operands"].([]int) {
				add(child)
			}
		} else {
			seen[id] = true
		}
	}
	for _, id := range operands {
		add(id)
	}
	if seen[annihilator] {
		return annihilator
	}
	ids := []int{}
	for id := range seen {
		ids = append(ids, id)
	}
	sort.Ints(ids)
	if len(ids) == 0 {
		return identity
	}
	if len(ids) == 1 {
		return ids[0]
	}
	return f.intern(map[string]any{"kind": kind, "operands": ids})
}
func (f *evaluationFlowBuilder) certificate() map[string]any {
	return map[string]any{"version": 1, "guards": f.guards, "branches": f.branches, "returns": f.returns, "complete": len(f.unknowns) == 0, "unknowns": evaluationSorted(f.unknowns)}
}
func collectGoFunctionEvaluationFlow(c *evaluationContext) (roots []evaluationRoot, nodes []map[string]interface{}, coverage string, unknowns []string) {
	c.storageAssignments = []map[string]any{}
	c.resetSliceValues()
	c.callableReturns = []map[string]any{}
	c.prepare()
	b := newEvaluationBuilder(c)
	flow := newEvaluationFlowBuilder()
	roots = []evaluationRoot{}
	defer func() {
		if p := recover(); p != nil {
			if limit, ok := p.(evaluationLimit); ok {
				b = newEvaluationBuilder(c)
				flow = newEvaluationFlowBuilder()
				flow.unknowns[limit.reason] = true
				n := b.unknown(c.body, limit.reason)
				roots = []evaluationRoot{{n, "always", map[string]int{"flow": 0}}}
				nodes = b.nodes
				coverage = "partial"
				unknowns = evaluationSorted(b.unknowns)
				c.controlFlow = flow.certificate()
				c.storageAssignments = []map[string]any{}
				c.resetSliceValues()
				c.callableReturns = []map[string]any{}
			} else {
				panic(p)
			}
		}
	}()
	addRoot := func(node, guard int) {
		if guard == 1 {
			return
		}
		mode := "conditional"
		if guard == 0 {
			mode = "always"
		}
		roots = append(roots, evaluationRoot{node, mode, map[string]int{"flow": guard}})
	}
	add := func(e ast.Expr, depth, guard int, discard bool) int {
		n := b.visit(e, depth, discard)
		addRoot(n, guard)
		return n
	}
	var visit func(ast.Stmt, int, int) int
	visit = func(statement ast.Stmt, depth, incoming int) int {
		c.charge()
		if depth > 64 {
			panic(evaluationLimit{"evaluation-depth-budget"})
		}
		switch s := statement.(type) {
		case *ast.BlockStmt:
			continuation := incoming
			for _, next := range s.List {
				continuation = visit(next, depth+1, continuation)
			}
			return continuation
		case *ast.ReturnStmt:
			results := []int{}
			for _, e := range s.Results {
				results = append(results, add(e, depth+1, incoming, false))
			}
			c.certifyCallableReturn(s, results, b.nodes)
			flow.returns = append(flow.returns, map[string]any{"source": c.span(s), "incoming": incoming, "results": results, "outgoing": 1})
			return 1
		case *ast.IfStmt:
			if s.Init != nil {
				incoming = visit(s.Init, depth+1, incoming)
			}
			condition := add(s.Cond, depth+1, incoming, false)
			typ := c.info.TypeOf(s.Cond)
			if typ == nil {
				panic(evaluationLimit{"evaluation-control-predicate-type-unavailable"})
			}
			basic, ok := typ.Underlying().(*types.Basic)
			if !ok || basic.Info()&types.IsBoolean == 0 || b.nodes[condition]["type"] == "unknown" {
				panic(evaluationLimit{"evaluation-control-predicate-type-unavailable"})
			}
			positive := flow.intern(map[string]any{"kind": "predicate", "node": condition, "truth": true})
			negative := flow.intern(map[string]any{"kind": "predicate", "node": condition, "truth": false})
			thenIncoming := flow.combine("and", incoming, positive)
			elseIncoming := flow.combine("and", incoming, negative)
			thenExit := visit(s.Body, depth+1, thenIncoming)
			elseExit := elseIncoming
			var elseRange any = nil
			if s.Else != nil {
				elseRange = c.span(s.Else)
				elseExit = visit(s.Else, depth+1, elseIncoming)
			}
			outgoing := flow.combine("or", thenExit, elseExit)
			flow.branches = append(flow.branches, map[string]any{"source": c.span(s), "condition": condition, "then": c.span(s.Body), "else": elseRange, "incoming": incoming, "thenExit": thenExit, "elseExit": elseExit, "outgoing": outgoing})
			return outgoing
		case *ast.ExprStmt:
			add(s.X, depth+1, incoming, true)
		case *ast.AssignStmt:
			values := []int{}
			addresses := []int{}
			for _, e := range s.Rhs {
				values = append(values, add(e, depth+1, incoming, false))
			}
			for _, e := range s.Lhs {
				if s.Tok != token.ASSIGN && s.Tok != token.DEFINE {
					add(e, depth+1, incoming, false)
				} else if _, ok := e.(*ast.Ident); !ok {
					address := b.address(e, e, depth+1)
					addresses = append(addresses, address)
					addRoot(address, incoming)
				}
			}
			if len(values) == 1 {
				b.sliceBinding(s, values[0])
			}
			// A witness connects evaluated operands to the later assignment phase.
			// It grants no alias, panic ordering or mutable-value exclusion.
			if s.Tok == token.ASSIGN && len(s.Lhs) == 1 && len(s.Rhs) == 1 && len(addresses) == 1 {
				if _, selector := evaluationUnparen(s.Lhs[0]).(*ast.SelectorExpr); selector && c.info.Types[s.Lhs[0]].Addressable() {
					address, value := addresses[0], values[0]
					target, valid := b.nodes[address]["addressTarget"].(map[string]interface{})
					targetKey, targetOK := target["targetTypeKey"].(string)
					valueKey, valueOK := b.nodes[value]["typeKey"].(string)
					plain := valid
					if valid {
						for _, raw := range target["steps"].([]interface{}) {
							step := raw.(map[string]interface{})
							if step["kind"] == "element" {
								plain = false
							}
						}
					}
					conversion := ""
					left, right := c.info.TypeOf(s.Lhs[0]), c.info.TypeOf(s.Rhs[0])
					if left != nil && right != nil && types.Identical(left, right) {
						conversion = "identity"
					} else if left != nil && right != nil && c.info.Types[s.Rhs[0]].IsNil() && types.AssignableTo(right, left) {
						conversion = "nil"
						if _, named := types.Unalias(left).(*types.Named); named {
							conversion = ""
						}
					}
					if plain && targetOK && valueOK && conversion != "" {
						if len(c.storageAssignments) >= 256 {
							b.partial = true
							b.unknowns["evaluation-storage-assignment-bound"] = true
						} else {
							c.storageAssignments = append(c.storageAssignments, map[string]any{"source": c.span(s), "lhs": c.span(s.Lhs[0]), "rhs": c.span(s.Rhs[0]), "addressNode": address, "valueNode": value, "targetTypeKey": targetKey, "valueTypeKey": valueKey, "conversion": conversion, "guard": incoming, "phase": "after-operands"})
						}
					}
				}
			}
		case *ast.DeclStmt:
			if gen, ok := s.Decl.(*ast.GenDecl); ok {
				for _, spec := range gen.Specs {
					if value, ok := spec.(*ast.ValueSpec); ok {
						for _, e := range value.Values {
							add(e, depth+1, incoming, false)
						}
					}
				}
			}
		case *ast.IncDecStmt:
			add(s.X, depth+1, incoming, false)
		case *ast.EmptyStmt:
		default:
			reason := "evaluation-statement-unsupported"
			flow.unknowns[reason] = true
			operands := []evaluationOperand{}
			_, forLoop := statement.(*ast.ForStmt)
			_, rangeLoop := statement.(*ast.RangeStmt)
			if loop, ok := statement.(*ast.RangeStmt); ok {
				if value, accepted := b.sliceRange(loop, depth+1); accepted {
					operands = append(operands, evaluationOperand{value, "conditional"})
				}
			}
			ast.Inspect(statement, func(node ast.Node) bool {
				if node == nil {
					return false
				}
				c.charge()
				// These are may-execute operands only. A loop can execute zero
				// times; its mandatory unknown root preserves iteration/order gaps.
				if _, asynchronous := node.(*ast.GoStmt); asynchronous {
					return false
				}
				if _, deferred := node.(*ast.DeferStmt); deferred {
					return false
				}
				if literal, ok := node.(*ast.FuncLit); ok {
					operands = append(operands, evaluationOperand{b.storedClosure(literal, depth+1), "conditional"})
					return false
				}
				if assignment, ok := node.(*ast.AssignStmt); ok && (forLoop || rangeLoop) && len(assignment.Lhs) == 1 && len(assignment.Rhs) == 1 && (assignment.Tok == token.ASSIGN || assignment.Tok == token.DEFINE) {
					if _, _, valid := c.sliceKeys(c.info.TypeOf(assignment.Lhs[0])); valid {
						value := b.visit(assignment.Rhs[0], depth+1, false)
						b.sliceBinding(assignment, value)
						operands = append(operands, evaluationOperand{value, "conditional"})
						return false
					}
				}
				if call, ok := node.(*ast.CallExpr); ok && (forLoop || rangeLoop) {
					discard := false
					if tuple, ok := c.info.TypeOf(call).(*types.Tuple); ok && tuple.Len() == 0 {
						discard = true
					}
					operands = append(operands, evaluationOperand{b.visit(call, depth+1, discard), "conditional"})
					return false
				}
				return true
			})
			b.partial = true
			addRoot(b.emit("unknown", statement, operands, nil, reason), incoming)
		}
		return incoming
	}
	if c.body != nil {
		visit(c.body, 0, 0)
	}
	coverage = "complete"
	if b.partial || c.prepareUnknown != "" || len(flow.unknowns) > 0 {
		coverage = "partial"
		if c.prepareUnknown != "" {
			b.unknowns[c.prepareUnknown] = true
		}
	}
	c.controlFlow = flow.certificate()
	return roots, b.nodes, coverage, evaluationSorted(b.unknowns)
}

type receiverFieldSourceFile struct {
	file         *ast.File
	fset         *token.FileSet
	path, digest string
}

func embeddedReceiverFieldName(expression ast.Expr) string {
	switch x := expression.(type) {
	case *ast.Ident:
		return x.Name
	case *ast.SelectorExpr:
		return x.Sel.Name
	case *ast.StarExpr:
		return embeddedReceiverFieldName(x.X)
	case *ast.IndexExpr:
		return embeddedReceiverFieldName(x.X)
	case *ast.IndexListExpr:
		return embeddedReceiverFieldName(x.X)
	case *ast.ParenExpr:
		return embeddedReceiverFieldName(x.X)
	}
	return ""
}

func evaluationReceiverFieldDeclaration(owner types.Type, index int, field *types.Var, fset *token.FileSet, cached *receiverFieldSourceFile) (map[string]any, error) {
	position := fset.PositionFor(field.Pos(), false)
	var candidates []*ast.Field
	named, isNamed := types.Unalias(owner).(*types.Named)
	// Local and anonymous owners need a distinct physical owner witness before
	// downstream source admission can authenticate their selected field.
	if !isNamed || named.Obj().Pkg() == nil || named.Obj().Parent() != named.Obj().Pkg().Scope() {
		return nil, fmt.Errorf("receiver field owner source proof unavailable")
	}
	ast.Inspect(cached.file, func(node ast.Node) bool {
		if isNamed {
			spec, ok := node.(*ast.TypeSpec)
			if !ok {
				return true
			}
			if spec.Name.Name != named.Obj().Name() {
				return true
			}
			declarationPosition := fset.PositionFor(named.Obj().Pos(), false)
			if declarationPosition.Filename == position.Filename && declarationPosition.Line > 0 && cached.fset.PositionFor(spec.Name.Pos(), false).Line != declarationPosition.Line {
				return true
			}
			structure, ok := spec.Type.(*ast.StructType)
			if !ok {
				return true
			}
			ordinal := 0
			for _, candidate := range structure.Fields.List {
				count := len(candidate.Names)
				if count == 0 {
					count = 1
				}
				if index >= ordinal && index < ordinal+count && len(candidate.Names) == 0 && embeddedReceiverFieldName(candidate.Type) == field.Name() {
					candidates = append(candidates, candidate)
				}
				ordinal += count
			}
			return false
		}
		candidate, ok := node.(*ast.Field)
		if ok && len(candidate.Names) == 0 && embeddedReceiverFieldName(candidate.Type) == field.Name() && cached.fset.PositionFor(candidate.Pos(), false).Line == position.Line {
			candidates = append(candidates, candidate)
		}
		return true
	})
	if len(candidates) != 1 {
		return nil, fmt.Errorf("receiver field source declaration ambiguous")
	}
	first, last := cached.fset.PositionFor(candidates[0].Pos(), false), cached.fset.PositionFor(candidates[0].End(), false)
	return map[string]any{"package": field.Pkg().Path(), "path": cached.path, "fileDigest": cached.digest, "source": evaluationRange{first.Offset, last.Offset, first.Line, last.Line, first.Column, last.Column}}, nil
}
func evaluationBuildReceiverAdjustment(expression ast.Expr, selection evaluationSelectionView, signature *types.Signature, info *types.Info, encode func(types.Type) (string, error), fieldDeclaration func(types.Type, int, *types.Var) (map[string]any, error)) (*evaluationReceiverAdjustment, error) {
	if selection == nil || signature == nil || signature.Recv() == nil || len(selection.Index()) < 2 {
		return nil, fmt.Errorf("receiver projection unavailable")
	}
	current := info.TypeOf(expression)
	if current == nil || !types.Identical(current, selection.Recv()) {
		return nil, fmt.Errorf("receiver source type differs")
	}
	actualKey, err := encode(current)
	if err != nil {
		return nil, err
	}
	expected := signature.Recv().Type()
	receiverKey, err := encode(expected)
	if err != nil {
		return nil, err
	}
	certificate := &evaluationReceiverAdjustment{Kind: "GoReceiverAdjustment", Version: 1, ActualIndex: 0, ActualTypeKey: actualKey, ReceiverTypeKey: receiverKey, Passing: "value", Steps: []map[string]any{}}
	addressable := info.Types[expression].Addressable()
	appendStep := func(step map[string]any) error {
		if len(certificate.Steps) >= 8 {
			return fmt.Errorf("receiver path budget")
		}
		certificate.Steps = append(certificate.Steps, step)
		return nil
	}
	for _, ordinal := range selection.Index()[:len(selection.Index())-1] {
		if pointer, ok := types.Unalias(current).(*types.Pointer); ok {
			from, err := encode(current)
			if err != nil {
				return nil, err
			}
			to, err := encode(pointer.Elem())
			if err != nil {
				return nil, err
			}
			if err := appendStep(map[string]any{"kind": "deref", "fromTypeKey": from, "toTypeKey": to}); err != nil {
				return nil, err
			}
			current = pointer.Elem()
			addressable = true
			certificate.MayPanic = true
		}
		structure, ok := current.Underlying().(*types.Struct)
		if !ok || ordinal < 0 || ordinal >= structure.NumFields() {
			return nil, fmt.Errorf("receiver selected field differs")
		}
		field := structure.Field(ordinal)
		declaration, err := fieldDeclaration(current, ordinal, field)
		if err != nil {
			return nil, err
		}
		from, err := encode(current)
		if err != nil {
			return nil, err
		}
		to, err := encode(field.Type())
		if err != nil {
			return nil, err
		}
		if err := appendStep(map[string]any{"kind": "field", "fromTypeKey": from, "toTypeKey": to, "index": ordinal, "name": field.Name(), "embedded": true, "declaration": declaration}); err != nil {
			return nil, err
		}
		current = field.Type()
	}
	certificate.ProjectedTypeKey, err = encode(current)
	if err != nil {
		return nil, err
	}
	if !types.Identical(current, expected) {
		if pointer, ok := types.Unalias(expected).(*types.Pointer); ok && types.Identical(current, pointer.Elem()) && addressable {
			certificate.Passing = "implicit-address"
		} else if pointer, ok := types.Unalias(current).(*types.Pointer); ok && types.Identical(pointer.Elem(), expected) {
			certificate.Passing = "implicit-deref"
			certificate.MayPanic = true
		} else {
			return nil, fmt.Errorf("receiver final adaptation unavailable")
		}
	}
	return certificate, nil
}

// Implicit assignment into a declared callable result preserves nominal type
// identity; this certifies only a source-bound return slot, never dispatch.
func (c *evaluationContext) certifyCallableReturn(statement *ast.ReturnStmt, values []int, nodes []map[string]interface{}) {
	if c.typeKey == nil || c.signature == nil || len(statement.Results) != c.signature.Results().Len() || len(values) != len(statement.Results) {
		return
	}
	for position, expression := range statement.Results {
		if len(c.callableReturns) >= 256 {
			return
		}
		valueType := c.info.TypeOf(expression)
		resultType := c.signature.Results().At(position).Type()
		if valueType == nil || resultType == nil {
			continue
		}
		if _, ok := types.Unalias(valueType).(*types.Signature); !ok {
			continue
		}
		if _, ok := resultType.Underlying().(*types.Signature); !ok || !types.AssignableTo(valueType, resultType) || !types.Identical(valueType.Underlying(), resultType.Underlying()) {
			continue
		}
		valueKey, err := c.typeKey(valueType)
		if err != nil {
			continue
		}
		resultKey, err := c.typeKey(resultType)
		if err != nil {
			continue
		}
		signatureKey, err := c.typeKey(resultType.Underlying())
		if err != nil {
			continue
		}
		node := values[position]
		if node < 0 || node >= len(nodes) || nodes[node]["typeKey"] != valueKey {
			continue
		}
		slot := map[string]any{"source": c.span(statement), "resultIndex": position, "valueNode": node, "valueTypeKey": valueKey, "resultTypeKey": resultKey, "signatureTypeKey": signatureKey, "assignment": "identity"}
		if valueKey != resultKey {
			named, ok := types.Unalias(resultType).(*types.Named)
			if !ok || c.namedCallableProof == nil {
				continue
			}
			proof, err := c.namedCallableProof(named)
			if err != nil {
				continue
			}
			slot["named"] = proof
			slot["assignment"] = "assignable"
		}
		c.callableReturns = append(c.callableReturns, slot)
	}
}
