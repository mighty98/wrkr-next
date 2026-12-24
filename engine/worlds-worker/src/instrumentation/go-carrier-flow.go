package main

// This core consumes an existing typed AST. Expression effects, source-object
// identities and carrier paths come from the caller's shared typed evaluator;
// it neither parses source nor invents a second callee/purity analysis.
import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/token"
	"go/types"
	"sort"
	"strings"
)

const carrierFlowMaxBlocks = 256
const carrierFlowMaxOrigins = 64
const carrierFlowMaxSteps = 8
const carrierFlowMaxWork = 65536

type carrierFlowSource struct {
	Path        string `json:"path"`
	FileDigest  string `json:"fileDigest"`
	StartOffset int    `json:"startOffset"`
	EndOffset   int    `json:"endOffset"`
	StartLine   int    `json:"startLine"`
	EndLine     int    `json:"endLine"`
	StartColumn int    `json:"startColumn"`
	EndColumn   int    `json:"endColumn"`
}
type carrierFlowStep struct {
	Kind      string `json:"kind"`
	OwnerType string `json:"ownerType,omitempty"`
	Name      string `json:"name,omitempty"`
	Package   string `json:"package,omitempty"`
	Index     *int   `json:"index,omitempty"`
	Container string `json:"container,omitempty"`
}
type carrierFlowNativeCall struct {
	Function    *string           `json:"function"`
	Signature   string            `json:"signature"`
	ResultIndex int               `json:"resultIndex"`
	CallSource  carrierFlowSource `json:"callSource"`
	Unknowns    []string          `json:"unknowns"`
}
type carrierFlowTransferWitness struct {
	Kind       string `json:"kind"`
	Index      *int   `json:"index,omitempty"`
	Block      *int   `json:"block,omitempty"`
	Blocks     []int  `json:"blocks,omitempty"`
	BodyDigest string `json:"bodyDigest,omitempty"`
	Signature  string `json:"signature,omitempty"`
}
type carrierFlowQualifiedTransfer struct {
	Domain      string                     `json:"domain"`
	Authority   string                     `json:"authority"`
	Function    string                     `json:"function"`
	BodyDigest  string                     `json:"bodyDigest"`
	ResultIndex int                        `json:"resultIndex"`
	CallSource  carrierFlowSource          `json:"callSource"`
	Witness     carrierFlowTransferWitness `json:"transferWitness"`
}

// Compiler acquisition has no D/R registry yet. Native call identity is a
// dependency to resolve later, never a qualified alias-transfer certificate.
type carrierFlowCallOrigin struct {
	Kind     string                        `json:"kind"`
	Native   *carrierFlowNativeCall        `json:"native,omitempty"`
	Transfer *carrierFlowQualifiedTransfer `json:"transfer,omitempty"`
}
type carrierFlowOrigin struct {
	Role        string                 `json:"role,omitempty"` // Capability4 distinguishes value dependencies from storage carriers.
	Kind        string                 `json:"kind"`
	Root        string                 `json:"root"` // Exact typed object ID, never an identifier spelling.
	Type        string                 `json:"type"`
	Declaration carrierFlowSource      `json:"declaration"`
	Call        *carrierFlowCallOrigin `json:"call"`
	Steps       []carrierFlowStep      `json:"steps"`
	// A typed carrier premise, not inferred from merely containing a reference.
	CrossedReference bool `json:"crossedReference"`
}
type carrierFlowAggregate struct {
	Type      string                `json:"type"`
	Overrides []carrierFlowOverride `json:"overrides"`
}
type carrierFlowOverride struct {
	Path  []carrierFlowStep `json:"path"`
	Value carrierFlowValue  `json:"value"`
}
type carrierDispatchAlternative struct {
	Kind            string             `json:"kind"`
	Target          string             `json:"target,omitempty"`
	Signature       string             `json:"signature,omitempty"`
	Type            string             `json:"type,omitempty"`
	Slot            string             `json:"slot,omitempty"`
	Declaration     *carrierFlowSource `json:"declaration,omitempty"`
	Construction    carrierFlowSource  `json:"construction"`
	Receiver        *carrierFlowValue  `json:"receiver,omitempty"`
	ReceiverPassing string             `json:"receiverPassing,omitempty"`
	Payload         *carrierFlowValue  `json:"payload,omitempty"`
}
type carrierDispatchValue struct {
	Kind         string                       `json:"kind"`
	Alternatives []carrierDispatchAlternative `json:"alternatives"`
	NilPossible  bool                         `json:"nilPossible"`
	Unknowns     []string                     `json:"unknowns"`
}
type carrierFlowValue struct {
	Dispatch  *carrierDispatchValue `json:"dispatch,omitempty"`
	Aggregate *carrierFlowAggregate `json:"aggregate,omitempty"`
	Origins   []carrierFlowOrigin   `json:"origins"`
	Unknowns  []string              `json:"unknowns"`
}
type carrierFlowState map[string]carrierFlowValue

// Strong is allowed only for an exact unescaped local copied-value slot.
// Aliased locations and shared backing writes must be weak or unavailable.
type carrierFlowLocation struct {
	Slot   string
	Parent string
	Strong bool
	// Address is supplied by Locate at LHS evaluation time, before any RHS.
	// Nil is an explicit missing location premise, not disjoint storage.
	Address *carrierFlowValue
	Kind    string // direct, shared, or internal
	// For a shared location, the adapter must prove either no interfering
	// operand effects (stable) or an ordered address-producing call. Go's usual
	// order does not order bare local loads against all RHS calls. Otherwise
	// the address remains partial even though this core snapshots its buffer.
	Ordering string // stable, ordered-call, or unavailable
}
type carrierFlowPoint struct {
	Block int    `json:"block"`
	Phase string `json:"phase"`
}
type carrierFlowStoreLocation struct {
	Slot     string           `json:"slot"`
	Parent   string           `json:"parent"`
	Update   string           `json:"update"`
	Address  carrierFlowValue `json:"address"`
	Ordering string           `json:"ordering"`
}
type carrierFlowStore struct {
	Block           int                      `json:"block"`
	Kind            string                   `json:"kind"`
	Operation       string                   `json:"operation"`
	Before          carrierFlowPoint         `json:"before"`
	After           carrierFlowPoint         `json:"after"`
	LHS             carrierFlowSource        `json:"lhs"`
	RHS             []carrierFlowSource      `json:"rhs"`
	AssignmentIndex int                      `json:"assignmentIndex"`
	RHSIndex        int                      `json:"rhsIndex"`
	ResultIndex     int                      `json:"resultIndex"`
	Location        carrierFlowStoreLocation `json:"location"`
	Value           carrierFlowValue         `json:"value"`
}
type carrierFlowEdge struct {
	To   int    `json:"to"`
	Kind string `json:"kind"`
}
type carrierFlowBlock struct {
	ID                 int               `json:"id"`
	Kind               string            `json:"kind"`
	StartOffset        int               `json:"startOffset"`
	EndOffset          int               `json:"endOffset"`
	Edges              []carrierFlowEdge `json:"edges"`
	statement          ast.Stmt
	expression         ast.Expr
	rangeStatement     *ast.RangeStmt
	rangeSlot          string
	initializerTargets []ast.Expr
}
type carrierFlowUse struct {
	Phase       string            `json:"phase"`
	Source      carrierFlowSource `json:"source"`
	Block       int               `json:"block"`
	Slot        string            `json:"slot"`
	StartOffset int               `json:"startOffset"`
	EndOffset   int               `json:"endOffset"`
	Value       carrierFlowValue  `json:"value"`
}
type carrierFlowReturn struct {
	Block  int                `json:"block"`
	Values []carrierFlowValue `json:"values"`
}
type carrierFlowWork struct {
	Limit        int `json:"limit"`
	Construction int `json:"construction"`
	Transfer     int `json:"transfer"`
	Total        int `json:"total"`
}
type carrierFlowResult struct {
	Kind         string              `json:"kind"`
	Version      int                 `json:"version"`
	Scope        string              `json:"scope"`
	Owner        string              `json:"owner"`
	Path         string              `json:"path"`
	SourceDigest string              `json:"sourceDigest"`
	BodyDigest   string              `json:"bodyDigest"`
	Complete     bool                `json:"complete"`
	SolverStatus string              `json:"solverStatus"`
	Entry        int                 `json:"entry"`
	Blocks       []carrierFlowBlock  `json:"blocks"`
	Uses         []carrierFlowUse    `json:"uses"`
	Returns      []carrierFlowReturn `json:"returns"`
	Stores       []carrierFlowStore  `json:"stores"`
	Unknowns     []string            `json:"unknowns"`
	Work         carrierFlowWork     `json:"work"`
	// Immutable point states allow repeated consumers to query the one solution.
	// No AST traversal, type reconstruction or inference occurs during a query.
	finiteLoops []*carrierFlowFiniteLoop
	before      map[int]carrierFlowState
	after       map[int]carrierFlowState
}

// Optional source-proved finite expansion. Original AST nodes and positions are
// retained; only the CFG path and typed induction value are specialized.
type carrierFlowFiniteIteration struct {
	Value  int64
	Blocks []int
}
type carrierFlowFiniteLoop struct {
	Statement      *ast.ForStmt
	Variable       *types.Var
	Start          int64
	Count          int
	Iterations     []carrierFlowFiniteIteration
	FinalCondition int
	Init           int
}
type carrierFlowConfig struct {
	FiniteLoop                            func(*ast.ForStmt) *carrierFlowFiniteLoop
	Owner, Path, SourceDigest, BodyDigest string
	StrongSharedLocation                  func(carrierFlowLocation) bool
	AdditionalOrigin                      func(carrierFlowOrigin) bool
	Charge                                func()
	FileSet                               *token.FileSet
	Info                                  *types.Info
	Body                                  *ast.BlockStmt
	// Optional actual RHS entry. Targets are original declaration identifiers;
	// no synthetic function/body or source positions are constructed.
	InitializerExpression ast.Expr
	InitializerTargets    []ast.Expr
	Initial               carrierFlowState
	UpdateParent          func(*carrierFlowVisit, string, carrierFlowLocation, carrierFlowValue, carrierFlowValue) carrierFlowValue
	ParentAffected        func(*carrierFlowVisit, string, carrierFlowLocation) bool
	MergeDispatch         func(*carrierFlowSolver, []carrierFlowValue) *carrierDispatchValue
	Coerce                func(*carrierFlowVisit, ast.Expr, ast.Expr, carrierFlowValue) carrierFlowValue
	PreserveDispatch      func(string, string, carrierFlowValue) bool
	MergeAggregates       func(*carrierFlowSolver, []carrierFlowValue) *carrierFlowAggregate
	// A resident evaluator epoch counts operations that can interfere with
	// operand storage/location selection. Nil leaves ordering unavailable.
	Initialize   func(*carrierFlowVisit)
	AfterStore   func(*carrierFlowVisit, carrierFlowLocation, carrierFlowValue, ast.Expr)
	StoredValue  func(*carrierFlowVisit, carrierFlowLocation, carrierFlowValue, ast.Expr) carrierFlowValue
	OperandEpoch func(*carrierFlowVisit) int
	ResultCount  int
	// Optional remaining artifact allowance; zero preserves the standalone bound.
	WorkLimit int
	// Evaluate preserves the shared visitor's reads, effects, conditional and
	// unevaluated operands. It returns multiple values only for a typed tuple.
	// Every visit, path step and callee transfer must call visit.Charge().
	Evaluate func(visit *carrierFlowVisit, expression ast.Expr) []carrierFlowValue
	// Locate handles LHS operand calls in the Go usual order, before RHS calls.
	// This is not a total order for plain variable loads. If RHS effects may
	// mutate a shared address's roots, the adapter must leave Ordering unknown
	// (and account for alternative targets), unless the captured address itself
	// came from an earlier ordered call. See spec Assignments/Order_of_evaluation.
	Locate func(visit *carrierFlowVisit, expression ast.Expr) []carrierFlowLocation
	// EvaluateRange must apply Go range operand evaluation rules, including
	// constant-length array operands that are not evaluated. Missing authority
	// leaves an explicit frontier rather than inventing an executed read.
	EvaluateRange func(visit *carrierFlowVisit, statement *ast.RangeStmt) carrierFlowValue
	// RangeValues projects key/value from the already evaluated range operand.
	// It must never evaluate the range expression or invoke a callback again.
	RangeValues func(visit *carrierFlowVisit, statement *ast.RangeStmt, value carrierFlowValue) []carrierFlowValue
	// Unsupported statements are not skipped as pure. Existing facts retain
	// their effects; this callback can additionally invalidate affected slots.
	Unsupported func(visit *carrierFlowVisit, node ast.Node)
}
type carrierFlowLimit struct{ reason string }
type carrierFlowVisit struct {
	solver *carrierFlowSolver
	Block  int
	State  carrierFlowState
}
type carrierFlowSolver struct {
	config            carrierFlowConfig
	result            carrierFlowResult
	unknowns          map[string]bool
	uses              map[string]carrierFlowUse
	returns           map[int]carrierFlowReturn
	stores            map[string]carrierFlowStore
	building          bool
	parents           map[string]string
	constructionDepth int
}

func carrierFlowUnknown(reason string) carrierFlowValue {
	return carrierFlowValue{Origins: []carrierFlowOrigin{}, Unknowns: []string{reason}}
}
func carrierFlowStrings(values []string) []string {
	set := map[string]bool{}
	for _, v := range values {
		if v != "" {
			set[v] = true
		}
	}
	out := make([]string, 0, len(set))
	for v := range set {
		out = append(out, v)
	}
	sort.Strings(out)
	return out
}
func carrierFlowOriginKey(origin carrierFlowOrigin) string {
	raw, _ := json.Marshal(origin)
	return string(raw)
}
func carrierFlowValidSource(source carrierFlowSource) bool {
	return source.Path != "" && source.FileDigest != "" && source.StartOffset >= 0 && source.EndOffset > source.StartOffset && source.StartLine > 0 && source.EndLine >= source.StartLine && source.StartColumn > 0 && source.EndColumn > 0
}
func carrierFlowCopyInt(value *int) *int {
	if value == nil {
		return nil
	}
	copied := *value
	return &copied
}
func carrierFlowCopyCall(call *carrierFlowCallOrigin) (*carrierFlowCallOrigin, bool) {
	if call == nil {
		return nil, false
	}
	out := *call
	switch call.Kind {
	case "native-call":
		if call.Native == nil || call.Transfer != nil {
			return nil, false
		}
		native := *call.Native
		for _, reason := range native.Unknowns {
			if reason == "" {
				return nil, false
			}
		}
		if native.Signature == "" || native.ResultIndex < 0 || !carrierFlowValidSource(native.CallSource) || native.Function == nil && len(native.Unknowns) == 0 || native.Function != nil && *native.Function == "" {
			return nil, false
		}
		if native.Function != nil {
			name := *native.Function
			native.Function = &name
		}
		native.Unknowns = append([]string{}, native.Unknowns...)
		out.Native = &native
	case "qualified-transfer":
		if call.Transfer == nil || call.Native != nil {
			return nil, false
		}
		transfer := *call.Transfer
		if !((transfer.Domain == "repository" && transfer.Authority == "repository-effects") || (transfer.Domain == "dependency" && (transfer.Authority == "dependency-effects" || transfer.Authority == "repository-effects"))) || transfer.Function == "" || transfer.BodyDigest == "" || transfer.ResultIndex < 0 || !carrierFlowValidSource(transfer.CallSource) {
			return nil, false
		}
		witness := transfer.Witness
		if !(witness.Kind == "alias-index" && witness.Index != nil && *witness.Index >= 0 && witness.Block == nil || witness.Kind == "flow-return" && witness.Block != nil && *witness.Block >= 0 && witness.Index == nil || witness.Kind == "flow-returns" && len(witness.Blocks) > 0 && len(witness.Blocks) <= 256 && witness.Block == nil && witness.Index == nil && witness.BodyDigest != "" && witness.Signature != "") {
			return nil, false
		}
		if witness.Kind == "flow-returns" {
			prior := -1
			for _, block := range witness.Blocks {
				if block <= prior || block >= 256 {
					return nil, false
				}
				prior = block
			}
		}
		witness.Blocks = append([]int(nil), witness.Blocks...)
		witness.Index = carrierFlowCopyInt(witness.Index)
		witness.Block = carrierFlowCopyInt(witness.Block)
		transfer.Witness = witness
		out.Transfer = &transfer
	default:
		return nil, false
	}
	return &out, true
}
func (s *carrierFlowSolver) join(values ...carrierFlowValue) carrierFlowValue {
	out := carrierFlowValue{Origins: []carrierFlowOrigin{}, Unknowns: []string{}}
	origins := map[string]carrierFlowOrigin{}
	for _, value := range values {
		s.charge()
		for _, reason := range value.Unknowns {
			s.charge()
			out.Unknowns = append(out.Unknowns, reason)
		}
		for _, origin := range value.Origins {
			s.charge()
			if origin.Root == "" || origin.Type == "" || origin.Declaration.Path == "" || origin.Declaration.FileDigest == "" || origin.Declaration.StartOffset < 0 || origin.Declaration.EndOffset <= origin.Declaration.StartOffset || (origin.Kind != "package" && origin.Kind != "formal" && origin.Kind != "local" && origin.Kind != "call-result" && (s.config.AdditionalOrigin == nil || !s.config.AdditionalOrigin(origin))) {
				out.Unknowns = append(out.Unknowns, "carrier-origin-unavailable")
				continue
			}
			if len(origin.Steps) > carrierFlowMaxSteps {
				out.Unknowns = append(out.Unknowns, "carrier-path-budget")
				continue
			}
			if origin.Kind == "call-result" {
				call, valid := carrierFlowCopyCall(origin.Call)
				if !valid {
					out.Unknowns = append(out.Unknowns, "carrier-call-origin-unavailable")
					continue
				}
				origin.Call = call
				if call.Kind == "native-call" {
					out.Unknowns = append(out.Unknowns, "carrier-call-transfer-unavailable")
					out.Unknowns = append(out.Unknowns, call.Native.Unknowns...)
				}
			} else if origin.Call != nil {
				out.Unknowns = append(out.Unknowns, "carrier-call-origin-unavailable")
				continue
			}
			for range origin.Steps {
				s.charge()
			}
			origin.Steps = append([]carrierFlowStep{}, origin.Steps...)
			for i := range origin.Steps {
				origin.Steps[i].Index = carrierFlowCopyInt(origin.Steps[i].Index)
			}
			origins[carrierFlowOriginKey(origin)] = origin
		}
	}
	keys := make([]string, 0, len(origins))
	for key := range origins {
		keys = append(keys, key)
	}
	s.sortWork(len(keys))
	sort.Strings(keys)
	if len(keys) > carrierFlowMaxOrigins {
		keys = keys[:carrierFlowMaxOrigins]
		out.Unknowns = append(out.Unknowns, "carrier-origin-budget")
	}
	for _, key := range keys {
		out.Origins = append(out.Origins, origins[key])
	}
	s.sortWork(len(out.Unknowns))
	out.Unknowns = carrierFlowStrings(out.Unknowns)
	if s.config.MergeAggregates != nil {
		out.Aggregate = s.config.MergeAggregates(s, values)
		if out.Aggregate != nil {
			for _, patch := range out.Aggregate.Overrides {
				s.charge()
				out.Unknowns = append(out.Unknowns, patch.Value.Unknowns...)
			}
			s.sortWork(len(out.Unknowns))
			out.Unknowns = carrierFlowStrings(out.Unknowns)
		}
	}
	if s.config.MergeDispatch != nil {
		out.Dispatch = s.config.MergeDispatch(s, values)
	}
	return out
}

// Sorting work is conservatively charged before it runs; map iteration must
// not change either selected prefixes or point-state budget outcomes.
func (s *carrierFlowSolver) sortWork(n int) {
	levels := 0
	for width := n; width > 1; width = (width + 1) / 2 {
		levels++
	}
	for i := 0; i < n; i++ {
		for j := 0; j < levels; j++ {
			s.charge()
		}
	}
}
func (s *carrierFlowSolver) stateKeys(state carrierFlowState) []string {
	keys := make([]string, 0, len(state))
	for key := range state {
		s.charge()
		keys = append(keys, key)
	}
	s.sortWork(len(keys))
	sort.Strings(keys)
	return keys
}
func (s *carrierFlowSolver) clone(state carrierFlowState) carrierFlowState {
	out := carrierFlowState{}
	for _, slot := range s.stateKeys(state) {
		value := state[slot]
		s.charge()
		out[slot] = s.join(value)
	}
	return out
}
func (s *carrierFlowSolver) equal(a, b carrierFlowState) bool {
	if len(a) != len(b) {
		return false
	}
	for _, slot := range s.stateKeys(a) {
		av := a[slot]
		s.charge()
		bv, ok := b[slot]
		for range av.Unknowns {
			s.charge()
		}
		for range bv.Unknowns {
			s.charge()
		}
		if !ok || s.aggregateKey(av.Aggregate) != s.aggregateKey(bv.Aggregate) || s.dispatchKey(av.Dispatch) != s.dispatchKey(bv.Dispatch) || len(av.Origins) != len(bv.Origins) || strings.Join(av.Unknowns, "\x00") != strings.Join(bv.Unknowns, "\x00") {
			return false
		}
		for i := range av.Origins {
			s.charge()
			for range av.Origins[i].Steps {
				s.charge()
			}
			if carrierFlowOriginKey(av.Origins[i]) != carrierFlowOriginKey(bv.Origins[i]) {
				return false
			}
		}
	}
	return true
}
func (s *carrierFlowSolver) merge(a, b carrierFlowState) carrierFlowState {
	out := carrierFlowState{}
	for _, slot := range s.stateKeys(a) {
		value := a[slot]
		s.charge()
		if other, ok := b[slot]; ok {
			out[slot] = s.join(value, other)
		} else {
			out[slot] = s.join(value, carrierFlowUnknown("carrier-reaching-definition-unavailable"))
		}
	}
	for _, slot := range s.stateKeys(b) {
		value := b[slot]
		s.charge()
		if _, ok := a[slot]; !ok {
			out[slot] = s.join(value, carrierFlowUnknown("carrier-reaching-definition-unavailable"))
		}
	}
	return out
}
func (s *carrierFlowSolver) charge() {
	if s.config.Charge != nil {
		s.config.Charge()
	}
	if s.result.Work.Total >= s.result.Work.Limit {
		panic(carrierFlowLimit{"carrier-function-work-budget"})
	}
	s.result.Work.Total++
	if s.building {
		s.result.Work.Construction++
	} else {
		s.result.Work.Transfer++
	}
}
func (v *carrierFlowVisit) Charge()               { v.solver.charge() }
func (v *carrierFlowVisit) Unknown(reason string) { v.solver.unknowns[reason] = true }
func (v *carrierFlowVisit) Read(slot string, occurrence ast.Node) carrierFlowValue {
	value, ok := v.State[slot]
	if !ok {
		value = carrierFlowUnknown("carrier-reaching-definition-unavailable")
	}
	return v.ObserveRead(slot, occurrence, value)
}

// Derived inline projections are reads even when no independently written
// child slot is materialized. Record their value without changing entry state.
func (v *carrierFlowVisit) ObserveRead(slot string, occurrence ast.Node, value carrierFlowValue) carrierFlowValue {
	v.Charge()
	value = v.solver.join(value)
	start, end := v.solver.offsets(occurrence)
	key := fmt.Sprintf("%d:%d:%d:%s", v.Block, start, end, slot)
	v.solver.uses[key] = carrierFlowUse{Phase: "before-transfer", Source: v.solver.source(occurrence), Block: v.Block, Slot: slot, StartOffset: start, EndOffset: end, Value: value}
	return value
}
func (v *carrierFlowVisit) Store(location carrierFlowLocation, value carrierFlowValue) {
	v.Charge()
	if location.Slot == "" {
		v.Unknown("carrier-store-location-unavailable")
		return
	}
	v.register(location)
	value = v.solver.join(value)
	if location.Strong {
		for _, slot := range v.solver.stateKeys(v.State) {
			v.Charge()
			if slot != location.Slot && v.descendant(slot, location.Slot) {
				delete(v.State, slot)
			}
		}
	}
	for parent := v.solver.parents[location.Slot]; parent != ""; parent = v.solver.parents[parent] {
		v.Charge()
		if v.solver.config.ParentAffected != nil && !v.solver.config.ParentAffected(v, parent, location) {
			continue
		}
		prior, exists := v.State[parent]
		if !exists {
			prior = carrierFlowUnknown("carrier-reaching-definition-unavailable")
		}
		if v.solver.config.UpdateParent != nil {
			v.State[parent] = v.solver.config.UpdateParent(v, parent, location, prior, value)
		} else {
			v.State[parent] = carrierFlowUnknown("carrier-aggregate-partial-update")
		}
	}
	if !location.Strong {
		old, ok := v.State[location.Slot]
		if !ok {
			old = carrierFlowUnknown("carrier-prior-slot-unavailable")
		}
		value = v.solver.join(old, value)
	}
	v.State[location.Slot] = value
}
func (v *carrierFlowVisit) register(location carrierFlowLocation) {
	if location.Parent == "" {
		return
	}
	if prior, ok := v.solver.parents[location.Slot]; ok && prior != location.Parent {
		panic(carrierFlowLimit{"carrier-slot-parent-conflict"})
	}
	parent := location.Parent
	for depth := 0; parent != ""; depth++ {
		v.Charge()
		if parent == location.Slot || depth >= carrierFlowMaxSteps {
			panic(carrierFlowLimit{"carrier-slot-path-unavailable"})
		}
		parent = v.solver.parents[parent]
	}
	v.solver.parents[location.Slot] = location.Parent
}
func (v *carrierFlowVisit) descendant(slot, ancestor string) bool {
	for parent := v.solver.parents[slot]; parent != ""; parent = v.solver.parents[parent] {
		v.Charge()
		if parent == ancestor {
			return true
		}
	}
	return false
}
func (v *carrierFlowVisit) Havoc(reason string) {
	v.Unknown(reason)
	for _, slot := range v.solver.stateKeys(v.State) {
		value := v.State[slot]
		v.Charge()
		next := v.solver.join(value, carrierFlowUnknown(reason))
		if v.solver.config.PreserveDispatch != nil && v.solver.config.PreserveDispatch(slot, reason, value) {
			next.Dispatch = value.Dispatch
		}
		v.State[slot] = next
	}
}
func (s *carrierFlowSolver) source(node ast.Node) carrierFlowSource {
	if node == nil {
		return carrierFlowSource{}
	}
	start, end := s.config.FileSet.PositionFor(node.Pos(), false), s.config.FileSet.PositionFor(node.End(), false)
	return carrierFlowSource{s.config.Path, s.config.SourceDigest, start.Offset, end.Offset, start.Line, end.Line, start.Column, end.Column}
}
func (s *carrierFlowSolver) offsets(node ast.Node) (int, int) {
	if node == nil {
		return -1, -1
	}
	return s.config.FileSet.PositionFor(node.Pos(), false).Offset, s.config.FileSet.PositionFor(node.End(), false).Offset
}
func (s *carrierFlowSolver) block(kind string, node ast.Node, edges ...carrierFlowEdge) int {
	s.charge()
	if len(s.result.Blocks) >= carrierFlowMaxBlocks {
		panic(carrierFlowLimit{"carrier-cfg-block-budget"})
	}
	start, end := s.offsets(node)
	id := len(s.result.Blocks)
	s.result.Blocks = append(s.result.Blocks, carrierFlowBlock{ID: id, Kind: kind, StartOffset: start, EndOffset: end, Edges: append([]carrierFlowEdge{}, edges...)})
	return id
}
func (s *carrierFlowSolver) list(statements []ast.Stmt, next, breakTo, continueTo int) int {
	for i := len(statements) - 1; i >= 0; i-- {
		next = s.statement(statements[i], next, breakTo, continueTo)
	}
	return next
}
func (s *carrierFlowSolver) statement(statement ast.Stmt, next, breakTo, continueTo int) int {
	s.charge()
	s.constructionDepth++
	defer func() { s.constructionDepth-- }()
	if s.constructionDepth > carrierFlowMaxBlocks {
		panic(carrierFlowLimit{"carrier-cfg-depth-budget"})
	}
	edge := func(to int, kind string) carrierFlowEdge { return carrierFlowEdge{to, kind} }
	switch x := statement.(type) {
	case *ast.BlockStmt:
		return s.list(x.List, next, breakTo, continueTo)
	case *ast.IfStmt:
		yes := s.statement(x.Body, next, breakTo, continueTo)
		no := next
		if x.Else != nil {
			no = s.statement(x.Else, next, breakTo, continueTo)
		}
		id := s.block("condition", x.Cond, edge(yes, "true"), edge(no, "false"))
		s.result.Blocks[id].expression = x.Cond
		if x.Init != nil {
			return s.statement(x.Init, id, breakTo, continueTo)
		}
		return id
	case *ast.ForStmt:
		if s.config.FiniteLoop != nil {
			plan := s.config.FiniteLoop(x)
			if plan != nil {
				if plan.Statement != x || plan.Variable == nil || plan.Count < 0 || plan.Count > 32 || x.Init == nil || x.Cond == nil || x.Post == nil {
					panic(carrierFlowLimit{"carrier-finite-loop-witness-unavailable"})
				}
				end := s.block("condition", x.Cond, edge(next, "false"))
				s.result.Blocks[end].expression = x.Cond
				plan.FinalCondition = end
				continuation := end
				for n := plan.Count - 1; n >= 0; n-- {
					first := len(s.result.Blocks)
					post := s.statement(x.Post, continuation, next, continuation)
					body := s.statement(x.Body, post, next, post)
					condition := s.block("condition", x.Cond, edge(body, "true"))
					s.result.Blocks[condition].expression = x.Cond
					blocks := []int{}
					for b := first; b < len(s.result.Blocks); b++ {
						s.charge()
						blocks = append(blocks, b)
					}
					plan.Iterations = append([]carrierFlowFiniteIteration{{Value: plan.Start + int64(n), Blocks: blocks}}, plan.Iterations...)
					continuation = condition
				}
				plan.Init = s.statement(x.Init, continuation, breakTo, continueTo)
				s.result.finiteLoops = append(s.result.finiteLoops, plan)
				return plan.Init
			}
		}
		condition := s.block("condition", x)
		s.result.Blocks[condition].expression = x.Cond
		back := s.block("back-edge", x, edge(condition, "back"))
		post := back
		if x.Post != nil {
			post = s.statement(x.Post, back, next, back)
		}
		body := s.statement(x.Body, post, next, post)
		s.result.Blocks[condition].Edges = []carrierFlowEdge{edge(body, "true")}
		if x.Cond != nil {
			s.result.Blocks[condition].Edges = append(s.result.Blocks[condition].Edges, edge(next, "false"))
		}
		if x.Init != nil {
			return s.statement(x.Init, condition, breakTo, continueTo)
		}
		return condition
	case *ast.RangeStmt:
		typ := s.config.Info.TypeOf(x.X)
		if typ == nil {
			return s.unsupported(statement, next)
		}
		if pointer, ok := typ.Underlying().(*types.Pointer); ok {
			typ = pointer.Elem()
		}
		switch typ.Underlying().(type) {
		case *types.Array, *types.Slice:
		default:
			return s.unsupported(statement, next)
		}
		step := s.block("range-next", x)
		slot := fmt.Sprintf("$range:%d", step)
		back := s.block("back-edge", x, edge(step, "back"))
		body := s.statement(x.Body, back, next, back)
		bind := s.block("range-bind", x, edge(body, "normal"))
		s.result.Blocks[bind].rangeStatement = x
		s.result.Blocks[bind].rangeSlot = slot
		s.result.Blocks[step].Edges = []carrierFlowEdge{edge(bind, "true"), edge(next, "false")}
		init := s.block("range-init", x.X, edge(step, "normal"))
		s.result.Blocks[init].rangeStatement = x
		s.result.Blocks[init].expression = x.X
		s.result.Blocks[init].rangeSlot = slot
		return init
	case *ast.BranchStmt:
		if x.Label != nil {
			return s.unsupported(statement, next)
		}
		to := -1
		if x.Tok == token.BREAK {
			to = breakTo
		}
		if x.Tok == token.CONTINUE {
			to = continueTo
		}
		if to < 0 {
			return s.unsupported(statement, next)
		}
		return s.block("branch", x, edge(to, x.Tok.String()))
	case *ast.ReturnStmt:
		id := s.block("return", x)
		s.result.Blocks[id].statement = x
		return id
	case *ast.AssignStmt, *ast.DeclStmt, *ast.IncDecStmt, *ast.ExprStmt, *ast.EmptyStmt:
		id := s.block("statement", statement, edge(next, "normal"))
		s.result.Blocks[id].statement = statement
		return id
	default:
		return s.unsupported(statement, next)
	}
}
func (s *carrierFlowSolver) unsupported(statement ast.Stmt, next int) int {
	id := s.block("unsupported", statement, carrierFlowEdge{next, "unknown"})
	s.result.Blocks[id].statement = statement
	s.unknowns["carrier-control-unsupported"] = true
	return id
}
func (v *carrierFlowVisit) evaluate(expression ast.Expr) []carrierFlowValue {
	v.Charge()
	if v.solver.config.Evaluate == nil {
		v.Unknown("carrier-expression-evaluator-unavailable")
		return []carrierFlowValue{carrierFlowUnknown("carrier-expression-evaluator-unavailable")}
	}
	values := v.solver.config.Evaluate(v, expression)
	out := make([]carrierFlowValue, 0, len(values))
	for _, value := range values {
		v.Charge()
		out = append(out, v.solver.join(value))
	}
	return out
}
func (v *carrierFlowVisit) locate(expression ast.Expr) []carrierFlowLocation {
	v.Charge()
	if id, ok := expression.(*ast.Ident); ok && id.Name == "_" {
		return nil
	}
	if v.solver.config.Locate == nil {
		v.Unknown("carrier-location-evaluator-unavailable")
		return nil
	}
	locations := v.solver.config.Locate(v, expression)
	// Freeze each evaluated location now. A later RHS can mutate local headers
	// (or adapter-owned slices) without changing an already evaluated address.
	out := make([]carrierFlowLocation, len(locations))
	for i, location := range locations {
		v.Charge()
		address := carrierFlowUnknown("carrier-store-address-unavailable")
		if location.Address != nil {
			address = v.solver.join(*location.Address)
		}
		location.Address = &address
		if location.Kind != "direct" && location.Kind != "shared" && location.Kind != "internal" {
			location.Kind = "unavailable"
		}
		if location.Kind == "direct" || location.Kind == "internal" {
			location.Ordering = "direct-slot"
		} else if location.Ordering != "stable" && location.Ordering != "ordered-call" {
			location.Ordering = "unavailable"
		}
		if location.Kind == "shared" && location.Strong && (v.solver.config.StrongSharedLocation == nil || !v.solver.config.StrongSharedLocation(location)) {
			location.Strong = false
			address.Unknowns = carrierFlowStrings(append(address.Unknowns, "carrier-shared-strong-update-refused"))
		}
		out[i] = location
	}
	return out
}
func (v *carrierFlowVisit) sourceStore(location carrierFlowLocation, value carrierFlowValue, lhs ast.Expr, rhs []ast.Expr, assignmentIndex int, operation string) {
	v.Charge()
	if location.Kind == "direct" || location.Kind == "internal" {
		location.Ordering = "direct-slot"
	}
	address := carrierFlowUnknown("carrier-store-address-unavailable")
	if location.Address != nil {
		address = v.solver.join(*location.Address)
	}
	// Finalize the ordering premise only after the whole assignment's operands
	// have been evaluated. No prior address/value unknown is removed.
	if location.Kind != "direct" && location.Kind != "internal" && location.Ordering != "stable" && location.Ordering != "ordered-call" {
		location.Ordering = "unavailable"
		address = v.solver.join(address, carrierFlowUnknown("carrier-store-evaluation-order-unresolved"))
	}
	// An owned startup address still needs the complete operand-order premise.
	if location.Kind == "shared" && location.Ordering == "unavailable" {
		location.Strong = false
	}
	location.Address = &address
	update := "weak"
	if location.Strong {
		update = "strong-local"
		if location.Kind == "shared" {
			update = "strong-owned-startup"
		}
	}
	if location.Slot == "" {
		update = "unavailable"
	}
	// This is the proposed value, before weak update joins previous contents.
	// The point state separately describes the final abstract slot contents.
	value = v.solver.join(value)
	sources := make([]carrierFlowSource, 0, len(rhs))
	for _, expression := range rhs {
		v.Charge()
		sources = append(sources, v.solver.source(expression))
	}
	rhsIndex, resultIndex := -1, 0
	if len(rhs) == 1 {
		rhsIndex = 0
		resultIndex = assignmentIndex
	} else if assignmentIndex < len(rhs) {
		rhsIndex = assignmentIndex
	}
	if v.solver.config.Coerce != nil {
		var expression ast.Expr
		if rhsIndex >= 0 {
			expression = rhs[rhsIndex]
		}
		value = v.solver.config.Coerce(v, lhs, expression, value)
	}
	if v.solver.config.StoredValue != nil {
		value = v.solver.config.StoredValue(v, location, value, lhs)
	}
	store := carrierFlowStore{Block: v.Block, Kind: location.Kind, Operation: operation, Before: carrierFlowPoint{v.Block, "before"}, After: carrierFlowPoint{v.Block, "after"}, LHS: v.solver.source(lhs), RHS: sources, AssignmentIndex: assignmentIndex, RHSIndex: rhsIndex, ResultIndex: resultIndex, Location: carrierFlowStoreLocation{location.Slot, location.Parent, update, address, location.Ordering}, Value: value}
	key := fmt.Sprintf("%d:%d:%d:%d:%s:%s", v.Block, store.LHS.StartOffset, store.LHS.EndOffset, assignmentIndex, operation, location.Slot)
	v.solver.stores[key] = store
	v.Store(location, value)
	if v.solver.config.AfterStore != nil {
		v.solver.config.AfterStore(v, location, value, lhs)
	}
}
func (v *carrierFlowVisit) assign(lhs []ast.Expr, rhs []ast.Expr, compound bool) {
	startEpoch := 0
	if v.solver.config.OperandEpoch != nil {
		startEpoch = v.solver.config.OperandEpoch(v)
	}
	locations := make([][]carrierFlowLocation, len(lhs))
	for i, expression := range lhs {
		locations[i] = v.locate(expression)
		if len(locations[i]) == 0 {
			if id, ok := expression.(*ast.Ident); !ok || id.Name != "_" {
				locations[i] = []carrierFlowLocation{{Kind: "unavailable"}}
			}
		}
	}
	values := []carrierFlowValue{}
	for _, expression := range rhs {
		values = append(values, v.evaluate(expression)...)
	}
	if len(rhs) != 1 && len(rhs) != len(lhs) || len(values) != len(lhs) {
		v.Unknown("carrier-assignment-arity-unavailable")
		values = make([]carrierFlowValue, len(lhs))
		for i := range values {
			values[i] = carrierFlowUnknown("carrier-assignment-arity-unavailable")
		}
	}
	// Calls and channel receives use Go's usual ordering, but plain loads need
	// a whole-assignment noninterference premise. All addresses were captured
	// before any stores, including parallel local/header rebindings.
	stable := v.solver.config.OperandEpoch != nil && v.solver.config.OperandEpoch(v) == startEpoch
	for i, targets := range locations {
		for _, target := range targets {
			if stable && target.Kind == "shared" {
				target.Ordering = "stable"
			}
			value := values[i]
			if compound {
				value = v.solver.join(v.Read(target.Slot, lhs[i]), value, carrierFlowUnknown("carrier-compound-value-unmodeled"))
			}
			operation := "assignment"
			if compound {
				operation = "compound"
			}
			v.sourceStore(target, value, lhs[i], rhs, i, operation)
		}
	}
}
func (s *carrierFlowSolver) transfer(block carrierFlowBlock, state carrierFlowState) carrierFlowState {
	s.charge()
	v := &carrierFlowVisit{solver: s, Block: block.ID, State: s.clone(state)}
	switch block.Kind {
	case "initializer-rhs":
		if len(block.initializerTargets) == 0 {
			v.evaluate(block.expression)
		} else {
			v.assign(block.initializerTargets, []ast.Expr{block.expression}, false)
		}
	case "condition":
		if block.expression != nil {
			v.evaluate(block.expression)
		}
	case "range-init":
		value := carrierFlowUnknown("carrier-range-evaluation-unavailable")
		if s.config.EvaluateRange != nil {
			value = s.config.EvaluateRange(v, block.rangeStatement)
		} else {
			v.Unknown("carrier-range-evaluation-unavailable")
		}
		v.sourceStore(carrierFlowLocation{Slot: block.rangeSlot, Strong: true, Kind: "internal"}, value, block.rangeStatement.X, []ast.Expr{block.rangeStatement.X}, 0, "range-init")
	case "range-bind":
		x := block.rangeStatement
		value := v.Read(block.rangeSlot, x.X)
		values := []carrierFlowValue{}
		if s.config.RangeValues != nil {
			values = s.config.RangeValues(v, x, value)
		} else {
			v.Unknown("carrier-range-transfer-unavailable")
		}
		for i, lhs := range []ast.Expr{x.Key, x.Value} {
			if lhs == nil {
				continue
			}
			value := carrierFlowUnknown("carrier-range-transfer-unavailable")
			if i < len(values) {
				value = values[i]
			}
			for _, location := range v.locate(lhs) {
				v.sourceStore(location, value, lhs, []ast.Expr{x.X}, i, "range-bind")
			}
		}
	case "return":
		x := block.statement.(*ast.ReturnStmt)
		values := []carrierFlowValue{}
		for _, expr := range x.Results {
			values = append(values, v.evaluate(expr)...)
		}
		if len(x.Results) == 0 && s.config.ResultCount != 0 {
			v.Unknown("carrier-named-return-unmodeled")
			for i := 0; i < s.config.ResultCount; i++ {
				v.Charge()
				values = append(values, carrierFlowUnknown("carrier-named-return-unmodeled"))
			}
		}
		s.returns[block.ID] = carrierFlowReturn{block.ID, values}
	case "unsupported":
		if s.config.Unsupported != nil {
			s.config.Unsupported(v, block.statement)
		}
		v.Havoc("carrier-control-unsupported")
	case "statement":
		switch x := block.statement.(type) {
		case *ast.AssignStmt:
			v.assign(x.Lhs, x.Rhs, x.Tok != token.ASSIGN && x.Tok != token.DEFINE)
		case *ast.DeclStmt:
			declaration, ok := x.Decl.(*ast.GenDecl)
			if !ok {
				v.Havoc("carrier-declaration-unsupported")
				break
			}
			for _, spec := range declaration.Specs {
				value, ok := spec.(*ast.ValueSpec)
				if !ok {
					continue
				}
				lhs := make([]ast.Expr, len(value.Names))
				for i, name := range value.Names {
					lhs[i] = name
				}
				if len(value.Values) == 0 {
					for _, expr := range lhs {
						for _, location := range v.locate(expr) {
							v.sourceStore(location, carrierFlowValue{Origins: []carrierFlowOrigin{}, Unknowns: []string{}}, expr, nil, 0, "zero-declaration")
						}
					}
				} else {
					v.assign(lhs, value.Values, false)
				}
			}
		case *ast.IncDecStmt:
			for _, location := range v.locate(x.X) {
				value := s.join(v.Read(location.Slot, x.X), carrierFlowUnknown("carrier-compound-value-unmodeled"))
				v.sourceStore(location, value, x.X, nil, 0, "inc-dec")
			}
		case *ast.ExprStmt:
			v.evaluate(x.X)
		}
	}
	return v.State
}

// The returned point maps are complete only if SolverStatus=="fixed-point".
// Even then, unsupported effects, source origins and callee frontiers remain.
func analyzeGoCarrierFlow(config carrierFlowConfig) (result carrierFlowResult) {
	s := &carrierFlowSolver{config: config, building: true, unknowns: map[string]bool{}, uses: map[string]carrierFlowUse{}, returns: map[int]carrierFlowReturn{}, stores: map[string]carrierFlowStore{}, parents: map[string]string{}}
	s.result = carrierFlowResult{Kind: "GoCarrierFlow", Version: 1, Scope: "typed-intraprocedural-may-provenance-v1", Owner: config.Owner, Path: config.Path, SourceDigest: config.SourceDigest, BodyDigest: config.BodyDigest, Complete: false, SolverStatus: "unavailable", Entry: -1, Blocks: []carrierFlowBlock{}, Uses: []carrierFlowUse{}, Returns: []carrierFlowReturn{}, Stores: []carrierFlowStore{}, Unknowns: []string{}, Work: carrierFlowWork{Limit: carrierFlowMaxWork}, before: map[int]carrierFlowState{}, after: map[int]carrierFlowState{}}
	if config.WorkLimit > 0 && config.WorkLimit < s.result.Work.Limit {
		s.result.Work.Limit = config.WorkLimit
	}
	defer func() {
		if recovered := recover(); recovered != nil {
			if limit, ok := recovered.(carrierFlowLimit); ok {
				s.unknowns[limit.reason] = true
				s.result.SolverStatus = "unavailable"
				if strings.Contains(limit.reason, "budget") {
					s.result.SolverStatus = "budget-incomplete"
				}
			} else {
				panic(recovered)
			}
		}
		for reason := range s.unknowns {
			s.result.Unknowns = append(s.result.Unknowns, reason)
		}
		sort.Strings(s.result.Unknowns)
		keys := make([]string, 0, len(s.uses))
		for key := range s.uses {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		for _, key := range keys {
			s.result.Uses = append(s.result.Uses, s.uses[key])
		}
		ids := make([]int, 0, len(s.returns))
		for id := range s.returns {
			ids = append(ids, id)
		}
		sort.Ints(ids)
		for _, id := range ids {
			s.result.Returns = append(s.result.Returns, s.returns[id])
		}
		storeKeys := make([]string, 0, len(s.stores))
		for key := range s.stores {
			storeKeys = append(storeKeys, key)
		}
		sort.Strings(storeKeys)
		for _, key := range storeKeys {
			s.result.Stores = append(s.result.Stores, s.stores[key])
		}
		result = s.result
	}()
	if (config.Body == nil && config.InitializerExpression == nil) || config.Info == nil || config.FileSet == nil || config.Owner == "" || config.Path == "" || config.SourceDigest == "" || config.BodyDigest == "" {
		s.unknowns["carrier-source-context-unavailable"] = true
		return
	}
	var entry int
	if config.InitializerExpression != nil {
		exit := s.block("exit", config.InitializerExpression)
		entry = s.block("initializer-rhs", config.InitializerExpression, carrierFlowEdge{To: exit, Kind: "normal"})
		s.result.Blocks[entry].expression = config.InitializerExpression
		s.result.Blocks[entry].initializerTargets = config.InitializerTargets
	} else {
		exit := s.block("exit", config.Body)
		entry = s.list(config.Body.List, exit, -1, -1)
	}
	s.result.Entry = entry
	s.building = false
	s.result.before[entry] = s.clone(config.Initial)
	if config.Initialize != nil {
		config.Initialize(&carrierFlowVisit{solver: s, Block: entry, State: s.result.before[entry]})
	}
	queue := []int{entry}
	queued := map[int]bool{entry: true}
	for len(queue) > 0 {
		id := queue[0]
		queue = queue[1:]
		delete(queued, id)
		output := s.transfer(s.result.Blocks[id], s.result.before[id])
		previous, known := s.result.after[id]
		s.result.after[id] = output
		if known && s.equal(previous, output) {
			continue
		}
		for _, edge := range s.result.Blocks[id].Edges {
			s.charge()
			prior, seen := s.result.before[edge.To]
			incoming := s.clone(output)
			if seen {
				incoming = s.merge(prior, incoming)
			}
			if !seen || !s.equal(prior, incoming) {
				s.result.before[edge.To] = incoming
				if !queued[edge.To] {
					queue = append(queue, edge.To)
					queued[edge.To] = true
				}
			}
		}
	}
	s.result.SolverStatus = "fixed-point"
	return
}

// Aggregate equality is structural and bounded; nil is free so legacy meters
// retain their exact meaning when the optional capability is disabled.
func (s *carrierFlowSolver) aggregateKey(aggregate *carrierFlowAggregate) string {
	if aggregate == nil {
		return ""
	}
	if s.config.MergeDispatch != nil {
		carrierFlowWalkValue(carrierFlowValue{Aggregate: aggregate}, s.charge, func(carrierFlowValue) {})
	}
	count := 0
	var visit func(*carrierFlowAggregate, int)
	visit = func(a *carrierFlowAggregate, depth int) {
		if a == nil {
			return
		}
		s.charge()
		if depth > 8 {
			panic(carrierFlowLimit{"carrier-aggregate-depth-budget"})
		}
		for _, patch := range a.Overrides {
			s.charge()
			count++
			if count > 64 || len(patch.Path) == 0 || depth+len(patch.Path) > 9 {
				panic(carrierFlowLimit{"carrier-aggregate-budget"})
			}
			for range patch.Path {
				s.charge()
			}
			for _, origin := range patch.Value.Origins {
				s.charge()
				for range origin.Steps {
					s.charge()
				}
			}
			for range patch.Value.Unknowns {
				s.charge()
			}
			visit(patch.Value.Aggregate, depth+len(patch.Path))
		}
	}
	visit(aggregate, 1)
	raw, err := json.Marshal(aggregate)
	if err != nil {
		panic(carrierFlowLimit{"carrier-aggregate-unavailable"})
	}
	return string(raw)
}

// Every captured value participates in the same tree/depth allowance. Nil is
// free, preserving legacy meters and output when dispatch is disabled.
func (s *carrierFlowSolver) dispatchKey(dispatch *carrierDispatchValue) string {
	if dispatch == nil {
		return ""
	}
	carrierFlowWalkValue(carrierFlowValue{Dispatch: dispatch}, s.charge, func(carrierFlowValue) {})
	raw, err := json.Marshal(dispatch)
	if err != nil {
		panic(carrierFlowLimit{"carrier-dispatch-unavailable"})
	}
	return string(raw)
}

// A value tree has one shared bound across aggregate patches and all captured
// callable payloads. The root itself does not consume a child allowance.
func carrierFlowWalkValue(root carrierFlowValue, charge func(), observe func(carrierFlowValue)) {
	children := 0
	var visit func(carrierFlowValue, int)
	visit = func(value carrierFlowValue, depth int) {
		charge()
		if depth > 8 {
			panic(carrierFlowLimit{"carrier-dispatch-tree-budget"})
		}
		observe(value)
		for _, origin := range value.Origins {
			charge()
			for range origin.Steps {
				charge()
			}
		}
		for range value.Unknowns {
			charge()
		}
		child := func(value carrierFlowValue, next int) {
			children++
			if children > 64 {
				panic(carrierFlowLimit{"carrier-dispatch-tree-budget"})
			}
			visit(value, next)
		}
		if value.Aggregate != nil {
			for _, patch := range value.Aggregate.Overrides {
				charge()
				for range patch.Path {
					charge()
				}
				child(patch.Value, depth+len(patch.Path))
			}
		}
		if value.Dispatch != nil {
			for range value.Dispatch.Unknowns {
				charge()
			}
			for _, item := range value.Dispatch.Alternatives {
				charge()
				if item.Receiver != nil {
					child(*item.Receiver, depth+1)
				}
				if item.Payload != nil {
					child(*item.Payload, depth+1)
				}
			}
		}
	}
	visit(root, 0)
}
