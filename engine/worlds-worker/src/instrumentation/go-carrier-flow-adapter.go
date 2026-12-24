package main

// This adapter consumes resident typed declarations. It records carrier state;
// existing evaluation forests remain the authority for expression reads/effects.
import (
	"bytes"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/constant"
	"go/token"
	"go/types"
	"io"
	"os"
	"sort"
	"strings"
)

const carrierAdapterMaxSlots = 1024
const carrierAdapterMaxUnits = 256
const carrierAdapterMaxWork = 65536

type carrierAdapterSlot struct {
	ID          string                 `json:"id"`
	Object      map[string]interface{} `json:"object"`
	Declaration *evaluationDeclaration `json:"declaration"`
	Type        string                 `json:"type"`
	Storage     string                 `json:"storage"`
	Parent      *string                `json:"parent"`
	Steps       []carrierFlowStep      `json:"steps"`
	Unknowns    []string               `json:"unknowns"`
}
type carrierAdapterInput struct {
	Formal           map[string]interface{} `json:"formal"`
	Value            carrierFlowValue       `json:"value"`
	OriginCoverage   string                 `json:"originCoverage"`
	CoverageUnknowns []string               `json:"coverageUnknowns"`
}
type carrierReceiverExit struct {
	Block int              `json:"block"`
	Phase string           `json:"phase"`
	Value carrierFlowValue `json:"value"`
}
type carrierReceiverPoststate struct {
	Kind         string                `json:"kind"`
	Version      int                   `json:"version"`
	ReceiverSlot string                `json:"receiverSlot"`
	PointeeType  string                `json:"pointeeType"`
	Coverage     string                `json:"coverage"`
	Exits        []carrierReceiverExit `json:"exits"`
	Unknowns     []string              `json:"unknowns"`
}
type carrierReceiverLocation struct {
	Kind        string            `json:"kind"`
	Version     int               `json:"version"`
	Source      carrierFlowSource `json:"source"`
	Identifier  carrierFlowSource `json:"identifier"`
	Slot        string            `json:"slot"`
	Path        []carrierFlowStep `json:"path"`
	PointeeType string            `json:"pointeeType"`
	Adjustment  string            `json:"adjustment"`
	Before      carrierFlowValue  `json:"before"`
	Coverage    string            `json:"coverage"`
	Unknowns    []string          `json:"unknowns"`
}
type carrierReceiverTransfer struct {
	Kind              string            `json:"kind"`
	Version           int               `json:"version"`
	Target            map[string]string `json:"target"`
	DeclarationDigest string            `json:"declarationDigest"`
	BodyDigest        string            `json:"bodyDigest"`
	Signature         string            `json:"signature"`
	Exits             []int             `json:"exits"`
}
type carrierDispatchInput struct {
	Formal map[string]interface{} `json:"formal"`
	Value  carrierFlowValue       `json:"value"`
}
type carrierDispatchTarget struct {
	Target          string                 `json:"target"`
	Signature       string                 `json:"signature"`
	Declaration     *carrierFlowSource     `json:"declaration"`
	Construction    carrierFlowSource      `json:"construction"`
	ReceiverPassing string                 `json:"receiverPassing"`
	Inputs          []carrierDispatchInput `json:"inputs"`
}
type carrierDispatchCall struct {
	Value        carrierFlowValue        `json:"value"`
	Kind         string                  `json:"kind"`
	Coverage     string                  `json:"coverage"`
	NilPossible  bool                    `json:"nilPossible"`
	Unknowns     []string                `json:"unknowns"`
	Alternatives []carrierDispatchTarget `json:"alternatives"`
}
type carrierDispatchApplication struct {
	Target            map[string]string            `json:"target"`
	DeclarationDigest string                       `json:"declarationDigest"`
	BodyDigest        string                       `json:"bodyDigest"`
	Signature         string                       `json:"signature"`
	Calls             []carrierDispatchAppliedCall `json:"calls"`
}
type carrierDispatchAppliedCall struct {
	Block    int                  `json:"block"`
	Source   carrierFlowSource    `json:"source"`
	Dispatch *carrierDispatchCall `json:"dispatch"`
}
type carrierAdapterCall struct {
	EffectTransfer           *carrierEffectTransfer      `json:"-"`
	ReceiverDispatchTransfer *carrierReceiverTransfer    `json:"-"`
	DispatchApplication      *carrierDispatchApplication `json:"-"`
	Dispatch                 *carrierDispatchCall        `json:"-"`
	ReceiverLocation         *carrierReceiverLocation    `json:"-"`
	ReceiverTransfer         *carrierReceiverTransfer    `json:"-"`
	capabilityVersion        int
	Block                    int                   `json:"block"`
	Phase                    string                `json:"phase"`
	Source                   carrierFlowSource     `json:"source"`
	Target                   *string               `json:"target"`
	Signature                string                `json:"signature"`
	ReceiverPassing          string                `json:"receiverPassing"`
	Inputs                   []carrierAdapterInput `json:"inputs"`
	Unknowns                 []string              `json:"unknowns"`
}

// A source-bound effect summary can justify preserving caller state across a
// call. This is deliberately narrower than a return-value or control proof.
type carrierEffectTransfer struct {
	Kind              string            `json:"kind"`
	Version           int               `json:"version"`
	Target            map[string]string `json:"target"`
	DeclarationDigest string            `json:"declarationDigest"`
	NonlocalState     string            `json:"nonlocalState"`
}
type carrierAdapterUnit struct {
	ReceiverDispatchPoststate *carrierReceiverPoststate `json:"-"`
	ReceiverPoststate         *carrierReceiverPoststate `json:"-"`
	capabilityVersion         int
	Owner                     string               `json:"owner"`
	Ref                       interface{}          `json:"ref"`
	Path                      string               `json:"path"`
	FileDigest                string               `json:"fileDigest"`
	Declaration               evaluationRange      `json:"declaration"`
	DeclarationDigest         string               `json:"declarationDigest"`
	Body                      evaluationRange      `json:"body"`
	BodyDigest                string               `json:"bodyDigest"`
	EntryID                   *string              `json:"entryId"`
	Signature                 string               `json:"signature"`
	ReceiverType              *string              `json:"receiverType"`
	ParameterTypes            []string             `json:"parameterTypes"`
	ResultTypes               []string             `json:"resultTypes"`
	Slots                     []carrierAdapterSlot `json:"slots"`
	CallInputs                []carrierAdapterCall `json:"callInputs"`
	Flow                      carrierFlowResult    `json:"flow"`
}

func (c carrierAdapterCall) MarshalJSON() ([]byte, error) {
	type wire carrierAdapterCall
	if c.capabilityVersion >= 8 {
		return json.Marshal(struct {
			wire
			ReceiverLocation         *carrierReceiverLocation    `json:"receiverLocation"`
			ReceiverTransfer         *carrierReceiverTransfer    `json:"receiverTransfer"`
			Dispatch                 *carrierDispatchCall        `json:"dispatch"`
			ReceiverDispatchTransfer *carrierReceiverTransfer    `json:"receiverDispatchTransfer"`
			DispatchApplication      *carrierDispatchApplication `json:"dispatchApplication"`
			EffectTransfer           *carrierEffectTransfer      `json:"effectTransfer"`
		}{wire(c), c.ReceiverLocation, c.ReceiverTransfer, c.Dispatch, c.ReceiverDispatchTransfer, c.DispatchApplication, c.EffectTransfer})
	}
	if c.capabilityVersion >= 7 {
		return json.Marshal(struct {
			wire
			ReceiverLocation         *carrierReceiverLocation    `json:"receiverLocation"`
			ReceiverTransfer         *carrierReceiverTransfer    `json:"receiverTransfer"`
			Dispatch                 *carrierDispatchCall        `json:"dispatch"`
			ReceiverDispatchTransfer *carrierReceiverTransfer    `json:"receiverDispatchTransfer"`
			DispatchApplication      *carrierDispatchApplication `json:"dispatchApplication"`
		}{wire(c), c.ReceiverLocation, c.ReceiverTransfer, c.Dispatch, c.ReceiverDispatchTransfer, c.DispatchApplication})
	}
	if c.capabilityVersion < 6 {
		return json.Marshal(wire(c))
	}
	return json.Marshal(struct {
		wire
		ReceiverLocation *carrierReceiverLocation `json:"receiverLocation"`
		ReceiverTransfer *carrierReceiverTransfer `json:"receiverTransfer"`
	}{wire(c), c.ReceiverLocation, c.ReceiverTransfer})
}
func (u carrierAdapterUnit) MarshalJSON() ([]byte, error) {
	type wire carrierAdapterUnit
	if u.capabilityVersion >= 7 {
		return json.Marshal(struct {
			wire
			ReceiverPoststate         *carrierReceiverPoststate `json:"receiverPoststate"`
			ReceiverDispatchPoststate *carrierReceiverPoststate `json:"receiverDispatchPoststate"`
		}{wire(u), u.ReceiverPoststate, u.ReceiverDispatchPoststate})
	}
	if u.capabilityVersion < 6 {
		return json.Marshal(wire(u))
	}
	return json.Marshal(struct {
		wire
		ReceiverPoststate *carrierReceiverPoststate `json:"receiverPoststate"`
	}{wire(u), u.ReceiverPoststate})
}

type carrierAdapterWork struct {
	Preparation  int  `json:"preparation"`
	Construction int  `json:"construction"`
	Transfer     int  `json:"transfer"`
	Total        int  `json:"total"`
	Exhausted    bool `json:"exhausted"`
}
type carrierAdapterOmission struct {
	Owner  string      `json:"owner"`
	Ref    interface{} `json:"ref"`
	Reason string      `json:"reason"`
}
type carrierAdapterCapability struct {
	Kind                  string                   `json:"kind"`
	Version               int                      `json:"version"`
	Scope                 string                   `json:"scope"`
	PolicyDigest          string                   `json:"policyDigest"`
	Limits                map[string]int           `json:"limits"`
	Units                 []*carrierAdapterUnit    `json:"units"`
	RequestedUnitCount    int                      `json:"requestedUnitCount"`
	AnalyzedUnitCount     int                      `json:"analyzedUnitCount"`
	OmittedUnitCount      int                      `json:"omittedUnitCount"`
	OmittedUnits          []carrierAdapterOmission `json:"omittedUnits"`
	OmittedUnitsTruncated bool                     `json:"omittedUnitsTruncated"`
	Work                  carrierAdapterWork       `json:"work"`
	dispatchTypes         map[string]types.Type
	dispatchFunctions     map[string]*types.Signature
	registry              map[string]map[string]interface{}
	authority             string
	cache                 map[string]*carrierAdapterUnit
	pending               map[string]carrierAdapterPending
	resolved              map[string]*carrierAdapterUnit
	dependencies          map[string]map[string]bool
	cycles                map[string]bool
	returnDepth           map[string]int
	// Analysis cannot spend the work needed to deliver already admitted units.
	// Reservations are not visits; final selection charges only actual work.
	fitReserved int
	demand      *carrierDemandState
}

func carrierAdapterPolicy(helper string) string {
	value, present := os.LookupEnv("PW_GO_CARRIER_FLOW_SOURCES")
	if !present {
		return ""
	}
	var paths []string
	if len(value) > 16384 || json.Unmarshal([]byte(value), &paths) != nil || len(paths) != 2 {
		panic("carrier policy requires two explicit source paths")
	}
	if len(helper) != 71 || !strings.HasPrefix(helper, "sha256:") {
		panic("carrier policy requires evaluation helper policy")
	}
	frame := "go-carrier-flow-policy-v1\x00"
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		if err != nil {
			panic(err)
		}
		d := evaluationDigest(raw)
		frame += fmt.Sprintf("%d:%s", len(d), d)
	}
	frame += fmt.Sprintf("%d:%s", len(helper), helper)
	return evaluationDigest([]byte(frame))
}
func newCarrierAdapterCapability(policy string, functions bool) *carrierAdapterCapability {
	if policy == "" {
		return nil
	}
	bytes := 2097152
	if functions {
		bytes = 1048576
	}
	cap := &carrierAdapterCapability{Kind: "GoCarrierFlowProvenance", Version: 4, Scope: "typed-resident-carrier-flow-v1", PolicyDigest: policy, Limits: map[string]int{"maxUnits": 256, "maxSlots": 1024, "maxStringBytes": 2048, "maxBlocks": 256, "maxOrigins": 64, "maxSteps": 8, "maxFunctionWork": 65536, "maxArtifactWork": 65536, "maxOmittedUnits": 256, "maxBytes": bytes}, Units: []*carrierAdapterUnit{}, OmittedUnits: []carrierAdapterOmission{}, cache: map[string]*carrierAdapterUnit{}, pending: map[string]carrierAdapterPending{}, resolved: map[string]*carrierAdapterUnit{}, dependencies: map[string]map[string]bool{}, cycles: map[string]bool{}, returnDepth: map[string]int{}}
	if flag := os.Getenv("PW_GO_CARRIER_FLOW_AGGREGATES"); flag != "" {
		if flag != "1" {
			panic("unsupported carrier aggregate capability")
		}
		cap.Version = 5
		cap.Limits["maxAggregateDepth"] = 8
		cap.Limits["maxAggregateOverrides"] = 64
	}
	if flag := os.Getenv("PW_GO_CARRIER_FLOW_RECEIVER_POSTSTATE"); flag != "" {
		if flag != "1" || cap.Version != 5 {
			panic("receiver poststate requires aggregate capability")
		}
		cap.Version = 6
	}
	if flag := os.Getenv("PW_GO_CARRIER_FLOW_DISPATCH"); flag != "" {
		if flag != "1" || cap.Version != 6 {
			panic("dispatch requires receiver poststate capability")
		}
		cap.Version = 7
		cap.Limits["maxDispatchAlternatives"] = 16
		cap.dispatchTypes = map[string]types.Type{}
		cap.dispatchFunctions = map[string]*types.Signature{}
	}
	if flag := os.Getenv("PW_GO_CARRIER_FLOW_NO_WRITE_EFFECTS"); flag != "" {
		if flag != "1" || cap.Version != 7 {
			panic("no-write effect transfer requires dispatch capability")
		}
		cap.Version = 8
	}
	cap.demand = readCarrierDemand()
	return cap
}
func (cap *carrierAdapterCapability) omit(owner string, ref interface{}, reason string) {
	if cap.demand != nil {
		status := "analyzed-unsupported"
		if strings.Contains(reason, "budget") {
			status = "budget-unattempted"
		}
		if strings.Contains(reason, "prerequisite") || strings.Contains(reason, "signature") || strings.Contains(reason, "source") {
			status = "prerequisite-unavailable"
		}
		cap.demandResult(owner, status, reason)
	}
	cap.OmittedUnitCount++
	if len(cap.OmittedUnits) < 256 && len(owner) <= 2048 {
		cap.OmittedUnits = append(cap.OmittedUnits, carrierAdapterOmission{owner, ref, reason})
	} else {
		cap.OmittedUnitsTruncated = true
	}
}
func carrierAdapterSource(c *evaluationContext, n ast.Node) carrierFlowSource {
	s := c.span(n)
	return carrierFlowSource{c.path, c.fileDigest, s.StartOffset, s.EndOffset, s.StartLine, s.EndLine, s.StartColumn, s.EndColumn}
}
func carrierAdapterDeclaration(d *evaluationDeclaration) carrierFlowSource {
	s := d.Source
	return carrierFlowSource{d.Path, d.FileDigest, s.StartOffset, s.EndOffset, s.StartLine, s.EndLine, s.StartColumn, s.EndColumn}
}

type carrierResidentAdapter struct {
	c              *evaluationContext
	cap            *carrierAdapterCapability
	unit           *carrierAdapterUnit
	slots          map[string]carrierAdapterSlot
	objects        map[types.Object]string
	rootObjects    map[string]types.Object
	aggregateTypes map[string]types.Type
	escaped        map[types.Object]bool
	calls          map[string]carrierAdapterCall
	// Initialization uses the same resident evaluator with an explicit ordered
	// storage context. Nil hooks preserve ordinary function analysis exactly.
	valueOverride    func(*carrierFlowVisit, ast.Expr) ([]carrierFlowValue, bool)
	locationOverride func(*carrierFlowVisit, ast.Expr) ([]carrierFlowLocation, bool)
	depth            int
	pathDepth        int
	operandEffects   int
	receiverObject   *types.Var
	receiverType     types.Type
	receiverState    string
	receiverReasons  []string
	directReceivers  map[*ast.SelectorExpr]bool
}

func (a *carrierResidentAdapter) preparation() {
	if a.cap.availableWork() <= 0 {
		a.cap.Work.Exhausted = true
		panic(carrierFlowLimit{"carrier-artifact-work-budget"})
	}
	a.cap.Work.Preparation++
	a.cap.Work.Total++
}
func (a *carrierResidentAdapter) rootSlot(obj types.Object) string {
	if obj != nil && (obj.Name() == "_" || obj.Name() == "") {
		return ""
	}
	if obj != nil && !a.c.ownsObject(obj) {
		return ""
	}
	if obj == nil {
		return ""
	}
	if id, ok := a.objects[obj]; ok {
		return id
	}
	if len(a.slots) >= carrierAdapterMaxSlots {
		panic(carrierFlowLimit{"carrier-slot-budget"})
	}
	id := evaluationObjectID(a.c, obj)
	if len(id) > 2048 {
		panic(carrierFlowLimit{"carrier-string-budget"})
	}
	unknown := []string{}
	descriptor := a.c.object(obj)
	if !a.c.ownsObject(obj) {
		unknown = append(unknown, "carrier-captured-object-unavailable")
	}
	declaration := a.c.declaration(obj)
	if declaration == nil {
		unknown = append(unknown, "carrier-declaration-unavailable")
	}
	typ := evaluationType(obj.Type())
	if typ == "unknown" {
		unknown = append(unknown, "carrier-type-unavailable")
	}
	a.slots[id] = carrierAdapterSlot{id, descriptor, declaration, typ, evaluationStorage(obj.Type(), 0), nil, []carrierFlowStep{}, unknown}
	a.objects[obj] = id
	if a.rootObjects == nil {
		a.rootObjects = map[string]types.Object{}
	}
	a.rootObjects[id] = obj
	return id
}
func (a *carrierResidentAdapter) origin(obj types.Object) carrierFlowValue {
	id := a.rootSlot(obj)
	if id == "" {
		return carrierFlowUnknown("carrier-captured-or-unbound-object")
	}
	s := a.slots[id]
	if s.Declaration == nil || len(s.Unknowns) > 0 {
		return carrierFlowValue{Origins: []carrierFlowOrigin{}, Unknowns: append([]string{}, s.Unknowns...)}
	}
	kind, _ := s.Object["kind"].(string)
	return carrierFlowValue{Origins: []carrierFlowOrigin{{Role: "carrier", Kind: kind, Root: id, Type: s.Type, Declaration: carrierAdapterDeclaration(s.Declaration), Steps: []carrierFlowStep{}, CrossedReference: false}}, Unknowns: []string{}}
}
func (a *carrierResidentAdapter) operandEpoch(v *carrierFlowVisit) int {
	v.Charge()
	return a.operandEffects
}

func (a *carrierResidentAdapter) valueDependencies(v *carrierFlowVisit, value carrierFlowValue) carrierFlowValue {
	value = v.solver.join(value)
	for i := range value.Origins {
		v.Charge()
		value.Origins[i].Role = "value-dependency"
		value.Origins[i].CrossedReference = false
	}
	if value.Aggregate != nil {
		for i := range value.Aggregate.Overrides {
			v.Charge()
			value.Aggregate.Overrides[i].Value = a.valueDependencies(v, value.Aggregate.Overrides[i].Value)
		}
	}
	return v.solver.join(value)
}
func (a *carrierResidentAdapter) updateParent(v *carrierFlowVisit, parent string, location carrierFlowLocation, prior, written carrierFlowValue) carrierFlowValue {
	v.Charge()
	child, childKnown := a.slots[location.Slot]
	ancestor, parentKnown := a.slots[parent]
	if a.cap.Version >= 5 && location.Strong && childKnown && parentKnown && len(child.Unknowns) == 0 && len(ancestor.Unknowns) == 0 && len(child.Steps) > len(ancestor.Steps) {
		typ := a.slotType(v, ancestor)
		if typ != nil {
			if _, exists := v.State[parent]; !exists {
				id, _ := ancestor.Object["id"].(string)
				if base, ok := v.State[id]; ok {
					object := a.rootObjects[id]
					if object != nil {
						prior = a.projectRegion(v.solver, base, ancestor.Steps, object.Type())
					}
				}
			}
			return a.patchRegion(v.solver, prior, typ, child.Steps[len(ancestor.Steps):], written)
		}
	}
	if !location.Strong || !childKnown || !parentKnown || child.Storage != "value-only" || ancestor.Storage == "unknown" {
		return carrierFlowUnknown("carrier-aggregate-partial-update")
	}
	// Scalar/value-array updates do not change reference-bearing siblings. The
	// RHS is a dependency, never a new carrier of the containing aggregate.
	written = a.valueDependencies(v, written)
	if ancestor.Storage == "value-only" {
		prior = a.valueDependencies(v, prior)
	}
	return v.solver.join(prior, written)
}

// A backing/pointee write does not replace the inline header/pointer used to
// reach it. Preserve only nonescaped local/formal storage before the first
// reference boundary. Storage beyond that boundary may alias the destination;
// package roots and escaped locals may even point back into their own header.
func (a *carrierResidentAdapter) parentAffected(v *carrierFlowVisit, parent string, location carrierFlowLocation) bool {
	v.Charge()
	child, childKnown := a.slots[location.Slot]
	ancestor, parentKnown := a.slots[parent]
	if location.Kind != "shared" || !childKnown || !parentKnown || len(child.Unknowns) != 0 || len(ancestor.Unknowns) != 0 || len(ancestor.Steps) >= len(child.Steps) {
		return true
	}
	kind, _ := ancestor.Object["kind"].(string)
	id, _ := ancestor.Object["id"].(string)
	object := a.rootObjects[id]
	if (kind != "local" && kind != "formal") || object == nil || a.escaped[object] {
		return true
	}
	for index, step := range child.Steps {
		v.Charge()
		if step.Kind == "deref" || (step.Kind == "element" && (step.Container == "slice" || step.Container == "map")) {
			return len(ancestor.Steps) > index
		}
	}
	return true
}
func (a *carrierResidentAdapter) values(v *carrierFlowVisit, e ast.Expr) (results []carrierFlowValue) {
	defer func() {
		if e == nil {
			return
		}
		typ := a.c.info.TypeOf(e)
		for i := range results {
			resultType := typ
			if tuple, ok := typ.(*types.Tuple); ok {
				if i >= tuple.Len() {
					continue
				}
				resultType = tuple.At(i).Type()
			}
			if results[i].Aggregate != nil && results[i].Aggregate.Type != evaluationType(resultType) {
				results[i] = a.aggregateUnavailable(v.solver, results[i], "carrier-aggregate-context-unavailable")
			}
			if evaluationStorage(resultType, 0) == "value-only" {
				results[i] = a.valueDependencies(v, results[i])
			}
		}
	}()
	v.Charge()
	a.depth++
	defer func() { a.depth-- }()
	if a.depth > 64 {
		panic(carrierFlowLimit{"carrier-expression-depth-budget"})
	}
	if e == nil {
		return []carrierFlowValue{carrierFlowUnknown("carrier-expression-unavailable")}
	}
	if tv := a.c.info.Types[e]; tv.IsType() {
		return []carrierFlowValue{carrierFlowUnknown("carrier-type-not-value")}
	}
	if a.valueOverride != nil {
		if value, handled := a.valueOverride(v, e); handled {
			return value
		}
	}
	if tv := a.c.info.Types[e]; tv.Value != nil {
		return []carrierFlowValue{{Origins: []carrierFlowOrigin{}, Unknowns: []string{}}}
	}
	switch x := evaluationUnparen(e).(type) {
	case *ast.Ident:
		obj := a.c.info.ObjectOf(x)
		if a.cap.Version >= 7 {
			if fn, ok := obj.(*types.Func); ok {
				return []carrierFlowValue{a.functionValue(v, fn, x, nil, "none")}
			}
			if obj == types.Universe.Lookup("nil") {
				return []carrierFlowValue{carrierFlowValue{Origins: []carrierFlowOrigin{}, Unknowns: []string{}, Dispatch: &carrierDispatchValue{Kind: "function", Alternatives: []carrierDispatchAlternative{}, NilPossible: true, Unknowns: []string{}}}}
			}
		}
		if _, ok := obj.(*types.Var); !ok {
			return []carrierFlowValue{carrierFlowUnknown("carrier-nonvariable-value")}
		}
		id := a.rootSlot(obj)
		if id == "" {
			return []carrierFlowValue{carrierFlowUnknown("carrier-captured-or-unbound-object")}
		}
		if a.c.ownsObject(obj) {
			if _, ok := v.State[id]; ok {
				read := v.Read(id, x)
				if a.cap.Version >= 7 && a.escaped[obj] && read.Dispatch != nil {
					read = v.solver.join(read)
					read.Dispatch.Unknowns = carrierFlowStrings(append(read.Dispatch.Unknowns, "dispatch-escaped-value-unavailable"))
				}
				return []carrierFlowValue{read}
			}
		}
		value := a.origin(obj)
		v.State[id] = value
		return []carrierFlowValue{v.Read(id, x)}
	case *ast.SelectorExpr:
		if evaluationSelection(a.c.info, x) == nil {
			return a.values(v, x.Sel)
		}
		base := a.one(v, x.X)
		if a.cap.Version >= 7 {
			if selection := evaluationSelection(a.c.info, x); selection != nil && selection.Kind() == types.MethodVal {
				if fn, ok := selection.Obj().(*types.Func); ok {
					passing := "value"
					sig, _ := fn.Type().(*types.Signature)
					if sig == nil || sig.Recv() == nil || !types.Identical(sig.Recv().Type(), a.c.info.TypeOf(x.X)) {
						passing = "unavailable"
					}
					return []carrierFlowValue{a.functionValue(v, fn, x, &base, passing)}
				}
			}
		}
		return []carrierFlowValue{a.project(v, e, base, true)}
	case *ast.IndexExpr:
		base := a.one(v, x.X)
		a.one(v, x.Index)
		return []carrierFlowValue{a.project(v, e, base, true)}
	case *ast.StarExpr:
		base := a.one(v, x.X)
		return []carrierFlowValue{a.project(v, e, base, true)}
	case *ast.SliceExpr:
		base := a.one(v, x.X)
		for _, operand := range []ast.Expr{x.Low, x.High, x.Max} {
			if operand != nil {
				a.one(v, operand)
			}
		}
		// Slice headers preserve their base provenance; slicing an array exposes its storage.
		if _, ok := a.c.info.TypeOf(x.X).Underlying().(*types.Array); ok {
			base.Unknowns = append(base.Unknowns, "carrier-array-address-exposure")
		}
		return []carrierFlowValue{base}
	case *ast.UnaryExpr:
		value := a.one(v, x.X)
		if x.Op == token.AND {
			v.Havoc("carrier-address-escape")
			value.Unknowns = append(value.Unknowns, "carrier-address-origin-unavailable")
		}
		if x.Op == token.ARROW {
			a.operandEffects++
			v.Havoc("carrier-channel-transfer-unavailable")
			value = carrierFlowUnknown("carrier-channel-transfer-unavailable")
		}
		return []carrierFlowValue{value}
	case *ast.BinaryExpr:
		left := a.one(v, x.X)
		if x.Op == token.LAND || x.Op == token.LOR {
			tv := a.c.info.Types[x.X]
			if tv.Value != nil && tv.Value.Kind() == constant.Bool {
				b := constant.BoolVal(tv.Value)
				if x.Op == token.LAND && !b || x.Op == token.LOR && b {
					return []carrierFlowValue{left}
				}
			}
			before := v.solver.clone(v.State)
			right := a.one(v, x.Y)
			v.State = v.solver.merge(before, v.State)
			return []carrierFlowValue{v.solver.join(left, right)}
		}
		right := a.one(v, x.Y)
		return []carrierFlowValue{v.solver.join(left, right)}
	case *ast.CallExpr:
		return a.call(v, x)
	case *ast.CompositeLit:
		if a.cap.Version >= 7 {
			if value, ok := a.dispatchComposite(v, x); ok {
				return []carrierFlowValue{value}
			}
		}
		value := carrierFlowValue{Origins: []carrierFlowOrigin{}, Unknowns: []string{"carrier-composite-storage-unavailable"}}
		if evaluationStorage(a.c.info.TypeOf(x), 0) == "value-only" {
			value.Unknowns = []string{}
		}
		for _, element := range x.Elts {
			if pair, ok := element.(*ast.KeyValueExpr); ok {
				if _, field := a.c.info.ObjectOf(asCarrierIdent(pair.Key)).(*types.Var); !field {
					a.one(v, pair.Key)
				}
				value = v.solver.join(value, a.one(v, pair.Value))
			} else {
				value = v.solver.join(value, a.one(v, element))
			}
		}
		return []carrierFlowValue{value}
	case *ast.FuncLit:
		// Captured cells need their own authority; no immutable receiver shortcut.
		v.Havoc("carrier-capture-unavailable")
		return []carrierFlowValue{carrierFlowUnknown("carrier-stored-function-unavailable")}
	case *ast.TypeAssertExpr:
		a.one(v, x.X)
		return []carrierFlowValue{carrierFlowUnknown("carrier-type-assertion-unavailable")}
	}
	a.operandEffects++ // An unmodeled expression cannot certify noninterference.
	v.Havoc("carrier-expression-unsupported")
	return []carrierFlowValue{carrierFlowUnknown("carrier-expression-unsupported")}
}
func asCarrierIdent(e ast.Expr) *ast.Ident { id, _ := e.(*ast.Ident); return id }
func (a *carrierResidentAdapter) one(v *carrierFlowVisit, e ast.Expr) carrierFlowValue {
	values := a.values(v, e)
	if len(values) != 1 {
		v.Unknown("carrier-expression-arity-unavailable")
		return carrierFlowUnknown("carrier-expression-arity-unavailable")
	}
	return values[0]
}

// path describes typed slots only. It does not evaluate operands or infer a
// storage alias merely because a copied aggregate contains references.
func (a *carrierResidentAdapter) path(v *carrierFlowVisit, e ast.Expr) (types.Object, []carrierFlowStep, bool, bool) {
	v.Charge()
	a.pathDepth++
	defer func() { a.pathDepth-- }()
	if a.pathDepth > 64 {
		panic(carrierFlowLimit{"carrier-path-depth-budget"})
	}
	switch x := evaluationUnparen(e).(type) {
	case *ast.Ident:
		obj := a.c.info.ObjectOf(x)
		_, ok := obj.(*types.Var)
		return obj, []carrierFlowStep{}, false, ok
	case *ast.SelectorExpr:
		selection := evaluationSelection(a.c.info, x)
		if selection == nil {
			return a.path(v, x.Sel)
		}
		if selection.Kind() != types.FieldVal {
			return nil, nil, false, false
		}
		obj, steps, crossed, ok := a.path(v, x.X)
		if !ok {
			return obj, steps, crossed, false
		}
		typ := a.c.info.TypeOf(x.X)
		for _, index := range selection.Index() {
			v.Charge()
			if ptr, yes := typ.Underlying().(*types.Pointer); yes {
				steps = append(steps, carrierFlowStep{Kind: "deref"})
				typ = ptr.Elem()
				crossed = true
			}
			structure, yes := typ.Underlying().(*types.Struct)
			if !yes || index >= structure.NumFields() {
				return obj, steps, crossed, false
			}
			field := structure.Field(index)
			pkg := ""
			if field.Pkg() != nil {
				pkg = field.Pkg().Path()
			}
			idx := index
			steps = append(steps, carrierFlowStep{Kind: "field", OwnerType: evaluationType(typ), Package: pkg, Name: field.Name(), Index: &idx})
			typ = field.Type()
		}
		return obj, steps, crossed, len(steps) <= 8
	case *ast.StarExpr:
		obj, steps, _, ok := a.path(v, x.X)
		return obj, append(steps, carrierFlowStep{Kind: "deref"}), true, ok && len(steps) < 8
	case *ast.IndexExpr:
		obj, steps, crossed, ok := a.path(v, x.X)
		if !ok {
			return obj, steps, crossed, false
		}
		typ := a.c.info.TypeOf(x.X)
		if typ == nil {
			return obj, steps, crossed, false
		}
		if ptr, yes := typ.Underlying().(*types.Pointer); yes {
			steps = append(steps, carrierFlowStep{Kind: "deref"})
			typ = ptr.Elem()
			crossed = true
		}
		step := carrierFlowStep{Kind: "element"}
		switch typ.Underlying().(type) {
		case *types.Array:
			step.Container = "array"
		case *types.Slice:
			step.Container = "slice"
			crossed = true
		case *types.Map:
			step.Container = "map"
			crossed = true
		default:
			return obj, steps, crossed, false
		}
		if tv := a.c.info.Types[x.Index]; tv.Value != nil && tv.Value.Kind() == constant.Int {
			if i, yes := constant.Int64Val(tv.Value); yes && i >= 0 && i <= 2147483647 {
				index := int(i)
				step.Index = &index
			}
		}
		steps = append(steps, step)
		return obj, steps, crossed, len(steps) <= 8
	}
	return nil, nil, false, false
}
func (a *carrierResidentAdapter) projectedSlot(v *carrierFlowVisit, obj types.Object, steps []carrierFlowStep, typ types.Type) string {
	id := a.rootSlot(obj)
	if id == "" {
		return ""
	}
	parent := id
	root := a.slots[id]
	stepType := obj.Type()
	for i, step := range steps {
		stepType = carrierAdapterStepType(stepType, step)
		if stepType == nil {
			panic(carrierFlowLimit{"carrier-slot-type-unavailable"})
		}
		v.Charge()
		raw, _ := json.Marshal(step)
		id = parent + "/" + string(raw)
		if len(id) > 2048 {
			panic(carrierFlowLimit{"carrier-string-budget"})
		}
		if _, ok := a.slots[id]; !ok {
			if len(a.slots) >= carrierAdapterMaxSlots {
				panic(carrierFlowLimit{"carrier-slot-budget"})
			}
			p := parent
			a.slots[id] = carrierAdapterSlot{id, root.Object, root.Declaration, evaluationType(stepType), evaluationStorage(stepType, 0), &p, append([]carrierFlowStep{}, steps[:i+1]...), append([]string{}, root.Unknowns...)}
		}
		v.register(carrierFlowLocation{Slot: id, Parent: parent})
		parent = id
	}
	return id
}
func (a *carrierResidentAdapter) project(v *carrierFlowVisit, e ast.Expr, base carrierFlowValue, observeMissing ...bool) carrierFlowValue {
	obj, steps, crossed, ok := a.path(v, e)
	if !ok {
		return v.solver.join(base, carrierFlowUnknown("carrier-projected-path-unavailable"))
	}
	slot := a.projectedSlot(v, obj, steps, a.c.info.TypeOf(e))
	if !crossed {
		if _, exists := v.State[slot]; exists {
			return v.Read(slot, e)
		}
	}
	// The input value is the immediate base, so append only the new selector's
	// suffix rather than duplicating the full path on nested projections.
	suffix := steps
	var child ast.Expr
	switch x := evaluationUnparen(e).(type) {
	case *ast.SelectorExpr:
		child = x.X
	case *ast.IndexExpr:
		child = x.X
	case *ast.StarExpr:
		child = x.X
	}
	if child != nil {
		_, prior, _, valid := a.path(v, child)
		if valid && len(prior) <= len(steps) {
			suffix = steps[len(prior):]
		}
	}
	if a.cap.Version >= 5 && base.Aggregate != nil && child != nil {
		base = a.projectRegion(v.solver, base, suffix, a.c.info.TypeOf(child))
		if !crossed && len(observeMissing) == 1 && observeMissing[0] {
			return v.ObserveRead(slot, e, base)
		}
		return v.solver.join(base)
	}
	for i := range base.Origins {
		v.Charge()
		if base.Origins[i].Role == "value-dependency" {
			continue
		}
		base.Origins[i].Steps = append(append([]carrierFlowStep{}, base.Origins[i].Steps...), suffix...)
		base.Origins[i].CrossedReference = base.Origins[i].CrossedReference || crossed
	}
	if a.cap.Version >= 7 && base.Dispatch == nil && a.slots[slot].Object["kind"] == "formal" {
		if kind := carrierDispatchType(a.c.info.TypeOf(e)); kind != "" {
			base = a.symbolicDispatch(base, kind, slot, a.c.info.TypeOf(e), carrierAdapterSource(a.c, e))
		}
	}
	if !crossed && len(observeMissing) == 1 && observeMissing[0] {
		return v.ObserveRead(slot, e, base)
	}
	return v.solver.join(base)
}
func (a *carrierResidentAdapter) locate(v *carrierFlowVisit, e ast.Expr) []carrierFlowLocation {
	if a.locationOverride != nil {
		if locations, handled := a.locationOverride(v, e); handled {
			return locations
		}
	}
	// Calls and index operands are evaluated once here, before all RHS calls.
	var address carrierFlowValue
	switch x := evaluationUnparen(e).(type) {
	case *ast.Ident:
		address = a.origin(a.c.info.ObjectOf(x))
	case *ast.SelectorExpr:
		if evaluationSelection(a.c.info, x) == nil {
			address = a.origin(a.c.info.ObjectOf(x.Sel))
		} else {
			address = a.project(v, e, a.one(v, x.X))
		}
	case *ast.IndexExpr:
		base := a.one(v, x.X)
		a.one(v, x.Index)
		address = a.project(v, e, base)
	case *ast.StarExpr:
		address = a.project(v, e, a.one(v, x.X))
	default:
		a.one(v, e)
		v.Unknown("carrier-store-location-unavailable")
		return []carrierFlowLocation{{Kind: "unavailable", Address: &address}}
	}
	obj, steps, crossed, ok := a.path(v, e)
	if !ok {
		v.Unknown("carrier-store-location-unavailable")
		return []carrierFlowLocation{{Kind: "unavailable", Address: &address}}
	}
	slot := a.projectedSlot(v, obj, steps, a.c.info.TypeOf(e))
	if slot == "" {
		v.Unknown("carrier-captured-store-unavailable")
		return []carrierFlowLocation{{Kind: "unavailable", Address: &address}}
	}
	if !crossed {
		// A written copied slot is the actual local object, not the source of
		// its copied value. LHS operand evaluation above is still preserved.
		address = a.origin(obj)
		for i := range address.Origins {
			v.Charge()
			address.Origins[i].Steps = append([]carrierFlowStep{}, steps...)
		}
	} else {
		kept := []carrierFlowOrigin{}
		hadDependencies := false
		for _, origin := range address.Origins {
			v.Charge()
			if origin.Role == "value-dependency" {
				hadDependencies = true
			} else {
				kept = append(kept, origin)
			}
		}
		if hadDependencies && len(kept) == 0 {
			address.Unknowns = append(address.Unknowns, "carrier-address-dependency-unavailable")
		}
		address.Origins = kept
		address = v.solver.join(address)
	}
	local := a.c.ownsObject(obj) && !(obj.Pkg() != nil && obj.Parent() == obj.Pkg().Scope())
	strong := local && !crossed && !a.escaped[obj]
	kind := "direct"
	ordering := "direct-slot"
	if crossed {
		kind = "shared"
		ordering = "unavailable"
	} else if len(steps) > 0 {
		kind = "internal"
	}
	// A nonconstant copied-array index denotes several slots and cannot strongly update one.
	for _, step := range steps {
		if step.Kind == "element" && step.Index == nil {
			strong = false
			address.Unknowns = append(address.Unknowns, "carrier-index-slot-unavailable")
		}
	}
	parent := ""
	if s := a.slots[slot]; s.Parent != nil {
		parent = *s.Parent
	}
	return []carrierFlowLocation{{Slot: slot, Parent: parent, Strong: strong, Address: &address, Kind: kind, Ordering: ordering}}
}
func (a *carrierResidentAdapter) call(v *carrierFlowVisit, call *ast.CallExpr) []carrierFlowValue {
	priorOperandEffects := a.operandEffects
	if a.c.info.Types[call.Fun].IsType() {
		values := []carrierFlowValue{}
		availableTypes := evaluationStorage(a.c.info.TypeOf(call), 0) != "unknown"
		for _, arg := range call.Args {
			values = append(values, a.values(v, arg)...)
			if evaluationStorage(a.c.info.TypeOf(arg), 0) == "unknown" {
				availableTypes = false
			}
		}
		if len(values) == 1 && a.cap.Version >= 7 {
			return []carrierFlowValue{a.coerceDispatch(v, a.c.info.TypeOf(call), a.c.info.TypeOf(call.Args[0]), call, values[0])}
		}
		if len(values) == 1 && availableTypes {
			return values
		}
		a.operandEffects++
		v.Havoc("carrier-conversion-unavailable")
		return []carrierFlowValue{carrierFlowUnknown("carrier-conversion-unavailable")}
	}
	if kind, operands, supported := goAllocationOperands(call, a.c.info); kind != "" {
		for _, arg := range operands {
			a.one(v, arg)
		}
		reason := "carrier-allocation-storage-unavailable"
		if !supported {
			reason = "carrier-allocation-form-unavailable"
		}
		return []carrierFlowValue{carrierFlowUnknown(reason)}
	}
	selected := evaluationSelected(call.Fun, a.c.info)
	if builtin, ok := selected.(*types.Builtin); ok {
		if a.cap.Version >= 7 && builtin.Name() == "append" {
			if value, ok := a.dispatchAppend(v, call); ok {
				return []carrierFlowValue{value}
			}
		}
		for _, arg := range call.Args {
			a.one(v, arg)
		}
		switch builtin.Name() {
		case "len", "cap", "real", "imag", "complex", "min", "max":
			return []carrierFlowValue{{Origins: []carrierFlowOrigin{}, Unknowns: []string{}}}
		}
		a.operandEffects++
		v.Havoc("carrier-builtin-storage-transfer-unavailable")
		return []carrierFlowValue{carrierFlowUnknown("carrier-builtin-storage-transfer-unavailable")}
	}
	target := (*string)(nil)
	var signature *types.Signature
	if typ := a.c.info.TypeOf(call.Fun); typ != nil {
		signature, _ = typ.Underlying().(*types.Signature)
	}
	unknown := []string{}
	inputs := []carrierAdapterInput{}
	passing := "none"
	var dispatchValue *carrierFlowValue
	var dispatchSelector *ast.SelectorExpr
	var receiverLocation *carrierReceiverLocation
	if fn, ok := selected.(*types.Func); ok {
		id := evaluationFunctionID(fn)
		target = &id
	} else {
		// Evaluating a function-valued callee can itself execute nested calls.
		// Preserve those before the outer argument evaluations.
		callee := a.one(v, call.Fun)
		dispatchValue = &callee
	}
	if selector, ok := evaluationUnparen(call.Fun).(*ast.SelectorExpr); ok {
		if selection := evaluationSelection(a.c.info, selector); selection != nil && selection.Kind() == types.MethodVal {
			receiver := a.one(v, selector.X)
			passing = "value"
			methodSig, _ := selection.Obj().Type().(*types.Signature)
			if _, dynamic := selection.Recv().Underlying().(*types.Interface); dynamic {
				target = nil
				dispatchValue = &receiver
				dispatchSelector = selector
				unknown = append(unknown, "carrier-dynamic-dispatch-unavailable")
			}
			if methodSig == nil || methodSig.Recv() == nil || !types.Identical(methodSig.Recv().Type(), a.c.info.TypeOf(selector.X)) {
				receiverLocation = a.receiverLocation(v, selector.X, methodSig, receiver)
				if receiverLocation != nil && receiverLocation.Coverage == "complete" {
					passing = "implicit-address"
				} else {
					passing = "unavailable"
					unknown = append(unknown, "carrier-receiver-adjustment-unavailable")
					receiver.Unknowns = append(receiver.Unknowns, "carrier-receiver-adjustment-unavailable")
				}
			}
			inputs = append(inputs, carrierAdapterInput{Formal: map[string]interface{}{"kind": "receiver"}, Value: receiver})
		}
	}
	for index, arg := range call.Args {
		values := a.values(v, arg)
		for resultIndex, value := range values {
			formalIndex := index
			if len(values) > 1 {
				if len(call.Args) == 1 {
					formalIndex = resultIndex
				} else {
					unknown = append(unknown, "carrier-call-input-mapping-unavailable")
				}
			}
			inputs = append(inputs, carrierAdapterInput{Formal: map[string]interface{}{"kind": "argument", "index": formalIndex}, Value: value})
		}
	}
	if target == nil {
		unknown = append(unknown, "carrier-call-target-unavailable")
	}
	if selector, ok := evaluationUnparen(call.Fun).(*ast.SelectorExpr); ok {
		if selection := evaluationSelection(a.c.info, selector); selection != nil && selection.Kind() == types.MethodExpr {
			unknown = append(unknown, "carrier-method-expression-mapping-unavailable")
		}
	}
	if signature == nil || signature.Variadic() || call.Ellipsis.IsValid() {
		unknown = append(unknown, "carrier-call-input-mapping-unavailable")
	}
	if a.operandEffects != priorOperandEffects {
		unknown = append(unknown, "carrier-call-operand-order-unavailable")
	}
	unknown = carrierFlowStrings(unknown)
	if len(inputs) > 64 {
		panic(carrierFlowLimit{"carrier-call-input-budget"})
	}
	source := carrierAdapterSource(a.c, call)
	observation := carrierAdapterCall{Block: v.Block, Phase: "before-transfer", Source: source, Target: target, Signature: evaluationType(a.c.info.TypeOf(call.Fun)), ReceiverPassing: passing, Inputs: inputs, Unknowns: unknown, capabilityVersion: a.cap.Version, ReceiverLocation: receiverLocation}
	if a.cap.Version >= 7 && dispatchValue != nil {
		observation.Dispatch = a.dispatchCall(v, call, dispatchSelector, *dispatchValue, inputs)
		if a.operandEffects != priorOperandEffects {
			observation.Dispatch.Unknowns = append(observation.Dispatch.Unknowns, "dispatch-call-operand-order-unavailable")
		}
	}
	key := fmt.Sprintf("%d:%d:%d", v.Block, source.StartOffset, source.EndOffset)
	if old, ok := a.calls[key]; ok {
		observation.Unknowns = carrierFlowStrings(append(observation.Unknowns, old.Unknowns...))
		if observation.Dispatch != nil && old.Dispatch != nil {
			observation.Dispatch = a.joinDispatchCalls(v, observation.Dispatch, old.Dispatch)
		}
		if len(old.Inputs) == len(observation.Inputs) {
			for i := range observation.Inputs {
				observation.Inputs[i].Value = v.solver.join(old.Inputs[i].Value, observation.Inputs[i].Value)
			}
		} else {
			observation.Unknowns = append(observation.Unknowns, "carrier-call-input-mapping-unavailable")
		}
	}
	if observation.Dispatch != nil {
		rows := map[string]carrierDispatchTarget{}
		keys := []string{}
		for _, target := range observation.Dispatch.Alternatives {
			v.Charge()
			mapped := []carrierDispatchInput{}
			for _, input := range target.Inputs {
				if input.Formal["kind"] == "receiver" {
					mapped = append(mapped, input)
				}
			}
			for _, input := range observation.Inputs {
				v.Charge()
				if input.Formal["kind"] == "argument" {
					mapped = append(mapped, carrierDispatchInput{input.Formal, input.Value})
				}
			}
			target.Inputs = mapped
			raw, _ := json.Marshal(target)
			rows[string(raw)] = target
		}
		for key := range rows {
			keys = append(keys, key)
		}
		v.solver.sortWork(len(keys))
		sort.Strings(keys)
		observation.Dispatch.Alternatives = []carrierDispatchTarget{}
		for _, key := range keys {
			observation.Dispatch.Alternatives = append(observation.Dispatch.Alternatives, rows[key])
		}
	}
	a.operandEffects++
	observation.EffectTransfer = a.noWriteEffectTransfer(&observation)
	if observation.EffectTransfer == nil {
		v.Havoc("carrier-call-effects-unavailable")
		a.applyReceiver(v, &observation)
	}
	if a.cap.Version >= 7 {
		a.applyDispatchReceiver(v, &observation)
		a.applyDispatchCalls(v, &observation)
	}
	a.calls[key] = observation
	count := 1
	if signature != nil {
		count = signature.Results().Len()
	}
	if count > 64 {
		panic(carrierFlowLimit{"carrier-call-result-budget"})
	}
	values := []carrierFlowValue{}
	for index := 0; index < count; index++ {
		typ := "unknown"
		if signature != nil {
			typ = evaluationType(signature.Results().At(index).Type())
		}
		origin := carrierFlowOrigin{Role: "carrier", Kind: "call-result", Root: fmt.Sprintf("%s#call:%d:%d:%d", a.c.owner, source.StartOffset, source.EndOffset, index), Type: typ, Declaration: source, Call: &carrierFlowCallOrigin{Kind: "native-call", Native: &carrierFlowNativeCall{target, evaluationType(a.c.info.TypeOf(call.Fun)), index, source, append([]string{}, unknown...)}}, Steps: []carrierFlowStep{}}
		value := carrierFlowValue{Origins: []carrierFlowOrigin{origin}, Unknowns: []string{"carrier-call-transfer-unavailable"}}
		returned, reason := a.returned(v, observation, index, origin)
		if returned != nil {
			value = *returned
		} else {
			if qualified := a.qualified(v, observation, index, origin); qualified != nil {
				value = *qualified
			}
			if reason != "" {
				value.Unknowns = carrierFlowStrings(append(value.Unknowns, reason))
			}
		}
		values = append(values, value)
	}
	return values
}

func (a *carrierResidentAdapter) noWriteEffectTransfer(call *carrierAdapterCall) *carrierEffectTransfer {
	if a.cap.Version < 8 || a.cap.registry == nil || call.Target == nil || len(call.Unknowns) != 0 || call.ReceiverPassing == "unavailable" || call.Signature == "unknown" {
		return nil
	}
	record := a.cap.registry[*call.Target]
	if record == nil || record["id"] != *call.Target || record["status"] != "verified" {
		return nil
	}
	state, _ := record["nonlocalState"].(string)
	if state != "none" && state != "input-read-only" {
		return nil
	}
	digest, ok := record["bodyDigest"].(string)
	if !ok || !strings.HasPrefix(digest, "sha256:") || len(digest) != 71 {
		return nil
	}
	reasons, ok := record["reasons"].([]interface{})
	if !ok || len(reasons) != 0 {
		return nil
	}
	writes, ok := record["inputWrites"].(map[string]interface{})
	if !ok {
		return nil
	}
	rows, ok := writes["writes"].([]interface{})
	if !ok || len(rows) != 0 {
		return nil
	}
	// The separate source-bound no-write classifier is authoritative for a
	// verified effect. The optional input-location transfer can remain partial
	// even for a function independently proven read-only.
	domain, ok := record["domain"].(string)
	if !ok || (domain != "repository" && domain != "dependency") || (a.cap.authority != "repository-effects" && a.cap.authority != "dependency-effects") {
		return nil
	}
	return &carrierEffectTransfer{Kind: "source-bound-no-write-effect", Version: 1,
		Target:            map[string]string{"domain": domain, "authority": a.cap.authority, "function": *call.Target},
		DeclarationDigest: digest, NonlocalState: state}
}
func (a *carrierResidentAdapter) rangeEvaluate(v *carrierFlowVisit, statement *ast.RangeStmt) carrierFlowValue {
	typ := a.c.info.TypeOf(statement.X)
	if typ == nil {
		return carrierFlowUnknown("carrier-range-type-unavailable")
	}
	if pointer, ok := typ.Underlying().(*types.Pointer); ok {
		typ = pointer.Elem()
	}
	if _, ok := typ.Underlying().(*types.Array); ok && statement.Value == nil {
		evaluated := false
		ast.Inspect(statement.X, func(n ast.Node) bool {
			if n == nil {
				return false
			}
			v.Charge()
			switch x := n.(type) {
			case *ast.FuncLit:
				return false
			case *ast.CallExpr:
				if a.c.info.Types[x].Value == nil {
					evaluated = true
				}
			case *ast.UnaryExpr:
				if x.Op == token.ARROW {
					evaluated = true
				}
			}
			return true
		})
		if !evaluated {
			return carrierFlowValue{Origins: []carrierFlowOrigin{}, Unknowns: []string{}}
		}
	}
	return a.one(v, statement.X)
}
func (a *carrierResidentAdapter) rangeValues(v *carrierFlowVisit, statement *ast.RangeStmt, value carrierFlowValue) []carrierFlowValue {
	v.Charge()
	typ := a.c.info.TypeOf(statement.X)
	if typ == nil {
		return []carrierFlowValue{carrierFlowUnknown("carrier-range-type-unavailable"), carrierFlowUnknown("carrier-range-type-unavailable")}
	}
	crossed := false
	if pointer, ok := typ.Underlying().(*types.Pointer); ok {
		typ = pointer.Elem()
		crossed = true
	}
	container := ""
	switch typ.Underlying().(type) {
	case *types.Array:
		container = "array"
	case *types.Slice:
		container = "slice"
		crossed = true
	default:
		v.Havoc("carrier-range-transfer-unavailable")
		return []carrierFlowValue{carrierFlowUnknown("carrier-range-transfer-unavailable"), carrierFlowUnknown("carrier-range-transfer-unavailable")}
	}
	if a.cap.Version >= 7 && value.Dispatch != nil && value.Dispatch.Kind == "elements" {
		value = v.solver.join(value)
		value.Dispatch.Kind = "function"
		return []carrierFlowValue{{Origins: []carrierFlowOrigin{}, Unknowns: []string{}}, value}
	}
	if value.Aggregate != nil {
		value = a.aggregateUnavailable(v.solver, value, "carrier-aggregate-range-unavailable")
	}
	for i := range value.Origins {
		v.Charge()
		value.Origins[i].Steps = append(append([]carrierFlowStep{}, value.Origins[i].Steps...), carrierFlowStep{Kind: "element", Container: container})
		value.Origins[i].CrossedReference = value.Origins[i].CrossedReference || crossed
	}
	return []carrierFlowValue{{Origins: []carrierFlowOrigin{}, Unknowns: []string{}}, v.solver.join(value)}
}

func (cap *carrierAdapterCapability) collect(context *evaluationContext, declaration ast.Node, source []byte, ref interface{}, entryID *string, fitWorkEstimate ...int) {
	if cap == nil {
		return
	}
	if !cap.demandMatch(context, entryID) {
		return
	}
	if cap.demand != nil {
		before := cap.Work.Total
		defer func() {
			current := cap.demand.outcomes[context.owner]
			if current != nil && current.Status == "budget-unattempted" && cap.Work.Total > before {
				current.Status = "budget-incomplete"
			}
		}()
	}
	// Compiler units have no qualified return dependencies. Staged D/R units
	// supply the bound from their already charged typed-call discovery pass.
	fitWork := 1
	if len(fitWorkEstimate) == 1 {
		fitWork = fitWorkEstimate[0]
	} else if len(fitWorkEstimate) != 0 || cap.registry != nil {
		panic("carrier return analysis requires a delivery work estimate")
	}
	key := evaluationRefKey("", "", context.owner) + fmt.Sprintf(":%s:%d", context.fileDigest, context.body.Pos())
	if _, cached := cap.cache[key]; cached {
		return
	}
	cap.cache[key] = nil
	cap.RequestedUnitCount++
	if len(cap.Units) >= carrierAdapterMaxUnits {
		cap.omit(context.owner, ref, "carrier-unit-budget")
		return
	}
	if fitWork < 1 || cap.availableWork() <= fitWork {
		cap.Work.Exhausted = true
		cap.omit(context.owner, ref, "carrier-artifact-work-budget")
		return
	}
	if context.signature == nil || context.signature.Params().Len() > 64 || context.signature.Results().Len() > 64 {
		cap.omit(context.owner, ref, "carrier-signature-unavailable")
		return
	}
	if len(context.owner) > 2048 || len(context.path) > 2048 {
		cap.omit(context.owner, ref, "carrier-string-budget")
		return
	}
	full, body := context.span(declaration), context.span(context.body)
	if full.StartOffset < 0 || full.EndOffset > len(source) || body.StartOffset < full.StartOffset || body.EndOffset > full.EndOffset {
		cap.omit(context.owner, ref, "carrier-source-unavailable")
		return
	}
	unit := &carrierAdapterUnit{capabilityVersion: cap.Version, Owner: context.owner, Ref: ref, Path: context.path, FileDigest: context.fileDigest, Declaration: full, DeclarationDigest: evaluationDigest(source[full.StartOffset:full.EndOffset]), Body: body, BodyDigest: evaluationDigest(source[body.StartOffset:body.EndOffset]), EntryID: entryID, Signature: evaluationType(context.signature), ParameterTypes: []string{}, ResultTypes: []string{}, Slots: []carrierAdapterSlot{}, CallInputs: []carrierAdapterCall{}}
	// A private view shares immutable AST/type/source authority but never changes
	// the old expression visitor's local-definition cache or budget.
	c := *context
	c.formals = map[types.Object]map[string]interface{}{}
	c.locals = map[types.Object]*evaluationLocal{}
	c.invalidFormals = map[types.Object]bool{}
	adapter := &carrierResidentAdapter{c: &c, cap: cap, unit: unit, slots: map[string]carrierAdapterSlot{}, objects: map[types.Object]string{}, escaped: map[types.Object]bool{}, calls: map[string]carrierAdapterCall{}}
	cap.fitReserved += fitWork
	admitted := false
	defer func() {
		if !admitted {
			cap.fitReserved -= fitWork
		}
		if recovered := recover(); recovered != nil {
			if limit, ok := recovered.(carrierFlowLimit); ok {
				cap.omit(c.owner, ref, limit.reason)
			} else {
				panic(recovered)
			}
		}
	}()
	initial := carrierFlowState{}
	addFormal := func(object *types.Var, kind string, index int) {
		if object == nil || object.Name() == "_" || object.Name() == "" {
			return
		}
		adapter.preparation()
		descriptor := map[string]interface{}{"kind": "formal", "id": evaluationObjectID(&c, object), "owner": c.owner, "formalKind": kind}
		if kind != "receiver" {
			descriptor["index"] = index
		}
		c.formals[object] = descriptor
		slot := adapter.rootSlot(object)
		if kind == "result" {
			initial[slot] = carrierFlowValue{Origins: []carrierFlowOrigin{}, Unknowns: []string{}}
		} else {
			initial[slot] = adapter.origin(object)
			if cap.Version >= 7 {
				kind := carrierDispatchType(object.Type())
				if kind != "" {
					initial[slot] = adapter.symbolicDispatch(initial[slot], kind, slot, object.Type(), carrierAdapterSource(&c, c.body))
				}
			}
		}
	}
	if recv := c.signature.Recv(); recv != nil {
		typ := evaluationType(recv.Type())
		unit.ReceiverType = &typ
		addFormal(recv, "receiver", 0)
	}
	for i := 0; i < c.signature.Params().Len(); i++ {
		p := c.signature.Params().At(i)
		unit.ParameterTypes = append(unit.ParameterTypes, evaluationType(p.Type()))
		addFormal(p, "argument", i)
	}
	for i := 0; i < c.signature.Results().Len(); i++ {
		p := c.signature.Results().At(i)
		unit.ResultTypes = append(unit.ResultTypes, evaluationType(p.Type()))
		if p.Name() != "" {
			addFormal(p, "result", i)
		}
	}
	if cap.Version >= 6 {
		adapter.prepareReceiver(initial)
	}
	markEscaped := func(expression ast.Expr) {
		ast.Inspect(expression, func(child ast.Node) bool {
			if child == nil {
				return false
			}
			adapter.preparation()
			if id, ok := child.(*ast.Ident); ok {
				adapter.escaped[c.info.ObjectOf(id)] = true
			}
			return true
		})
	}
	ast.Inspect(c.body, func(n ast.Node) bool {
		if n == nil {
			return false
		}
		adapter.preparation()
		switch x := n.(type) {
		case *ast.CallExpr:
			if cap.Version >= 7 {
				builtin, _ := evaluationSelected(x.Fun, c.info).(*types.Builtin)
				if builtin == nil || builtin.Name() != "append" && builtin.Name() != "len" && builtin.Name() != "cap" {
					for _, arg := range x.Args {
						if adapter.dispatchCollectionType(c.info.TypeOf(arg), 0) {
							markEscaped(arg)
						}
					}
				}
			}
		case *ast.AssignStmt:
			if cap.Version >= 7 {
				for _, rhs := range x.Rhs {
					if adapter.dispatchCollectionType(c.info.TypeOf(rhs), 0) {
						if call, ok := evaluationUnparen(rhs).(*ast.CallExpr); ok {
							if builtin, ok := evaluationSelected(call.Fun, c.info).(*types.Builtin); ok && builtin.Name() == "append" {
								continue
							}
						}
						if _, literal := evaluationUnparen(rhs).(*ast.CompositeLit); !literal {
							markEscaped(rhs)
							for _, lhs := range x.Lhs {
								markEscaped(lhs)
							}
						}
					}
				}
			}
			if len(x.Lhs) > 64 || len(x.Rhs) > 64 {
				panic(carrierFlowLimit{"carrier-assignment-arity-budget"})
			}
		case *ast.ValueSpec:
			if cap.Version >= 7 {
				for _, rhs := range x.Values {
					if adapter.dispatchCollectionType(c.info.TypeOf(rhs), 0) {
						if _, literal := evaluationUnparen(rhs).(*ast.CompositeLit); !literal {
							markEscaped(rhs)
							for _, id := range x.Names {
								markEscaped(id)
							}
						}
					}
				}
			}
			if len(x.Names) > 64 || len(x.Values) > 64 {
				panic(carrierFlowLimit{"carrier-declaration-arity-budget"})
			}
		case *ast.ReturnStmt:
			if cap.Version >= 7 {
				for _, result := range x.Results {
					if adapter.dispatchCollectionType(c.info.TypeOf(result), 0) {
						markEscaped(result)
					}
				}
			}
			if len(x.Results) > 64 {
				panic(carrierFlowLimit{"carrier-return-arity-budget"})
			}
		}
		if _, ok := n.(*ast.FuncLit); ok {
			return false
		}
		if id, ok := n.(*ast.Ident); ok {
			if variable, yes := c.info.ObjectOf(id).(*types.Var); yes && !variable.IsField() {
				slot := adapter.rootSlot(variable)
				// Package storage exists before every function entry, including a
				// zero-iteration loop path. Seed its typed origin once rather than
				// mistaking a lazily observed back-edge root for a missing definition.
				// This is entry state only: it emits no read and never overwrites a
				// later call/store invalidation in the solver.
				if slot != "" && variable.Pkg() != nil && variable.Parent() == variable.Pkg().Scope() {
					if _, exists := initial[slot]; !exists {
						adapter.preparation()
						initial[slot] = adapter.origin(variable)
					}
				}
			}
		}
		if unary, ok := n.(*ast.UnaryExpr); ok && unary.Op == token.AND {
			markEscaped(unary.X)
		}
		if selector, ok := n.(*ast.SelectorExpr); ok {
			if selection := evaluationSelection(c.info, selector); selection != nil && selection.Kind() == types.MethodVal {
				signature, _ := selection.Obj().Type().(*types.Signature)
				actual := c.info.TypeOf(selector.X)
				if signature != nil && signature.Recv() != nil && actual != nil {
					_, receiverPointer := signature.Recv().Type().Underlying().(*types.Pointer)
					_, actualPointer := actual.Underlying().(*types.Pointer)
					if receiverPointer && !actualPointer && !adapter.directReceivers[selector] {
						// A bound method value can retain the implicit address even
						// before invocation. This is an escape frontier, not a
						// claim about what the callee actually mutates.
						markEscaped(selector.X)
					}
				}
			}
		}
		return true
	})
	remaining := cap.availableWork()
	if remaining <= 0 {
		cap.Work.Exhausted = true
		cap.omit(c.owner, ref, "carrier-artifact-work-budget")
		return
	}
	cap.AnalyzedUnitCount++
	unit.Flow = analyzeGoCarrierFlow(carrierFlowConfig{MergeDispatch: adapter.dispatchMerger(), Coerce: adapter.dispatchCoercer(), PreserveDispatch: adapter.dispatchPreserver(), Owner: c.owner, Path: c.path, SourceDigest: c.fileDigest, BodyDigest: unit.BodyDigest, FileSet: c.fset, Info: c.info, Body: c.body, Initial: initial, UpdateParent: adapter.updateParent, Initialize: adapter.receiverInitialize(), AfterStore: adapter.receiverStoreHook(), MergeAggregates: adapter.aggregateMerger(), ParentAffected: adapter.parentAffected, OperandEpoch: adapter.operandEpoch, ResultCount: c.signature.Results().Len(), WorkLimit: remaining, Evaluate: adapter.values, Locate: adapter.locate, EvaluateRange: adapter.rangeEvaluate, RangeValues: adapter.rangeValues, Unsupported: func(v *carrierFlowVisit, node ast.Node) { v.Havoc("carrier-control-unsupported") }})
	cap.Work.Construction += unit.Flow.Work.Construction
	cap.Work.Transfer += unit.Flow.Work.Transfer
	cap.Work.Total += unit.Flow.Work.Total
	if cap.availableWork() <= 0 {
		cap.Work.Exhausted = true
	}
	adapter.finishReceiver()
	keys := []string{}
	for k := range adapter.slots {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		unit.Slots = append(unit.Slots, adapter.slots[k])
	}
	keys = keys[:0]
	for k := range adapter.calls {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		call := adapter.calls[k]
		adapter.finalizeCoverage(&call)
		unit.CallInputs = append(unit.CallInputs, call)
	}
	// The discovery pass reserved every possible direct typed target. Only
	// targets actually used by positive return witnesses need delivery work.
	needed := 1 + len(cap.dependencies[unit.Owner])
	if needed > fitWork {
		panic("carrier delivery reservation underestimated typed targets")
	}
	cap.fitReserved -= fitWork - needed
	admitted = true
	cap.demandResult(context.owner, "admitted", "")
	cap.cache[key] = unit
	cap.resolved[unit.Owner] = unit
	cap.Units = append(cap.Units, unit)
}

// Coverage is finalized from the converged observation, never from an
// intermediate solver visit. Only the temporal call-effect frontier is allowed
// at owner scope: the exact input already contains earlier call havoc, while
// the current callee's subsequent effects remain a separate obligation.
func (a *carrierResidentAdapter) finalizeCoverage(call *carrierAdapterCall) {
	if call.Dispatch != nil {
		if a.unit.Flow.SolverStatus != "fixed-point" {
			call.Dispatch.Unknowns = append(call.Dispatch.Unknowns, "dispatch-fixed-point-unavailable")
		}
		for _, r := range a.unit.Flow.Unknowns {
			if r == "carrier-control-unsupported" || strings.Contains(r, "budget") || strings.Contains(r, "arity") {
				call.Dispatch.Unknowns = append(call.Dispatch.Unknowns, r)
			}
		}
		call.Dispatch.Unknowns = carrierFlowStrings(call.Dispatch.Unknowns)
		if len(call.Dispatch.Unknowns) == 0 && !call.Dispatch.NilPossible && len(call.Dispatch.Alternatives) > 0 {
			call.Dispatch.Coverage = "complete"
		} else {
			call.Dispatch.Coverage = "partial"
			if len(call.Dispatch.Unknowns) == 0 {
				call.Dispatch.Unknowns = []string{"dispatch-nil-or-empty"}
			}
		}
	}

	charge := func() {
		if a.cap.availableWork() <= 0 {
			a.cap.Work.Exhausted = true
			panic(carrierFlowLimit{"carrier-artifact-work-budget"})
		}
		a.cap.Work.Transfer++
		a.cap.Work.Total++
	}
	charge()
	reasons := []string{}
	for _, reason := range a.unit.Flow.Unknowns {
		charge()
		if reason != "carrier-call-effects-unavailable" {
			reasons = append(reasons, reason)
		}
	}
	for _, reason := range call.Unknowns {
		charge()
		reasons = append(reasons, reason)
	}
	if a.unit.Flow.SolverStatus != "fixed-point" {
		reasons = append(reasons, "carrier-point-fixed-point-unavailable")
	}
	if call.ReceiverPassing == "unavailable" {
		reasons = append(reasons, "carrier-receiver-adjustment-unavailable")
	}
	for index := range call.Inputs {
		charge()
		input := &call.Inputs[index]
		unknowns := append([]string{}, reasons...)
		for _, reason := range input.Value.Unknowns {
			charge()
			unknowns = append(unknowns, reason)
		}
		if a.cap.Version >= 7 {
			carrierFlowWalkValue(input.Value, charge, func(value carrierFlowValue) {
				unknowns = append(unknowns, value.Unknowns...)
				if value.Dispatch != nil {
					unknowns = append(unknowns, value.Dispatch.Unknowns...)
				}
			})
		}
		// Charge bounded sorting and copying, including the repeated per-input
		// owner/call frontier. This work shares the artifact's existing allowance.
		for width := 1; width < len(unknowns); width *= 2 {
			for range unknowns {
				charge()
			}
		}
		for range unknowns {
			charge()
		}
		input.CoverageUnknowns = carrierFlowStrings(unknowns)
		input.OriginCoverage = "partial"
		if len(input.CoverageUnknowns) == 0 {
			input.OriginCoverage = "complete"
		}
	}
}

func carrierAdapterFit(cap *carrierAdapterCapability, baselineBytes int, artifactBytes int) *carrierAdapterCapability {
	if cap == nil {
		return nil
	}
	sort.Slice(cap.Units, func(i, j int) bool { return carrierAdapterUnitKey(cap.Units[i]) < carrierAdapterUnitKey(cap.Units[j]) })
	units := append([]*carrierAdapterUnit{}, cap.Units...)
	// Precompute the largest sorted index in each exact transitive target
	// closure once. Prefix delivery may omit a caller, but cannot strand its
	// positive return witness by dropping a target unit.
	indices := map[string]int{}
	for i, u := range units {
		indices[u.Owner] = i
	}
	requirements := make([]int, len(units))
	visiting := map[int]bool{}
	var required func(int) int
	required = func(i int) int {
		if requirements[i] != 0 {
			return requirements[i]
		}
		if visiting[i] || !cap.fitCharge() {
			requirements[i] = len(units) + 1
			return requirements[i]
		}
		visiting[i] = true
		maximum := i + 1
		targets := []string{}
		for target := range cap.dependencies[units[i].Owner] {
			targets = append(targets, target)
		}
		sort.Strings(targets)
		for _, target := range targets {
			if !cap.fitCharge() {
				maximum = len(units) + 1
				break
			}
			index, ok := indices[target]
			if !ok {
				maximum = len(units) + 1
				break
			}
			need := required(index)
			if need > maximum {
				maximum = need
			}
		}
		visiting[i] = false
		requirements[i] = maximum
		return maximum
	}
	for i := range units {
		required(i)
	}
	// A missing target or cycle may stop a closure before all reserved edges.
	// Release that unused allowance without pretending those visits occurred.
	cap.fitReserved = 0
	omissions := append([]carrierAdapterOmission{}, cap.OmittedUnits...)
	omitted := cap.OmittedUnitCount
	fits := func(n int) bool {
		cap.Units = []*carrierAdapterUnit{}
		dropped := []*carrierAdapterUnit{}
		for i, unit := range units {
			if i < n && requirements[i] <= n {
				cap.Units = append(cap.Units, unit)
			} else {
				dropped = append(dropped, unit)
			}
		}
		cap.OmittedUnitCount = omitted + len(dropped)
		cap.OmittedUnits = append([]carrierAdapterOmission{}, omissions...)
		for _, unit := range dropped {
			if len(cap.OmittedUnits) < 256 {
				reason := "carrier-byte-budget"
				if requirements[indices[unit.Owner]] > n {
					reason = "carrier-return-target-delivery-unavailable"
				}
				cap.OmittedUnits = append(cap.OmittedUnits, carrierAdapterOmission{unit.Owner, unit.Ref, reason})
			}
		}
		cap.OmittedUnitsTruncated = len(cap.OmittedUnits) < cap.OmittedUnitCount
		sort.Slice(cap.OmittedUnits, func(i, j int) bool {
			return carrierAdapterRefKey(cap.OmittedUnits[i].Owner, cap.OmittedUnits[i].Ref) < carrierAdapterRefKey(cap.OmittedUnits[j].Owner, cap.OmittedUnits[j].Ref)
		})
		raw, _ := json.Marshal(cap)
		return len(raw) <= cap.Limits["maxBytes"] && baselineBytes+len(raw)+len(`,"carrierFlow":`) <= artifactBytes
	}
	if fits(len(units)) {
		return cap
	}
	if !fits(0) {
		return nil
	}
	low, high := 0, len(units)
	for low < high {
		mid := (low + high + 1) / 2
		if fits(mid) {
			low = mid
		} else {
			high = mid - 1
		}
	}
	fits(low)
	return cap
}
func carrierAdapterRefKey(owner string, ref interface{}) string {
	domain, authority := "repository", "compiler"
	if m, ok := ref.(map[string]interface{}); ok {
		domain, _ = m["domain"].(string)
		authority, _ = m["authority"].(string)
	}
	return evaluationRefKey(domain, authority, owner)
}
func carrierAdapterUnitKey(unit *carrierAdapterUnit) string {
	return carrierAdapterRefKey(unit.Owner, unit.Ref)
}

// A qualified origin references an existing partial alias witness, not a new
// purity result. Actual input values stay in the source-bound callInputs row.
func (a *carrierResidentAdapter) qualified(v *carrierFlowVisit, call carrierAdapterCall, result int, origin carrierFlowOrigin) *carrierFlowValue {
	if call.Target == nil || len(call.Unknowns) > 0 || call.ReceiverPassing == "unavailable" || a.cap.registry == nil {
		return nil
	}
	record := a.cap.registry[*call.Target]
	if record == nil {
		return nil
	}
	body, ok := record["bodyDigest"].(string)
	if !ok || len(body) != 71 {
		return nil
	}
	domain, ok := record["domain"].(string)
	if !ok {
		return nil
	}
	evidence, ok := record["resultAliases"].(map[string]interface{})
	if !ok {
		return nil
	}
	aliases, ok := evidence["aliases"].([]interface{})
	if !ok {
		return nil
	}
	origins := []carrierFlowOrigin{}
	for index, item := range aliases {
		v.Charge()
		if index >= 256 {
			break
		}
		alias, ok := item.(map[string]interface{})
		if !ok {
			continue
		}
		ordinal, ok := alias["resultIndex"].(float64)
		if !ok || int(ordinal) != result {
			continue
		}
		// Projected outputs and chained alias witnesses need additional path/closure
		// authority; preserve their frontier instead of relabeling them whole-value.
		steps, ok := alias["resultSteps"].([]interface{})
		if !ok || len(steps) != 0 || alias["via"] != nil {
			continue
		}
		root, ok := alias["root"].(map[string]interface{})
		if !ok {
			continue
		}
		kind, _ := root["kind"].(string)
		found := false
		for _, input := range call.Inputs {
			v.Charge()
			if input.Formal["kind"] != kind {
				continue
			}
			if kind == "argument" {
				indexValue, ok := root["index"].(float64)
				if !ok || input.Formal["index"] != int(indexValue) {
					continue
				}
			}
			found = true
		}
		if !found {
			continue
		}
		// The reader checks inputSteps against the existing alias and call inputs;
		// no path is fabricated or copied into an unrelated caller object here.
		qualified := origin
		witnessIndex := index
		qualified.Call = &carrierFlowCallOrigin{Kind: "qualified-transfer", Transfer: &carrierFlowQualifiedTransfer{Domain: domain, Authority: a.cap.authority, Function: *call.Target, BodyDigest: body, ResultIndex: result, CallSource: call.Source, Witness: carrierFlowTransferWitness{Kind: "alias-index", Index: &witnessIndex}}}
		origins = append(origins, qualified)
	}
	if len(origins) == 0 {
		return nil
	}
	// Partial legacy aliases are observations; omitted alternatives remain unknown.
	value := carrierFlowValue{Origins: origins, Unknowns: []string{"carrier-call-alias-alternatives-unavailable"}}
	return &value
}

func (cap *carrierAdapterCapability) unavailable(owner string, ref interface{}, reason string) {
	if cap == nil || !cap.demandWant(owner) {
		return
	}
	cap.RequestedUnitCount++
	cap.omit(owner, ref, reason)
}

func carrierAdapterStepType(typ types.Type, step carrierFlowStep) types.Type {
	if typ == nil {
		return nil
	}
	switch step.Kind {
	case "deref":
		if t, ok := typ.Underlying().(*types.Pointer); ok {
			return t.Elem()
		}
	case "field":
		if t, ok := typ.Underlying().(*types.Struct); ok && step.Index != nil && *step.Index >= 0 && *step.Index < t.NumFields() {
			return t.Field(*step.Index).Type()
		}
	case "element":
		switch t := typ.Underlying().(type) {
		case *types.Array:
			return t.Elem()
		case *types.Slice:
			return t.Elem()
		case *types.Map:
			return t.Elem()
		}
	}
	return nil
}

// These descriptors borrow immutable, already typed package data. Staging does
// not reconstruct a file/type context and is bounded independently of discovery.
type carrierAdapterPending struct {
	context     *evaluationContext
	declaration ast.Node
	source      []byte
	ref         interface{}
	entryID     *string
}

func (cap *carrierAdapterCapability) stage(context *evaluationContext, declaration ast.Node, source []byte, ref interface{}, entryID *string) {
	if cap == nil || !cap.demandMatch(context, entryID) {
		return
	}
	if _, ok := cap.pending[context.owner]; ok {
		return
	}
	if len(cap.pending) >= carrierAdapterMaxUnits {
		cap.unavailable(context.owner, ref, "carrier-unit-budget")
		return
	}
	cap.pending[context.owner] = carrierAdapterPending{context, declaration, source, ref, entryID}
}
func (cap *carrierAdapterCapability) availableWork() int {
	return carrierAdapterMaxWork - cap.Work.Total - cap.fitReserved
}
func (cap *carrierAdapterCapability) fitCharge() bool {
	if cap.fitReserved <= 0 || cap.Work.Total >= carrierAdapterMaxWork {
		cap.Work.Exhausted = true
		return false
	}
	cap.fitReserved--
	cap.Work.Preparation++
	cap.Work.Total++
	return true
}
func (cap *carrierAdapterCapability) planningCharge() bool {
	if cap.availableWork() <= 0 {
		cap.Work.Exhausted = true
		return false
	}
	cap.Work.Preparation++
	cap.Work.Total++
	return true
}
func (cap *carrierAdapterCapability) finish() {
	if cap == nil || len(cap.pending) == 0 {
		return
	}
	names := []string{}
	for name := range cap.pending {
		names = append(names, name)
	}
	sort.Strings(names)
	if cap.demand != nil {
		selected := []string{}
		for _, unit := range cap.demand.request.Units {
			if unit.Source == cap.demandSource() {
				if _, ok := cap.pending[unit.Owner]; ok {
					selected = append(selected, unit.Owner)
				}
			}
		}
		names = selected
	}
	state := map[string]int{}
	stack := []string{}
	var visit func(string)
	visit = func(name string) {
		if state[name] == 2 {
			return
		}
		if state[name] == 1 {
			for i := len(stack) - 1; i >= 0; i-- {
				cap.cycles[stack[i]] = true
				if stack[i] == name {
					break
				}
			}
			return
		}
		p, found := cap.pending[name]
		if !found {
			return
		}
		state[name] = 1
		stack = append(stack, name)
		dependencies := map[string]bool{}
		bounded := true
		ast.Inspect(p.context.body, func(n ast.Node) bool {
			if n == nil || !bounded {
				return false
			}
			if !cap.planningCharge() {
				bounded = false
				return false
			}
			if _, ok := n.(*ast.FuncLit); ok {
				return false
			}
			if e, ok := n.(ast.Expr); ok && p.context.info.Types[e].Value != nil {
				return false
			}
			if call, ok := n.(*ast.CallExpr); ok {
				if fn, ok := evaluationSelected(call.Fun, p.context.info).(*types.Func); ok {
					dependencies[evaluationFunctionID(fn)] = true
				}
			}
			return true
		})
		targets := []string{}
		for target := range dependencies {
			targets = append(targets, target)
		}
		sort.Strings(targets)
		if bounded {
			for _, target := range targets {
				visit(target)
			}
		}
		stack = stack[:len(stack)-1]
		state[name] = 2
		if !bounded || cap.Work.Exhausted {
			cap.unavailable(name, p.ref, "carrier-artifact-work-budget")
			return
		}
		fitWork := 1
		if cap.registry != nil {
			fitWork += len(targets)
		}
		cap.collect(p.context, p.declaration, p.source, p.ref, p.entryID, fitWork)
	}
	for _, name := range names {
		visit(name)
	}
	// No inference can require these contexts again; the value-only unit cache is
	// sufficient for repeated delivery/composition queries.
	cap.pending = nil
}

// returned names a complete normal-return universe. It leaves all original
// evaluation/callee-effect evidence intact and uses the existing typed effect
// record solely to refuse mutation/unknown effects; it is not a purity engine.
func (a *carrierResidentAdapter) returned(v *carrierFlowVisit, call carrierAdapterCall, result int, origin carrierFlowOrigin) (*carrierFlowValue, string) {
	if a.cap.registry == nil {
		return nil, ""
	} // C has no qualified D/R authority.
	if call.Target == nil || len(call.Unknowns) > 0 || call.ReceiverPassing == "unavailable" {
		return nil, "carrier-return-call-mapping-unavailable"
	}
	target := *call.Target
	if a.cap.cycles[target] {
		return nil, "carrier-return-cycle-unavailable"
	}
	record := a.cap.registry[target]
	unit := a.cap.resolved[target]
	if record == nil || unit == nil {
		return nil, "carrier-return-target-unit-unavailable"
	}
	if a.cap.returnDepth[target] >= 16 {
		return nil, "carrier-return-depth-budget"
	}
	state, _ := record["nonlocalState"].(string)
	if record["status"] != "verified" || (state != "none" && state != "input-read-only") {
		return nil, "carrier-return-target-effects-unavailable"
	}
	if unit.Signature == "unknown" || call.Signature == "unknown" || unit.Signature != call.Signature || result < 0 || result >= len(unit.ResultTypes) || record["bodyDigest"] != unit.DeclarationDigest {
		return nil, "carrier-return-target-signature-unavailable"
	}
	if unit.Flow.SolverStatus != "fixed-point" {
		return nil, "carrier-return-target-solution-unavailable"
	}
	for _, reason := range unit.Flow.Unknowns {
		v.Charge()
		if reason != "carrier-call-effects-unavailable" {
			return nil, "carrier-return-target-control-unavailable"
		}
	}
	if a.cap.cycles[a.c.owner] {
		return nil, "carrier-return-cycle-unavailable"
	}
	returns := map[int]carrierFlowReturn{}
	for _, ret := range unit.Flow.Returns {
		v.Charge()
		returns[ret.Block] = ret
	}
	reachable := map[int]bool{}
	pending := []int{unit.Flow.Entry}
	blocks := []int{}
	for len(pending) > 0 {
		v.Charge()
		index := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		if reachable[index] {
			continue
		}
		reachable[index] = true
		if index < 0 || index >= len(unit.Flow.Blocks) {
			return nil, "carrier-return-target-control-unavailable"
		}
		block := unit.Flow.Blocks[index]
		if block.Kind == "return" {
			ret, ok := returns[index]
			if !ok || len(ret.Values) != len(unit.ResultTypes) {
				return nil, "carrier-return-ordinal-unavailable"
			}
			value := ret.Values[result]
			if len(value.Unknowns) > 0 {
				return nil, "carrier-return-value-unavailable"
			}
			for _, from := range value.Origins {
				v.Charge()
				if from.Kind == "local" {
					return nil, "carrier-return-local-storage-unavailable"
				}
				if from.Kind == "call-result" && (from.Call == nil || from.Call.Kind != "qualified-transfer" || from.Call.Transfer.Witness.Kind != "flow-returns") {
					return nil, "carrier-return-value-unavailable"
				}
			}
			blocks = append(blocks, index)
		} else if len(block.Edges) == 0 {
			return nil, "carrier-return-normal-exit-unavailable"
		}
		for _, edge := range block.Edges {
			v.Charge()
			if edge.Kind == "unknown" {
				return nil, "carrier-return-target-control-unavailable"
			}
			pending = append(pending, edge.To)
		}
	}
	if len(blocks) == 0 {
		return nil, "carrier-return-universe-unavailable"
	}
	sort.Ints(blocks)
	domain, _ := record["domain"].(string)
	transferred := origin
	transferred.Call = &carrierFlowCallOrigin{Kind: "qualified-transfer", Transfer: &carrierFlowQualifiedTransfer{Domain: domain, Authority: a.cap.authority, Function: target, BodyDigest: unit.DeclarationDigest, ResultIndex: result, CallSource: call.Source, Witness: carrierFlowTransferWitness{Kind: "flow-returns", Blocks: blocks, BodyDigest: unit.BodyDigest, Signature: unit.Signature}}}
	if a.cap.dependencies[a.c.owner] == nil {
		a.cap.dependencies[a.c.owner] = map[string]bool{}
	}
	a.cap.dependencies[a.c.owner][target] = true
	if depth := a.cap.returnDepth[target] + 1; depth > a.cap.returnDepth[a.c.owner] {
		a.cap.returnDepth[a.c.owner] = depth
	}
	unknowns := []string{}
	for _, input := range call.Inputs {
		for _, reason := range input.Value.Unknowns {
			v.Charge()
			unknowns = append(unknowns, reason)
		}
	}
	return &carrierFlowValue{Origins: []carrierFlowOrigin{transferred}, Unknowns: carrierFlowStrings(unknowns)}, ""
}

// Destination paths are distinct from every origin's source projection.
func carrierAggregatePathKey(s *carrierFlowSolver, path []carrierFlowStep) string {
	tuples := make([][]interface{}, 0, len(path))
	for _, step := range path {
		s.charge()
		index := -1
		if step.Index != nil {
			index = *step.Index
		}
		tuples = append(tuples, []interface{}{step.Kind, step.OwnerType, step.Name, step.Package, index, step.Container})
	}
	var raw bytes.Buffer
	encoder := json.NewEncoder(&raw)
	encoder.SetEscapeHTML(false)
	if encoder.Encode(tuples) != nil {
		panic(carrierFlowLimit{"carrier-aggregate-path-unavailable"})
	}
	return strings.TrimSuffix(raw.String(), "\n")
}
func carrierAggregatePrefix(s *carrierFlowSolver, prefix, path []carrierFlowStep) bool {
	if len(prefix) > len(path) {
		return false
	}
	for i := range prefix {
		s.charge()
		if carrierAggregatePathKey(s, prefix[i:i+1]) != carrierAggregatePathKey(s, path[i:i+1]) {
			return false
		}
	}
	return true
}
func (a *carrierResidentAdapter) aggregateMerger() func(*carrierFlowSolver, []carrierFlowValue) *carrierFlowAggregate {
	if a.cap.Version < 5 {
		return nil
	}
	return a.mergeAggregates
}
func (a *carrierResidentAdapter) rememberAggregateType(typ types.Type) {
	if a.aggregateTypes == nil {
		a.aggregateTypes = map[string]types.Type{}
	}
	a.aggregateTypes[evaluationType(typ)] = typ
}
func (a *carrierResidentAdapter) slotType(v *carrierFlowVisit, slot carrierAdapterSlot) types.Type {
	id, _ := slot.Object["id"].(string)
	object := a.rootObjects[id]
	if object == nil {
		return nil
	}
	typ := object.Type()
	for _, step := range slot.Steps {
		v.Charge()
		typ = carrierAdapterStepType(typ, step)
		if typ == nil {
			return nil
		}
	}
	return typ
}
func (a *carrierResidentAdapter) regionType(s *carrierFlowSolver, typ types.Type, path []carrierFlowStep) types.Type {
	for _, step := range path {
		s.charge()
		if typ == nil {
			return nil
		}
		typ = carrierAdapterStepType(typ, step)
	}
	return typ
}

// Projection first selects the typed destination override. Unaffected base
// origins remain source provenance only and cannot shadow a replaced child.
func (a *carrierResidentAdapter) projectRegion(s *carrierFlowSolver, value carrierFlowValue, path []carrierFlowStep, typ types.Type) carrierFlowValue {
	s.charge()
	if len(path) == 0 {
		return s.join(value)
	}
	projectedType := a.regionType(s, typ, path)
	if projectedType == nil {
		return s.join(carrierFlowUnknown("carrier-aggregate-type-unavailable"))
	}
	if value.Aggregate != nil {
		if value.Aggregate.Type != evaluationType(typ) {
			return s.join(carrierFlowUnknown("carrier-aggregate-type-unavailable"))
		}
		for _, patch := range value.Aggregate.Overrides {
			s.charge()
			if carrierAggregatePrefix(s, patch.Path, path) {
				pType := a.regionType(s, typ, patch.Path)
				out := a.projectRegion(s, patch.Value, path[len(patch.Path):], pType)
				out.Unknowns = carrierFlowStrings(append(out.Unknowns, value.Unknowns...))
				return out
			}
		}
	}
	out := value
	out.Aggregate = nil
	out.Origins = append([]carrierFlowOrigin{}, value.Origins...)
	crossed := false
	for _, step := range path {
		s.charge()
		crossed = crossed || step.Kind == "deref" || (step.Kind == "element" && (step.Container == "slice" || step.Container == "map"))
	}
	for i := range out.Origins {
		s.charge()
		if out.Origins[i].Role == "value-dependency" {
			continue
		}
		out.Origins[i].Steps = append(append([]carrierFlowStep{}, out.Origins[i].Steps...), path...)
		out.Origins[i].CrossedReference = out.Origins[i].CrossedReference || crossed
	}
	if value.Aggregate != nil {
		patches := []carrierFlowOverride{}
		for _, patch := range value.Aggregate.Overrides {
			s.charge()
			if carrierAggregatePrefix(s, path, patch.Path) {
				patches = append(patches, carrierFlowOverride{append([]carrierFlowStep{}, patch.Path[len(path):]...), patch.Value})
			}
		}
		if len(patches) > 0 {
			a.rememberAggregateType(projectedType)
			out.Aggregate = &carrierFlowAggregate{evaluationType(projectedType), patches}
		}
	}
	return s.join(out)
}
func (a *carrierResidentAdapter) mergeAggregates(s *carrierFlowSolver, values []carrierFlowValue) *carrierFlowAggregate {
	var typ types.Type
	name := ""
	paths := map[string][]carrierFlowStep{}
	for _, value := range values {
		if value.Aggregate == nil {
			continue
		}
		s.charge()
		s.aggregateKey(value.Aggregate)
		if name != "" && name != value.Aggregate.Type {
			panic(carrierFlowLimit{"carrier-aggregate-type-unavailable"})
		}
		name = value.Aggregate.Type
		typ = a.aggregateTypes[name]
		for _, patch := range value.Aggregate.Overrides {
			s.charge()
			paths[carrierAggregatePathKey(s, patch.Path)] = patch.Path
		}
	}
	if name == "" {
		return nil
	}
	if typ == nil {
		panic(carrierFlowLimit{"carrier-aggregate-type-unavailable"})
	}
	for _, value := range values {
		a.bindAggregateBase(s, value, typ)
	}
	keys := make([]string, 0, len(paths))
	for key := range paths {
		s.charge()
		keys = append(keys, key)
	}
	s.sortWork(len(keys))
	sort.Strings(keys)
	kept := [][]carrierFlowStep{}
	for _, key := range keys {
		path := paths[key]
		covered := false
		for _, other := range kept {
			if carrierAggregatePrefix(s, other, path) {
				covered = true
				break
			}
		}
		if !covered {
			next := [][]carrierFlowStep{}
			for _, other := range kept {
				if !carrierAggregatePrefix(s, path, other) {
					next = append(next, other)
				}
			}
			kept = append(next, path)
		}
	}
	s.sortWork(len(kept))
	sort.Slice(kept, func(i, j int) bool { return carrierAggregatePathKey(s, kept[i]) < carrierAggregatePathKey(s, kept[j]) })
	overrides := []carrierFlowOverride{}
	for _, path := range kept {
		items := []carrierFlowValue{}
		for _, value := range values {
			items = append(items, a.projectRegion(s, value, path, typ))
		}
		overrides = append(overrides, carrierFlowOverride{append([]carrierFlowStep{}, path...), s.join(items...)})
	}
	out := &carrierFlowAggregate{name, overrides}
	s.aggregateKey(out)
	return out
}

func (a *carrierResidentAdapter) patchRegion(s *carrierFlowSolver, prior carrierFlowValue, typ types.Type, path []carrierFlowStep, written carrierFlowValue) carrierFlowValue {
	s.charge()
	if len(path) == 0 {
		return s.join(written)
	}
	if len(path) > 8 {
		panic(carrierFlowLimit{"carrier-aggregate-path-budget"})
	}
	current := typ
	for _, step := range path {
		s.charge()
		valid := false
		switch x := current.Underlying().(type) {
		case *types.Struct:
			valid = step.Kind == "field" && step.OwnerType == evaluationType(current) && step.Index != nil && *step.Index >= 0 && *step.Index < x.NumFields() && x.Field(*step.Index).Name() == step.Name
		case *types.Array:
			valid = step.Kind == "element" && step.Container == "array" && step.Index != nil && *step.Index >= 0 && int64(*step.Index) < x.Len()
		}
		if !valid {
			return s.join(prior, carrierFlowUnknown("carrier-aggregate-destination-unavailable"))
		}
		current = carrierAdapterStepType(current, step)
	}
	name := evaluationType(typ)
	if name == "unknown" {
		return s.join(prior, carrierFlowUnknown("carrier-aggregate-type-unavailable"))
	}
	a.rememberAggregateType(typ)
	prior = s.join(prior)
	patches := []carrierFlowOverride{}
	inserted := false
	if prior.Aggregate != nil {
		if prior.Aggregate.Type != name {
			panic(carrierFlowLimit{"carrier-aggregate-type-unavailable"})
		}
		for _, old := range prior.Aggregate.Overrides {
			s.charge()
			if carrierAggregatePrefix(s, path, old.Path) {
				continue
			}
			if carrierAggregatePrefix(s, old.Path, path) {
				childType := a.regionType(s, typ, old.Path)
				old.Value = a.patchRegion(s, old.Value, childType, path[len(old.Path):], written)
				inserted = true
			}
			patches = append(patches, old)
		}
	}
	if !inserted {
		patches = append(patches, carrierFlowOverride{append([]carrierFlowStep{}, path...), s.join(written)})
	}
	s.sortWork(len(patches))
	sort.Slice(patches, func(i, j int) bool {
		return carrierAggregatePathKey(s, patches[i].Path) < carrierAggregatePathKey(s, patches[j].Path)
	})
	prior.Aggregate = &carrierFlowAggregate{name, patches}
	s.aggregateKey(prior.Aggregate)
	return s.join(prior)
}

// Unsupported aggregate contexts retain evaluated dependencies without turning
// the residual base or a patched child's source into writable whole storage.
func (a *carrierResidentAdapter) aggregateUnavailable(s *carrierFlowSolver, value carrierFlowValue, reason string) carrierFlowValue {
	s.charge()
	parts := []carrierFlowValue{}
	if value.Aggregate != nil {
		s.aggregateKey(value.Aggregate)
		for _, patch := range value.Aggregate.Overrides {
			parts = append(parts, a.aggregateUnavailable(s, patch.Value, reason))
		}
	}
	value.Aggregate = nil
	for i := range value.Origins {
		s.charge()
		value.Origins[i].Role = "value-dependency"
		value.Origins[i].CrossedReference = false
	}
	value.Unknowns = append(value.Unknowns, reason)
	parts = append(parts, value)
	return s.join(parts...)
}

// A copied base may carry a projection of its original object even when only
// the destination copy's child was read. Retain the exact typed original path
// as slot authority, without emitting an extra read, store or evaluated use.
func (a *carrierResidentAdapter) bindAggregateBase(s *carrierFlowSolver, value carrierFlowValue, typ types.Type) {
	for _, origin := range value.Origins {
		s.charge()
		if origin.Role == "value-dependency" {
			continue
		}
		if origin.Kind == "call-result" {
			bound := false
			if origin.Call != nil && origin.Call.Kind == "qualified-transfer" && origin.Call.Transfer != nil {
				transfer := origin.Call.Transfer
				target := a.cap.resolved[transfer.Function]
				pending, present := a.cap.pending[transfer.Function]
				if target != nil && present && pending.context.signature != nil && transfer.ResultIndex >= 0 && transfer.ResultIndex < pending.context.signature.Results().Len() && transfer.ResultIndex < len(target.ResultTypes) && transfer.Witness.Kind == "flow-returns" && target.DeclarationDigest == transfer.BodyDigest && target.BodyDigest == transfer.Witness.BodyDigest && target.Signature == transfer.Witness.Signature && target.ResultTypes[transfer.ResultIndex] == origin.Type {
					resultType := pending.context.signature.Results().At(transfer.ResultIndex).Type()
					projected := a.regionType(s, resultType, origin.Steps)
					bound = projected != nil && evaluationType(resultType) == origin.Type && evaluationType(projected) == evaluationType(typ)
				}
			}
			if !bound && len(value.Unknowns) == 0 {
				panic(carrierFlowLimit{"carrier-aggregate-call-base-unavailable"})
			}
			continue
		}
		object := a.rootObjects[origin.Root]
		if object == nil || evaluationType(object.Type()) != origin.Type {
			panic(carrierFlowLimit{"carrier-aggregate-base-unavailable"})
		}
		projected := a.regionType(s, object.Type(), origin.Steps)
		if projected == nil || evaluationType(projected) != evaluationType(typ) {
			panic(carrierFlowLimit{"carrier-aggregate-base-type-unavailable"})
		}
		a.projectedSlot(&carrierFlowVisit{solver: s}, object, origin.Steps, projected)
	}
}

// Receiver summaries share the actual CFG transfer. The internal shadow slot
// describes formal-relative object contents; it never changes weak shared-store
// observations into unique heap writes.
func (a *carrierResidentAdapter) prepareReceiver(initial carrierFlowState) {
	a.directReceivers = map[*ast.SelectorExpr]bool{}
	ast.Inspect(a.c.body, func(n ast.Node) bool {
		if n == nil {
			return false
		}
		a.preparation()
		if _, ok := n.(*ast.FuncLit); ok {
			return false
		}
		if c, ok := n.(*ast.CallExpr); ok {
			if sel, ok := evaluationUnparen(c.Fun).(*ast.SelectorExpr); ok {
				if fn, ok := evaluationSelected(c.Fun, a.c.info).(*types.Func); ok {
					target := a.cap.resolved[evaluationFunctionID(fn)]
					if target != nil && (target.ReceiverPoststate != nil && target.ReceiverPoststate.Coverage == "complete" || a.cap.Version >= 7 && (target.ReceiverDispatchPoststate != nil && target.ReceiverDispatchPoststate.Coverage == "complete" || a.cap.callbackReader(target))) {
						a.directReceivers[sel] = true
					}
				}
			}
		}
		return true
	})
	recv := a.c.signature.Recv()
	if recv == nil {
		return
	}
	ptr, ok := recv.Type().Underlying().(*types.Pointer)
	if !ok {
		return
	}
	switch ptr.Elem().Underlying().(type) {
	case *types.Struct, *types.Array:
	default:
		return
	}
	a.receiverObject = recv
	a.receiverType = ptr.Elem()
	a.receiverState = "$receiver-region:" + a.rootSlot(recv)
	base := a.origin(recv)
	for i := range base.Origins {
		base.Origins[i].Steps = []carrierFlowStep{{Kind: "deref"}}
		base.Origins[i].CrossedReference = true
	}
	initial[a.receiverState] = base
	a.rememberAggregateType(a.receiverType)
	allowed := map[*ast.Ident]bool{}
	ast.Inspect(a.c.body, func(n ast.Node) bool {
		if n == nil {
			return false
		}
		a.preparation()
		if assign, ok := n.(*ast.AssignStmt); ok {
			for _, lhs := range assign.Lhs {
				ast.Inspect(lhs, func(child ast.Node) bool {
					if child == nil {
						return false
					}
					a.preparation()
					if id, ok := child.(*ast.Ident); ok && a.c.info.ObjectOf(id) == recv {
						allowed[id] = true
					}
					return true
				})
			}
		}
		return true
	})
	ast.Inspect(a.c.body, func(n ast.Node) bool {
		if n == nil {
			return false
		}
		a.preparation()
		switch x := n.(type) {
		case *ast.Ident:
			if a.c.info.ObjectOf(x) == recv && !allowed[x] {
				a.receiverReasons = append(a.receiverReasons, "carrier-receiver-read-or-escape-unavailable")
			}
		case *ast.CallExpr:
			a.receiverReasons = append(a.receiverReasons, "carrier-receiver-nested-call-unavailable")
		case *ast.FuncLit:
			a.receiverReasons = append(a.receiverReasons, "carrier-receiver-capture-unavailable")
			return false
		case *ast.DeferStmt, *ast.GoStmt, *ast.SendStmt:
			a.receiverReasons = append(a.receiverReasons, "carrier-receiver-lifetime-unavailable")
		case *ast.UnaryExpr:
			if x.Op == token.AND || x.Op == token.ARROW {
				a.receiverReasons = append(a.receiverReasons, "carrier-receiver-address-or-channel-unavailable")
			}
		}
		return true
	})
}
func (a *carrierResidentAdapter) receiverStoreHook() func(*carrierFlowVisit, carrierFlowLocation, carrierFlowValue, ast.Expr) {
	if a.cap.Version < 6 || a.receiverObject == nil {
		return nil
	}
	return func(v *carrierFlowVisit, location carrierFlowLocation, value carrierFlowValue, lhs ast.Expr) {
		obj, path, _, ok := a.path(v, lhs)
		if obj != a.receiverObject {
			if location.Kind == "shared" || obj == nil || (obj.Pkg() != nil && obj.Parent() == obj.Pkg().Scope()) {
				a.receiverReasons = append(a.receiverReasons, "carrier-receiver-other-mutation-unavailable")
			}
			return
		}
		if !ok || len(path) == 0 || path[0].Kind != "deref" {
			a.receiverReasons = append(a.receiverReasons, "carrier-receiver-rebinding-unavailable")
			return
		}
		typ := a.receiverType
		for _, step := range path[1:] {
			v.Charge()
			if step.Kind != "field" && (step.Kind != "element" || step.Container != "array" || step.Index == nil) {
				a.receiverReasons = append(a.receiverReasons, "carrier-receiver-backing-mutation-unavailable")
				return
			}
			typ = carrierAdapterStepType(typ, step)
			if typ == nil {
				a.receiverReasons = append(a.receiverReasons, "carrier-receiver-type-unavailable")
				return
			}
		}
		if location.Ordering != "stable" && location.Ordering != "ordered-call" {
			a.receiverReasons = append(a.receiverReasons, "carrier-receiver-store-order-unavailable")
			return
		}
		a.receiverReasons = append(a.receiverReasons, carrierReceiverValueReasons(value, v.Charge, true)...)
		prior, exists := v.State[a.receiverState]
		if !exists {
			a.receiverReasons = append(a.receiverReasons, "carrier-receiver-state-unavailable")
			return
		}
		v.State[a.receiverState] = a.patchRegion(v.solver, prior, a.receiverType, path[1:], value)
	}
}
func (a *carrierResidentAdapter) finishReceiver() {
	if a.cap.Version < 6 || a.receiverObject == nil {
		return
	}
	p := &carrierReceiverPoststate{Kind: "receiver-region-poststate", Version: 1, ReceiverSlot: a.rootSlot(a.receiverObject), PointeeType: evaluationType(a.receiverType), Coverage: "partial", Exits: []carrierReceiverExit{}, Unknowns: []string{}}
	reasons := append([]string{}, a.receiverReasons...)
	if a.unit.Flow.SolverStatus != "fixed-point" {
		reasons = append(reasons, "carrier-receiver-fixed-point-unavailable")
	}
	for _, r := range a.unit.Flow.Unknowns {
		a.preparation()
		reasons = append(reasons, r)
	}
	for _, block := range a.unit.Flow.Blocks {
		a.preparation()
		state, reachable := a.unit.Flow.after[block.ID]
		if !reachable {
			continue
		}
		if block.Kind != "return" && block.Kind != "exit" {
			continue
		}
		value, ok := state[a.receiverState]
		if !ok {
			reasons = append(reasons, "carrier-receiver-exit-state-unavailable")
			continue
		}
		p.Exits = append(p.Exits, carrierReceiverExit{block.ID, "after-transfer", value})
		reasons = append(reasons, carrierReceiverValueReasons(value, a.preparation, false)...)
	}
	if len(p.Exits) == 0 {
		reasons = append(reasons, "carrier-receiver-normal-exit-unavailable")
	}
	p.Unknowns = carrierFlowStrings(reasons)
	if len(p.Unknowns) == 0 {
		p.Coverage = "complete"
	}
	a.unit.ReceiverPoststate = p
	if a.cap.Version >= 7 {
		a.finishDispatchReceiver(p)
	}
}
func (a *carrierResidentAdapter) receiverLocation(v *carrierFlowVisit, e ast.Expr, sig *types.Signature, before carrierFlowValue) *carrierReceiverLocation {
	if a.cap.Version < 6 || sig == nil || sig.Recv() == nil {
		return nil
	}
	ptr, ok := sig.Recv().Type().Underlying().(*types.Pointer)
	if !ok || !types.Identical(ptr.Elem(), a.c.info.TypeOf(e)) {
		return nil
	}
	obj, path, crossed, ok := a.path(v, e)
	if !ok || crossed || obj == nil || !a.c.ownsObject(obj) || obj.Pkg() != nil && obj.Parent() == obj.Pkg().Scope() {
		return nil
	}
	slot := a.rootSlot(obj)
	if slot == "" || a.slots[slot].Object["kind"] != "local" {
		return nil
	}
	base := evaluationUnparen(e)
	for {
		switch x := base.(type) {
		case *ast.SelectorExpr:
			base = evaluationUnparen(x.X)
		case *ast.IndexExpr:
			base = evaluationUnparen(x.X)
		default:
			goto found
		}
	}
found:
	id, ok := base.(*ast.Ident)
	if !ok || a.c.info.ObjectOf(id) != obj {
		return nil
	}
	reasons := []string{}
	if a.escaped[obj] {
		reasons = append(reasons, "carrier-receiver-local-escape-unavailable")
	}
	for _, step := range path {
		v.Charge()
		if step.Kind != "field" && (step.Kind != "element" || step.Container != "array" || step.Index == nil) {
			reasons = append(reasons, "carrier-receiver-location-path-unavailable")
		}
	}
	coverage := "complete"
	if len(reasons) > 0 {
		coverage = "partial"
	}
	return &carrierReceiverLocation{Kind: "caller-local-receiver", Version: 1, Source: carrierAdapterSource(a.c, e), Identifier: carrierAdapterSource(a.c, id), Slot: slot, Path: path, PointeeType: evaluationType(ptr.Elem()), Adjustment: "implicit-address", Before: before, Coverage: coverage, Unknowns: carrierFlowStrings(reasons)}
}
func (a *carrierResidentAdapter) receiverSubstitute(v *carrierFlowVisit, value carrierFlowValue, target *carrierAdapterUnit, call *carrierAdapterCall, typ types.Type, depth int) (carrierFlowValue, bool) {
	v.Charge()
	if depth > 8 {
		return carrierFlowValue{}, false
	}
	out := carrierFlowValue{Origins: []carrierFlowOrigin{}, Unknowns: append([]string{}, value.Unknowns...)}
	for _, origin := range value.Origins {
		v.Charge()
		var slot *carrierAdapterSlot
		for i := range target.Slots {
			v.Charge()
			if target.Slots[i].ID == origin.Root {
				slot = &target.Slots[i]
				break
			}
		}
		if slot == nil || slot.Object["kind"] != "formal" {
			return carrierFlowValue{}, false
		}
		kind, _ := slot.Object["formalKind"].(string)
		steps := origin.Steps
		var actual carrierFlowValue
		var actualType types.Type
		if kind == "receiver" {
			if len(steps) == 0 || steps[0].Kind != "deref" {
				return carrierFlowValue{}, false
			}
			actual = call.ReceiverLocation.Before
			steps = steps[1:]
			actualType = a.cap.pending[target.Owner].context.signature.Recv().Type().Underlying().(*types.Pointer).Elem()
		} else if kind == "argument" {
			idx, ok := slot.Object["index"].(int)
			if !ok {
				return carrierFlowValue{}, false
			}
			found := false
			for _, input := range call.Inputs {
				v.Charge()
				if input.Formal["kind"] == "argument" && input.Formal["index"] == idx {
					actual = input.Value
					found = true
					break
				}
			}
			if !found {
				return carrierFlowValue{}, false
			}
			actualType = a.cap.pending[target.Owner].context.signature.Params().At(idx).Type()
		} else {
			return carrierFlowValue{}, false
		}
		a.rememberAggregateType(actualType)
		part := a.projectRegion(v.solver, actual, steps, actualType)
		if origin.Role == "value-dependency" {
			part = a.valueDependencies(v, part)
		}
		out = v.solver.join(out, part)
	}
	if value.Aggregate != nil {
		a.rememberAggregateType(typ)
		for _, patch := range value.Aggregate.Overrides {
			v.Charge()
			leaf := a.regionType(v.solver, typ, patch.Path)
			if leaf == nil {
				return carrierFlowValue{}, false
			}
			child, ok := a.receiverSubstitute(v, patch.Value, target, call, leaf, depth+len(patch.Path))
			if !ok {
				return carrierFlowValue{}, false
			}
			out = a.patchRegion(v.solver, out, typ, patch.Path, child)
		}
	}
	return v.solver.join(out), true
}
func (a *carrierResidentAdapter) applyReceiver(v *carrierFlowVisit, call *carrierAdapterCall) {
	if a.cap.Version < 6 || a.cap.registry == nil || call.ReceiverLocation == nil || call.ReceiverLocation.Coverage != "complete" || call.Target == nil || len(call.Unknowns) > 0 {
		return
	}
	target := a.cap.resolved[*call.Target]
	record := a.cap.registry[*call.Target]
	pending, ok := a.cap.pending[*call.Target]
	if !ok || target == nil || record == nil || target.ReceiverPoststate == nil || target.ReceiverPoststate.Coverage != "complete" || target.Signature == "unknown" || target.Signature != call.Signature || record["bodyDigest"] != target.DeclarationDigest || a.cap.cycles[*call.Target] || a.cap.cycles[a.c.owner] {
		return
	}
	ptr, ok := pending.context.signature.Recv().Type().Underlying().(*types.Pointer)
	if !ok || evaluationType(ptr.Elem()) != call.ReceiverLocation.PointeeType {
		return
	}
	values := []carrierFlowValue{}
	exits := []int{}
	for _, exit := range target.ReceiverPoststate.Exits {
		v.Charge()
		value, ok := a.receiverSubstitute(v, exit.Value, target, call, ptr.Elem(), 0)
		if !ok {
			return
		}
		values = append(values, value)
		exits = append(exits, exit.Block)
	}
	if len(values) == 0 {
		return
	}
	value := v.solver.join(values...)
	location := call.ReceiverLocation
	// Only the exact caller-local object is restored. All ordinary callee and
	// other-state havoc remains, and the substituted pre-call unknowns survive.
	obj := a.rootObjects[location.Slot]
	if obj == nil {
		return
	}
	a.bindReceiverRegion(v, obj, location.Path, ptr.Elem(), value)
	slot := a.projectedSlot(v, obj, location.Path, ptr.Elem())
	parent := ""
	if p := a.slots[slot].Parent; p != nil {
		parent = *p
	}
	v.Store(carrierFlowLocation{Slot: slot, Parent: parent, Strong: true, Kind: "direct"}, value)
	domain, _ := record["domain"].(string)
	call.ReceiverTransfer = &carrierReceiverTransfer{Kind: "receiver-region-transfer", Version: 1, Target: map[string]string{"domain": domain, "authority": a.cap.authority, "function": target.Owner}, DeclarationDigest: target.DeclarationDigest, BodyDigest: target.BodyDigest, Signature: target.Signature, Exits: exits}
	if a.cap.dependencies[a.c.owner] == nil {
		a.cap.dependencies[a.c.owner] = map[string]bool{}
	}
	a.cap.dependencies[a.c.owner][target.Owner] = true
}

func (a *carrierResidentAdapter) receiverInitialize() func(*carrierFlowVisit) {
	if a.cap.Version < 6 || a.receiverObject == nil {
		return nil
	}
	return func(v *carrierFlowVisit) {
		a.projectedSlot(v, a.receiverObject, []carrierFlowStep{{Kind: "deref"}}, a.receiverType)
	}
}

// Transferred destination paths need the same typed slot authority as paths
// visited directly in the caller. This records no evaluation or storage use.
func (a *carrierResidentAdapter) bindReceiverRegion(v *carrierFlowVisit, obj types.Object, path []carrierFlowStep, typ types.Type, value carrierFlowValue) {
	v.Charge()
	if value.Aggregate == nil {
		return
	}
	for _, override := range value.Aggregate.Overrides {
		v.Charge()
		leaf := a.regionType(v.solver, typ, override.Path)
		if leaf == nil {
			panic(carrierFlowLimit{"carrier-receiver-region-type-unavailable"})
		}
		steps := append(append([]carrierFlowStep{}, path...), override.Path...)
		if len(steps) > 8 {
			panic(carrierFlowLimit{"carrier-receiver-region-depth-budget"})
		}
		a.projectedSlot(v, obj, steps, leaf)
		a.bindReceiverRegion(v, obj, steps, leaf, override.Value)
	}
}

// The semantic guard follows the same bounded aggregate tree as value
// delivery. A nested overlay cannot hide a shared load or unknown premise.
func carrierReceiverValueReasons(value carrierFlowValue, charge func(), shared bool) []string {
	reasons := []string{}
	count := 0
	var walk func(carrierFlowValue, int)
	walk = func(value carrierFlowValue, depth int) {
		charge()
		if depth > 8 {
			panic(carrierFlowLimit{"carrier-receiver-region-depth-budget"})
		}
		for _, reason := range value.Unknowns {
			charge()
			reasons = append(reasons, reason)
		}
		for _, origin := range value.Origins {
			charge()
			for _, step := range origin.Steps {
				charge()
				if shared && (step.Kind == "deref" || step.Kind == "element" && (step.Container == "slice" || step.Container == "map")) {
					reasons = append(reasons, "carrier-receiver-shared-rhs-unavailable")
				}
			}
		}
		if value.Dispatch != nil {
			reasons = append(reasons, value.Dispatch.Unknowns...)
			for _, item := range value.Dispatch.Alternatives {
				charge()
				for _, child := range []*carrierFlowValue{item.Receiver, item.Payload} {
					if child != nil {
						count++
						if count > 64 {
							panic(carrierFlowLimit{"carrier-receiver-region-override-budget"})
						}
						walk(*child, depth+1)
					}
				}
			}
		}
		if value.Aggregate != nil {
			for _, override := range value.Aggregate.Overrides {
				charge()
				count++
				if count > 64 {
					panic(carrierFlowLimit{"carrier-receiver-region-override-budget"})
				}
				walk(override.Value, depth+len(override.Path))
			}
		}
	}
	walk(value, 0)
	return carrierFlowStrings(reasons)
}

// Requested scheduling is acquisition metadata, separate from the unchanged
// carrier inference capability. Historical descriptors nominate work only.
type carrierDemandUnit struct {
	Source     string  `json:"source"`
	Owner      string  `json:"owner"`
	Path       string  `json:"path"`
	FileDigest string  `json:"fileDigest"`
	EntryID    *string `json:"entryId"`
}
type carrierDemandRequest struct {
	Kind                  string              `json:"kind"`
	Version               int                 `json:"version"`
	Revision              string              `json:"revision"`
	Compiler              string              `json:"compiler"`
	Target                string              `json:"target"`
	BuildDigest           string              `json:"buildDigest"`
	SourceInventoryDigest string              `json:"sourceInventoryDigest"`
	Units                 []carrierDemandUnit `json:"units"`
}
type carrierDemandOutcome struct {
	Unit   carrierDemandUnit `json:"unit"`
	Status string            `json:"status"`
	Reason *string           `json:"reason"`
}
type carrierDemandState struct {
	request     carrierDemandRequest
	digest      string
	rawBytes    int
	outcomes    map[string]*carrierDemandOutcome
	seen        map[string]bool
	eligible    map[string]bool
	unrequested int
}
type carrierDemandReceipt struct{ cap *carrierAdapterCapability }

func carrierDemandHash(value string) bool {
	if len(value) != 71 || !strings.HasPrefix(value, "sha256:") {
		return false
	}
	for _, c := range value[7:] {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}
func carrierDemandHex(value string) bool {
	for _, c := range value {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return value != ""
}
func readCarrierDemand() *carrierDemandState {
	path := os.Getenv("PW_GO_CARRIER_FLOW_DEMAND")
	if path == "" {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		panic(err)
	}
	raw, err := io.ReadAll(io.LimitReader(f, 262145))
	f.Close()
	if err != nil || len(raw) > 262144 {
		panic("carrier demand exceeds metadata bound")
	}
	var request carrierDemandRequest
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&request) != nil {
		panic("invalid carrier demand")
	}
	var extra interface{}
	if decoder.Decode(&extra) != io.EOF {
		panic("carrier demand has trailing value")
	}
	if request.Kind != "GoCarrierDemand" || request.Version != 1 || (len(request.Revision) != 40 && len(request.Revision) != 64) || !carrierDemandHex(request.Revision) || request.Compiler == "" || request.Target == "" || !carrierDemandHash(request.BuildDigest) || !carrierDemandHash(request.SourceInventoryDigest) || len(request.Units) < 1 || len(request.Units) > 32 {
		panic("unsupported carrier demand")
	}
	seen := map[string]bool{}
	for _, unit := range request.Units {
		if unit.Source != "compiler" && unit.Source != "dependency-effects" && unit.Source != "repository-effects" {
			panic("foreign carrier demand family")
		}
		if len(unit.Owner) == 0 || len(unit.Owner) > 2048 || !strings.Contains(unit.Owner, "#") || len(unit.Path) == 0 || len(unit.Path) > 2048 || strings.HasPrefix(unit.Path, "/") || strings.ContainsAny(unit.Path, "\\\x00\r\n") || !carrierDemandHash(unit.FileDigest) {
			panic("invalid carrier demand source")
		}
		for _, part := range strings.Split(unit.Path, "/") {
			if part == "" || part == "." || part == ".." {
				panic("invalid carrier demand path")
			}
		}
		if unit.Source == "compiler" {
			if unit.EntryID == nil || len(*unit.EntryID) != 64 || !carrierDemandHex(*unit.EntryID) {
				panic("carrier demand lacks entry identity")
			}
		} else if unit.EntryID != nil {
			panic("external carrier demand has compiler entry")
		}
		key := unit.Source + "\x00" + unit.Owner
		if seen[key] {
			panic("duplicate carrier demand owner")
		}
		seen[key] = true
	}
	return &carrierDemandState{request: request, digest: evaluationDigest(raw), rawBytes: len(raw), outcomes: map[string]*carrierDemandOutcome{}, seen: map[string]bool{}, eligible: map[string]bool{}}
}
func (cap *carrierAdapterCapability) demandSource() string {
	if cap.authority != "" {
		return cap.authority
	}
	return "compiler"
}
func (cap *carrierAdapterCapability) demandUnit(owner string) *carrierDemandUnit {
	if cap == nil || cap.demand == nil {
		return nil
	}
	source := cap.demandSource()
	for i := range cap.demand.request.Units {
		unit := &cap.demand.request.Units[i]
		if unit.Source == source && unit.Owner == owner {
			return unit
		}
	}
	return nil
}
func (cap *carrierAdapterCapability) demandResult(owner, status, reason string) {
	unit := cap.demandUnit(owner)
	if unit == nil {
		return
	}
	var message *string
	if reason != "" {
		message = &reason
	}
	cap.demand.outcomes[owner] = &carrierDemandOutcome{*unit, status, message}
}
func (cap *carrierAdapterCapability) demandWant(owner string) bool {
	if cap == nil || cap.demand == nil {
		return true
	}
	if cap.demandUnit(owner) != nil || cap.demand.eligible[owner] {
		return true
	}
	if !cap.demand.seen[owner] {
		cap.demand.seen[owner] = true
		cap.demand.unrequested++
	}
	return false
}
func (cap *carrierAdapterCapability) demandMatch(context *evaluationContext, entryID *string) bool {
	if !cap.demandWant(context.owner) {
		return false
	}
	unit := cap.demandUnit(context.owner)
	if unit == nil {
		return true
	}
	matched := unit.Path == context.path && unit.FileDigest == context.fileDigest
	if unit.EntryID != nil {
		matched = matched && entryID != nil && *unit.EntryID == *entryID
	}
	if !matched {
		cap.demandResult(context.owner, "prerequisite-unavailable", "carrier-request-source-mismatch")
		return false
	}
	return true
}
func (cap *carrierAdapterCapability) verifyDemandContext(compiler, target string, sources map[string]string) {
	if cap == nil || cap.demand == nil {
		return
	}
	names := []string{}
	for path := range sources {
		names = append(names, path)
	}
	sort.Strings(names)
	pairs := [][2]string{}
	for _, path := range names {
		pairs = append(pairs, [2]string{path, sources[path]})
	}
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	if encoder.Encode(pairs) != nil {
		panic("carrier source inventory encoding failed")
	}
	text := strings.TrimSuffix(encoded.String(), "\n")
	text = strings.ReplaceAll(strings.ReplaceAll(text, "\\u2028", "\u2028"), "\\u2029", "\u2029")
	request := cap.demand.request
	if request.Compiler != compiler || request.Target != target || request.SourceInventoryDigest != evaluationDigest([]byte(text)) {
		panic("carrier demand differs from current compiler/source inventory")
	}
}

// Only already analyzed effect-call edges nominate prerequisite contexts. Any
// missing or overflowing prerequisite remains unavailable to the existing solver.
func (cap *carrierAdapterCapability) planDemandPrerequisites() {
	if cap == nil || cap.demand == nil {
		return
	}
	pending := []string{}
	for _, u := range cap.demand.request.Units {
		if u.Source == cap.demandSource() {
			pending = append(pending, u.Owner)
			cap.demand.eligible[u.Owner] = true
		}
	}
	for len(pending) > 0 {
		owner := pending[0]
		pending = pending[1:]
		if !cap.planningCharge() {
			return
		}
		record := cap.registry[owner]
		if record == nil {
			continue
		}
		calls, _ := record["calls"].([]interface{})
		targets := []string{}
		for _, call := range calls {
			if !cap.planningCharge() {
				return
			}
			target := ""
			switch v := call.(type) {
			case string:
				target = v
			case map[string]interface{}:
				target, _ = v["function"].(string)
			}
			if target != "" {
				targets = append(targets, target)
			}
		}
		sort.Strings(targets)
		for _, target := range targets {
			if cap.demand.eligible[target] {
				continue
			}
			if len(cap.demand.eligible) >= carrierAdapterMaxUnits {
				continue
			}
			cap.demand.eligible[target] = true
			pending = append(pending, target)
		}
	}
}
func (cap *carrierAdapterCapability) demandReceipt() interface{} {
	if cap == nil || cap.demand == nil {
		return nil
	}
	return carrierDemandReceipt{cap}
}
func (r carrierDemandReceipt) MarshalJSON() ([]byte, error) {
	cap := r.cap
	state := cap.demand
	outcomes := []carrierDemandOutcome{}
	admitted := map[string]bool{}
	for _, unit := range cap.Units {
		admitted[unit.Owner] = true
	}
	for _, unit := range state.request.Units {
		if unit.Source != cap.demandSource() {
			continue
		}
		outcome := carrierDemandOutcome{Unit: unit, Status: "prerequisite-unavailable"}
		reason := "carrier-request-owner-unavailable"
		outcome.Reason = &reason
		if current := state.outcomes[unit.Owner]; current != nil {
			outcome = *current
		}
		if admitted[unit.Owner] {
			outcome.Status = "admitted"
			outcome.Reason = nil
		} else if outcome.Status == "admitted" {
			outcome.Status = "native-delivery-omitted"
			reason := "carrier-request-delivery-budget"
			outcome.Reason = &reason
		}
		outcomes = append(outcomes, outcome)
	}
	sort.Slice(outcomes, func(i, j int) bool { return outcomes[i].Unit.Owner < outcomes[j].Unit.Owner })
	return json.Marshal(map[string]interface{}{"kind": "GoCarrierDemandReceipt", "version": 1, "digest": state.digest, "source": cap.demandSource(), "scope": map[string]interface{}{"revision": state.request.Revision, "compiler": state.request.Compiler, "target": state.request.Target, "buildDigest": state.request.BuildDigest, "sourceInventoryDigest": state.request.SourceInventoryDigest}, "requested": len(outcomes), "unrequestedCount": state.unrequested, "outcomes": outcomes, "omittedOutcomeCount": 0})
}

// Capability 7 uses the existing resident CFG/state. Callable membership is a
// separate component: reference backing uncertainty never invents a target.
func carrierDispatchType(t types.Type) string {
	if t == nil {
		return ""
	}
	switch x := t.Underlying().(type) {
	case *types.Signature:
		return "function"
	case *types.Interface:
		return "interface"
	case *types.Array:
		if _, ok := x.Elem().Underlying().(*types.Signature); ok {
			return "elements"
		}
	case *types.Slice:
		if _, ok := x.Elem().Underlying().(*types.Signature); ok {
			return "elements"
		}
	}
	return ""
}
func carrierDispatchSource(d *evaluationDeclaration) *carrierFlowSource {
	if d == nil {
		return nil
	}
	r := d.Source
	return &carrierFlowSource{d.Path, d.FileDigest, r.StartOffset, r.EndOffset, r.StartLine, r.EndLine, r.StartColumn, r.EndColumn}
}
func (a *carrierResidentAdapter) symbolicDispatch(value carrierFlowValue, kind, slot string, typ types.Type, construction carrierFlowSource) carrierFlowValue {
	value.Dispatch = &carrierDispatchValue{Kind: kind, Alternatives: []carrierDispatchAlternative{{Kind: "formal", Slot: slot, Type: evaluationType(typ), Construction: construction}}, Unknowns: []string{}}
	return value
}
func (a *carrierResidentAdapter) dispatchMerger() func(*carrierFlowSolver, []carrierFlowValue) *carrierDispatchValue {
	if a.cap.Version < 7 {
		return nil
	}
	return a.mergeDispatch
}
func (a *carrierResidentAdapter) mergeDispatch(s *carrierFlowSolver, values []carrierFlowValue) *carrierDispatchValue {
	var out *carrierDispatchValue
	items := map[string]carrierDispatchAlternative{}
	for _, value := range values {
		if value.Dispatch == nil {
			continue
		}
		d := value.Dispatch
		s.charge()
		if out == nil {
			out = &carrierDispatchValue{Kind: d.Kind, Alternatives: []carrierDispatchAlternative{}, Unknowns: []string{}}
		}
		if d.Kind != out.Kind {
			out.Unknowns = append(out.Unknowns, "dispatch-kind-unavailable")
		}
		out.NilPossible = out.NilPossible || d.NilPossible
		out.Unknowns = append(out.Unknowns, d.Unknowns...)
		for _, item := range d.Alternatives {
			s.charge()
			if item.Receiver != nil {
				copy := s.join(*item.Receiver)
				item.Receiver = &copy
			}
			if item.Payload != nil {
				copy := s.join(*item.Payload)
				item.Payload = &copy
			}
			raw, _ := json.Marshal(item)
			items[string(raw)] = item
		}
	}
	if out == nil {
		return nil
	}
	for _, value := range values {
		if value.Dispatch == nil {
			out.Unknowns = append(out.Unknowns, "dispatch-reaching-value-unavailable")
			out.Unknowns = append(out.Unknowns, value.Unknowns...)
		}
	}
	keys := []string{}
	for key := range items {
		keys = append(keys, key)
	}
	s.sortWork(len(keys))
	sort.Strings(keys)
	if len(keys) > 16 {
		keys = keys[:16]
		out.Unknowns = append(out.Unknowns, "dispatch-alternative-budget")
	}
	for _, key := range keys {
		out.Alternatives = append(out.Alternatives, items[key])
	}
	out.Unknowns = carrierFlowStrings(out.Unknowns)
	s.dispatchKey(out)
	return out
}
func (a *carrierResidentAdapter) dispatchPreserver() func(string, string, carrierFlowValue) bool {
	if a.cap.Version < 7 {
		return nil
	}
	return func(slot, reason string, value carrierFlowValue) bool {
		if reason != "carrier-call-effects-unavailable" && reason != "carrier-address-escape" {
			return false
		}
		if strings.HasPrefix(slot, "$range:") && value.Dispatch != nil && value.Dispatch.Kind == "elements" && len(value.Dispatch.Unknowns) == 0 {
			for _, item := range value.Dispatch.Alternatives {
				if item.Kind != "function" && item.Kind != "formal" || item.Receiver != nil || item.Kind == "function" && len(value.Origins) > 0 {
					return false
				}
			}
			return true
		}
		item, ok := a.slots[slot]
		if !ok || item.Parent != nil || item.Object["kind"] != "local" {
			return false
		}
		obj := a.rootObjects[slot]
		if obj == nil || a.escaped[obj] {
			return false
		}
		return carrierDispatchType(obj.Type()) == "function" || carrierDispatchType(obj.Type()) == "interface"
	}
}
func (a *carrierResidentAdapter) functionValue(v *carrierFlowVisit, fn *types.Func, expression ast.Expr, receiver *carrierFlowValue, passing string) carrierFlowValue {
	v.Charge()
	unknown := []string{}
	sig, ok := fn.Type().(*types.Signature)
	if !ok || sig.TypeParams() != nil && sig.TypeParams().Len() > 0 || sig.RecvTypeParams() != nil && sig.RecvTypeParams().Len() > 0 {
		unknown = append(unknown, "dispatch-signature-unavailable")
	}
	if ok {
		a.cap.dispatchFunctions[evaluationFunctionID(fn)] = sig
	}
	name := evaluationType(fn.Type())
	if name == "unknown" {
		unknown = append(unknown, "dispatch-signature-unavailable")
	}
	decl := carrierDispatchSource(a.c.declaration(fn))
	if decl == nil {
		unknown = append(unknown, "dispatch-declaration-unavailable")
	}
	if passing == "unavailable" {
		unknown = append(unknown, "dispatch-receiver-capture-unavailable")
	}
	item := carrierDispatchAlternative{Kind: "function", Target: evaluationFunctionID(fn), Signature: name, Declaration: decl, Construction: carrierAdapterSource(a.c, expression), Receiver: receiver, ReceiverPassing: passing}
	return carrierFlowValue{Origins: []carrierFlowOrigin{}, Unknowns: []string{}, Dispatch: &carrierDispatchValue{Kind: "function", Alternatives: []carrierDispatchAlternative{item}, Unknowns: unknown}}
}
func (a *carrierResidentAdapter) dispatchCoercer() func(*carrierFlowVisit, ast.Expr, ast.Expr, carrierFlowValue) carrierFlowValue {
	if a.cap.Version < 7 {
		return nil
	}
	return func(v *carrierFlowVisit, lhs, rhs ast.Expr, value carrierFlowValue) carrierFlowValue {
		dest := a.c.info.TypeOf(lhs)
		var from types.Type
		if rhs != nil {
			from = a.c.info.TypeOf(rhs)
		}
		expression := rhs
		if expression == nil {
			expression = lhs
		}
		if rhs == nil && len(value.Unknowns) == 0 && len(value.Origins) == 0 {
			value = a.zeroDispatch(v, dest, expression, 0)
		} else {
			value = a.coerceDispatch(v, dest, from, expression, value)
		}
		if obj, path, _, ok := a.path(v, lhs); ok && obj != nil && value.Aggregate != nil {
			a.bindReceiverRegion(v, obj, path, dest, value)
		}
		return value
	}
}
func (a *carrierResidentAdapter) coerceDispatch(v *carrierFlowVisit, dest, from types.Type, expression ast.Expr, value carrierFlowValue) carrierFlowValue {
	if dest == nil || from == nil {
		return value
	}
	v.Charge()
	if _, ok := dest.Underlying().(*types.Interface); !ok {
		return value
	}
	if _, ok := from.Underlying().(*types.Interface); ok {
		return value
	}
	if basic, ok := from.Underlying().(*types.Basic); ok && basic.Kind() == types.UntypedNil {
		return carrierFlowValue{Origins: value.Origins, Unknowns: value.Unknowns, Dispatch: &carrierDispatchValue{Kind: "interface", Alternatives: []carrierDispatchAlternative{}, NilPossible: true, Unknowns: []string{}}}
	}
	name := evaluationType(from)
	a.cap.dispatchTypes[name] = from
	var decl *carrierFlowSource
	typ := from
	if p, ok := typ.(*types.Pointer); ok {
		typ = p.Elem()
	}
	if named, ok := typ.(*types.Named); ok {
		decl = carrierDispatchSource(a.c.declaration(named.Obj()))
	}
	unknown := []string{}
	if name == "unknown" || decl == nil {
		unknown = append(unknown, "dispatch-dynamic-type-declaration-unavailable")
	}
	copy := v.solver.join(value)
	copy.Dispatch = nil
	if copy.Aggregate != nil {
		copy = a.aggregateUnavailable(v.solver, copy, "dispatch-interface-payload-region-unavailable")
	}
	value.Aggregate = nil
	value.Dispatch = &carrierDispatchValue{Kind: "interface", Alternatives: []carrierDispatchAlternative{{Kind: "concrete", Type: name, Declaration: decl, Construction: carrierAdapterSource(a.c, expression), Payload: &copy}}, Unknowns: unknown}
	return value
}
func (a *carrierResidentAdapter) zeroDispatch(v *carrierFlowVisit, t types.Type, e ast.Expr, depth int) carrierFlowValue {
	v.Charge()
	value := carrierFlowValue{Origins: []carrierFlowOrigin{}, Unknowns: []string{}}
	if t == nil || depth > 8 {
		return carrierFlowUnknown("dispatch-zero-type-unavailable")
	}
	kind := carrierDispatchType(t)
	if kind != "" {
		value.Dispatch = &carrierDispatchValue{Kind: kind, Alternatives: []carrierDispatchAlternative{}, NilPossible: kind != "elements", Unknowns: []string{}}
		if array, ok := t.Underlying().(*types.Array); ok && array.Len() > 0 {
			value.Dispatch.NilPossible = true
		}
		return value
	}
	if structure, ok := t.Underlying().(*types.Struct); ok {
		a.rememberAggregateType(t)
		for i := 0; i < structure.NumFields(); i++ {
			field := structure.Field(i)
			child := a.zeroDispatch(v, field.Type(), e, depth+1)
			if child.Dispatch == nil && child.Aggregate == nil {
				continue
			}
			idx := i
			step := carrierFlowStep{Kind: "field", OwnerType: evaluationType(t), Name: field.Name(), Index: &idx}
			if field.Pkg() != nil {
				step.Package = field.Pkg().Path()
			}
			value = a.patchRegion(v.solver, value, t, []carrierFlowStep{step}, child)
		}
	}
	return value
}
func (a *carrierResidentAdapter) dispatchComposite(v *carrierFlowVisit, x *ast.CompositeLit) (carrierFlowValue, bool) {
	typ := a.c.info.TypeOf(x)
	if typ == nil {
		return carrierFlowValue{}, false
	}
	kind := carrierDispatchType(typ)
	if kind == "elements" {
		value := carrierFlowValue{Origins: []carrierFlowOrigin{}, Unknowns: []string{}, Dispatch: &carrierDispatchValue{Kind: "elements", Alternatives: []carrierDispatchAlternative{}, Unknowns: []string{}}}
		for _, element := range x.Elts {
			expr := element
			if kv, ok := element.(*ast.KeyValueExpr); ok {
				a.one(v, kv.Key)
				expr = kv.Value
			}
			part := a.one(v, expr)
			if part.Dispatch != nil {
				part = v.solver.join(part)
				part.Dispatch.Kind = "elements"
			}
			value = v.solver.join(value, part)
		}
		return value, true
	}
	structure, ok := typ.Underlying().(*types.Struct)
	if !ok {
		return carrierFlowValue{}, false
	}
	value := a.zeroDispatch(v, typ, x, 0)
	value.Unknowns = append(value.Unknowns, "carrier-composite-storage-unavailable")
	for i, element := range x.Elts {
		index := i
		expr := element
		if kv, ok := element.(*ast.KeyValueExpr); ok {
			expr = kv.Value
			index = -1
			if id, ok := kv.Key.(*ast.Ident); ok {
				for j := 0; j < structure.NumFields(); j++ {
					v.Charge()
					if a.c.info.ObjectOf(id) == structure.Field(j) {
						index = j
						break
					}
				}
			}
		}
		child := a.one(v, expr)
		if index < 0 || index >= structure.NumFields() {
			value.Unknowns = append(value.Unknowns, "dispatch-composite-field-unavailable")
			continue
		}
		field := structure.Field(index)
		idx := index
		step := carrierFlowStep{Kind: "field", OwnerType: evaluationType(typ), Name: field.Name(), Index: &idx}
		if field.Pkg() != nil {
			step.Package = field.Pkg().Path()
		}
		value = a.patchRegion(v.solver, value, typ, []carrierFlowStep{step}, child)
	}
	// A literal is an expression, not necessarily a resident storage object.
	// Keep field carriers only when the already-recorded typed slot chains can
	// bind every emitted override. Otherwise retain its evaluated dependencies
	// and explicit uncertainty; the reader must not infer a missing slot.
	if value.Aggregate != nil && !a.aggregateSlotAuthority(v.solver, value.Aggregate) {
		value = a.aggregateUnavailable(v.solver, value, "carrier-aggregate-slot-authority-unavailable")
	}
	return value, true
}

func (a *carrierResidentAdapter) aggregateSlotAuthority(s *carrierFlowSolver, aggregate *carrierFlowAggregate) bool {
	for _, patch := range aggregate.Overrides {
		types := map[string]bool{}
		for _, parent := range a.slots {
			if parent.Type != aggregate.Type || len(parent.Unknowns) != 0 {
				continue
			}
			path := append(append([]carrierFlowStep{}, parent.Steps...), patch.Path...)
			key := carrierAggregatePathKey(s, path)
			for _, child := range a.slots {
				if len(child.Unknowns) == 0 && child.Object["id"] == parent.Object["id"] && len(child.Steps) == len(path) && carrierAggregatePathKey(s, child.Steps) == key {
					types[child.Type] = true
				}
			}
		}
		if len(types) != 1 {
			return false
		}
	}
	return true
}
func (a *carrierResidentAdapter) dispatchAppend(v *carrierFlowVisit, call *ast.CallExpr) (carrierFlowValue, bool) {
	if carrierDispatchType(a.c.info.TypeOf(call)) != "elements" || len(call.Args) < 2 {
		return carrierFlowValue{}, false
	}
	value := a.one(v, call.Args[0])
	for _, arg := range call.Args[1:] {
		part := a.one(v, arg)
		if part.Dispatch != nil {
			part = v.solver.join(part)
			part.Dispatch.Kind = "elements"
		}
		value = v.solver.join(value, part)
	}
	value.Unknowns = carrierFlowStrings(append(value.Unknowns, "carrier-append-storage-unavailable"))
	return value, true
}
func (a *carrierResidentAdapter) dispatchCall(v *carrierFlowVisit, call *ast.CallExpr, selector *ast.SelectorExpr, value carrierFlowValue, inputs []carrierAdapterInput) *carrierDispatchCall {
	out := &carrierDispatchCall{Value: v.solver.join(value), Kind: "function", Coverage: "partial", Unknowns: []string{}, Alternatives: []carrierDispatchTarget{}}
	if selector != nil {
		out.Kind = "interface"
	}
	d := value.Dispatch
	if d == nil {
		out.Unknowns = []string{"dispatch-value-unavailable"}
		return out
	}
	out.NilPossible = d.NilPossible
	out.Unknowns = append(out.Unknowns, d.Unknowns...)
	if d.Kind == "elements" {
		out.Kind = "callback"
	}
	for _, item := range d.Alternatives {
		v.Charge()
		candidate := item
		if selector != nil {
			if item.Kind != "concrete" || item.Payload == nil {
				out.Unknowns = append(out.Unknowns, "dispatch-symbolic-type-unavailable")
				continue
			}
			typ := a.cap.dispatchTypes[item.Type]
			if typ == nil {
				out.Unknowns = append(out.Unknowns, "dispatch-dynamic-type-unavailable")
				continue
			}
			selection := types.NewMethodSet(typ).Lookup(evaluationSelection(a.c.info, selector).Obj().Pkg(), selector.Sel.Name)
			if selection == nil || len(selection.Index()) != 1 {
				out.Unknowns = append(out.Unknowns, "dispatch-method-selection-unavailable")
				continue
			}
			fn, ok := selection.Obj().(*types.Func)
			if !ok {
				out.Unknowns = append(out.Unknowns, "dispatch-method-selection-unavailable")
				continue
			}
			passing := "value"
			sig, _ := fn.Type().(*types.Signature)
			if sig == nil || sig.Recv() == nil || !types.Identical(typ, sig.Recv().Type()) {
				passing = "unavailable"
			} else if _, ok := typ.Underlying().(*types.Pointer); ok {
				passing = "pointer"
			}
			result := a.functionValue(v, fn, selector, item.Payload, passing)
			candidate = result.Dispatch.Alternatives[0]
			out.Unknowns = append(out.Unknowns, result.Dispatch.Unknowns...)
		}
		if candidate.Kind != "function" {
			out.Unknowns = append(out.Unknowns, "dispatch-symbolic-function-unavailable")
			continue
		}
		actual, _ := a.c.info.TypeOf(call.Fun).Underlying().(*types.Signature)
		targetSignature := a.cap.dispatchFunctions[candidate.Target]
		if actual == nil || targetSignature == nil || !types.Identical(actual, targetSignature) {
			out.Unknowns = append(out.Unknowns, "dispatch-call-signature-unavailable")
		}
		if candidate.Signature == "unknown" || candidate.Declaration == nil {
			out.Unknowns = append(out.Unknowns, "dispatch-target-authority-unavailable")
		}
		row := carrierDispatchTarget{Target: candidate.Target, Signature: candidate.Signature, Declaration: candidate.Declaration, Construction: candidate.Construction, ReceiverPassing: candidate.ReceiverPassing, Inputs: []carrierDispatchInput{}}
		if candidate.Receiver != nil {
			row.Inputs = append(row.Inputs, carrierDispatchInput{map[string]interface{}{"kind": "receiver"}, *candidate.Receiver})
		}
		for _, input := range inputs {
			if input.Formal["kind"] == "argument" {
				row.Inputs = append(row.Inputs, carrierDispatchInput{input.Formal, input.Value})
			}
		}
		out.Alternatives = append(out.Alternatives, row)
	}
	out.Unknowns = carrierFlowStrings(out.Unknowns)
	return out
}
func (a *carrierResidentAdapter) joinDispatchCalls(v *carrierFlowVisit, left, right *carrierDispatchCall) *carrierDispatchCall {
	out := *left
	out.Value = v.solver.join(left.Value, right.Value)
	out.Alternatives = []carrierDispatchTarget{}
	out.NilPossible = left.NilPossible || right.NilPossible
	out.Unknowns = carrierFlowStrings(append(append([]string{}, left.Unknowns...), right.Unknowns...))
	rows := map[string]carrierDispatchTarget{}
	for _, side := range []*carrierDispatchCall{left, right} {
		for _, item := range side.Alternatives {
			v.Charge()
			raw, _ := json.Marshal(item)
			rows[string(raw)] = item
		}
	}
	keys := []string{}
	for key := range rows {
		keys = append(keys, key)
	}
	v.solver.sortWork(len(keys))
	sort.Strings(keys)
	if len(keys) > 16 {
		keys = keys[:16]
		out.Unknowns = append(out.Unknowns, "dispatch-alternative-budget")
	}
	for _, key := range keys {
		out.Alternatives = append(out.Alternatives, rows[key])
	}
	return &out
}
func (a carrierDispatchAlternative) MarshalJSON() ([]byte, error) {
	value := map[string]interface{}{"kind": a.Kind, "construction": a.Construction}
	switch a.Kind {
	case "function":
		value["target"] = a.Target
		value["signature"] = a.Signature
		value["declaration"] = a.Declaration
		value["receiver"] = a.Receiver
		value["receiverPassing"] = a.ReceiverPassing
	case "concrete":
		value["type"] = a.Type
		value["declaration"] = a.Declaration
		value["payload"] = a.Payload
	case "formal":
		value["type"] = a.Type
		value["slot"] = a.Slot
	default:
		panic(carrierFlowLimit{"dispatch-alternative-kind-unavailable"})
	}
	return json.Marshal(value)
}

// Dispatch summaries certify only callable membership. They never repair the
// ordinary carrier/effect frontier on the same receiver or call.
func (cap *carrierAdapterCapability) callbackReader(unit *carrierAdapterUnit) bool {
	p, ok := cap.pending[unit.Owner]
	if !ok || unit.Flow.SolverStatus != "fixed-point" || len(unit.CallInputs) == 0 {
		return false
	}
	recv := p.context.signature.Recv()
	if recv == nil {
		return false
	}
	allowed := map[*ast.Ident]bool{}
	callbacks := map[types.Object]bool{}
	valid := true
	charge := func() {
		if cap.availableWork() <= 0 {
			panic(carrierFlowLimit{"carrier-artifact-work-budget"})
		}
		cap.Work.Preparation++
		cap.Work.Total++
	}
	ast.Inspect(p.context.body, func(n ast.Node) bool {
		if n == nil {
			return false
		}
		charge()
		switch x := n.(type) {
		case *ast.RangeStmt:
			sel, yes := evaluationUnparen(x.X).(*ast.SelectorExpr)
			if !yes || carrierDispatchType(p.context.info.TypeOf(sel)) != "elements" {
				valid = false
				break
			}
			id, yes := evaluationUnparen(sel.X).(*ast.Ident)
			if !yes || p.context.info.ObjectOf(id) != recv {
				valid = false
				break
			}
			allowed[id] = true
			value, yes := x.Value.(*ast.Ident)
			if !yes || x.Tok != token.DEFINE {
				valid = false
				break
			}
			callbacks[p.context.info.ObjectOf(value)] = true
		case *ast.AssignStmt, *ast.IncDecStmt, *ast.GoStmt, *ast.DeferStmt, *ast.SendStmt, *ast.FuncLit:
			valid = false
		case *ast.UnaryExpr:
			if x.Op == token.AND || x.Op == token.ARROW {
				valid = false
			}
		case *ast.ReturnStmt:
			if len(x.Results) > 0 {
				valid = false
			}
		}
		return valid
	})
	ast.Inspect(p.context.body, func(n ast.Node) bool {
		if n == nil || !valid {
			return false
		}
		charge()
		switch x := n.(type) {
		case *ast.Ident:
			if p.context.info.ObjectOf(x) == recv && !allowed[x] {
				valid = false
			}
		case *ast.CallExpr:
			id, ok := evaluationUnparen(x.Fun).(*ast.Ident)
			if !ok || !callbacks[p.context.info.ObjectOf(id)] {
				valid = false
			}
		}
		return valid
	})
	for _, r := range unit.Flow.Unknowns {
		charge()
		if r != "carrier-call-effects-unavailable" {
			valid = false
		}
	}
	for _, call := range unit.CallInputs {
		charge()
		if call.Dispatch == nil || call.Dispatch.Kind != "function" || call.Signature == "unknown" {
			valid = false
		}
	}
	return valid
}
func (a *carrierResidentAdapter) dispatchReceiverShape() bool {
	if a.receiverObject == nil {
		return false
	}
	valid := true
	stores := 0
	allowed := map[*ast.Ident]bool{}
	// A closed append region is expressed by typed field assignments. No helper
	// call, address capture, backing-element update, or receiver escape is inferred.
	ast.Inspect(a.c.body, func(n ast.Node) bool {
		if n == nil || !valid {
			return false
		}
		a.preparation()
		switch x := n.(type) {
		case *ast.AssignStmt:
			for _, lhs := range x.Lhs {
				sel, ok := evaluationUnparen(lhs).(*ast.SelectorExpr)
				if !ok || carrierDispatchType(a.c.info.TypeOf(sel)) != "elements" {
					valid = false
					break
				}
				id, ok := evaluationUnparen(sel.X).(*ast.Ident)
				if !ok || a.c.info.ObjectOf(id) != a.receiverObject {
					valid = false
					break
				}
				allowed[id] = true
				stores++
			}
		case *ast.CallExpr:
			b, ok := evaluationSelected(x.Fun, a.c.info).(*types.Builtin)
			if !ok || b.Name() != "append" || carrierDispatchType(a.c.info.TypeOf(x)) != "elements" {
				valid = false
				break
			}
			if len(x.Args) < 2 {
				valid = false
				break
			}
			sel, ok := evaluationUnparen(x.Args[0]).(*ast.SelectorExpr)
			if !ok {
				valid = false
				break
			}
			id, ok := evaluationUnparen(sel.X).(*ast.Ident)
			if !ok || a.c.info.ObjectOf(id) != a.receiverObject {
				valid = false
				break
			}
			allowed[id] = true
		case *ast.FuncLit, *ast.GoStmt, *ast.DeferStmt, *ast.SendStmt, *ast.IncDecStmt:
			valid = false
		case *ast.UnaryExpr:
			if x.Op == token.AND || x.Op == token.ARROW {
				valid = false
			}
		case *ast.ReturnStmt:
			if len(x.Results) > 0 {
				valid = false
			}
		}
		return valid
	})
	ast.Inspect(a.c.body, func(n ast.Node) bool {
		if n == nil || !valid {
			return false
		}
		a.preparation()
		if id, ok := n.(*ast.Ident); ok && a.c.info.ObjectOf(id) == a.receiverObject && !allowed[id] {
			valid = false
		}
		return valid
	})
	return valid && stores > 0
}
func (a *carrierResidentAdapter) finishDispatchReceiver(original *carrierReceiverPoststate) {
	if !a.dispatchReceiverShape() {
		return
	}
	p := *original
	p.Kind = "receiver-dispatch-poststate"
	p.Coverage = "partial"
	p.Unknowns = []string{}
	if a.unit.Flow.SolverStatus != "fixed-point" || len(p.Exits) == 0 {
		p.Unknowns = append(p.Unknowns, "dispatch-receiver-normal-exit-unavailable")
	}
	for _, reason := range a.unit.Flow.Unknowns {
		a.preparation()
		p.Unknowns = append(p.Unknowns, reason)
	}
	for _, reason := range a.receiverReasons {
		a.preparation()
		switch reason {
		case "carrier-receiver-read-or-escape-unavailable", "carrier-receiver-nested-call-unavailable", "carrier-receiver-shared-rhs-unavailable", "carrier-append-storage-unavailable":
		default:
			p.Unknowns = append(p.Unknowns, reason)
		}
	}
	for _, exit := range p.Exits {
		a.preparation()
		a.dispatchTreeReasons(exit.Value, &p.Unknowns, 0)
	}
	p.Unknowns = carrierFlowStrings(p.Unknowns)
	if len(p.Unknowns) == 0 {
		p.Coverage = "complete"
	}
	a.unit.ReceiverDispatchPoststate = &p
}
func (a *carrierResidentAdapter) dispatchTreeReasons(value carrierFlowValue, reasons *[]string, depth int) {
	carrierFlowWalkValue(value, a.preparation, func(item carrierFlowValue) {
		if item.Dispatch != nil {
			*reasons = append(*reasons, item.Dispatch.Unknowns...)
		}
	})
}
func (a *carrierResidentAdapter) dispatchTarget(call *carrierAdapterCall) (*carrierAdapterUnit, *carrierAdapterPending, map[string]interface{}) {
	if a.cap.registry == nil || call.Target == nil || call.ReceiverLocation == nil || call.ReceiverLocation.Coverage != "complete" || len(call.Unknowns) > 0 {
		return nil, nil, nil
	}
	t := a.cap.resolved[*call.Target]
	p, ok := a.cap.pending[*call.Target]
	r := a.cap.registry[*call.Target]
	if !ok || t == nil || r == nil || t.Signature == "unknown" || t.Signature != call.Signature || r["bodyDigest"] != t.DeclarationDigest || a.cap.cycles[t.Owner] || a.cap.cycles[a.c.owner] {
		return nil, nil, nil
	}
	return t, &p, r
}

// Substitute only the dispatch component; its formal receiver collection is
// evaluated from the exact pre-call caller-local location. Carrier unknowns are
// deliberately not consulted as callable-target authority or erased afterward.
func (a *carrierResidentAdapter) dispatchSubstitute(v *carrierFlowVisit, value carrierFlowValue, target *carrierAdapterUnit, call *carrierAdapterCall, typ types.Type, depth int) (carrierFlowValue, bool) {
	v.Charge()
	if depth > 8 {
		return carrierFlowValue{}, false
	}
	out := carrierFlowValue{Origins: []carrierFlowOrigin{}, Unknowns: []string{}}
	if value.Dispatch != nil {
		parts := []carrierFlowValue{}
		base := *value.Dispatch
		base.Alternatives = []carrierDispatchAlternative{}
		base.Unknowns = append([]string{}, value.Dispatch.Unknowns...)
		out.Dispatch = &base
		for _, item := range value.Dispatch.Alternatives {
			v.Charge()
			if item.Kind != "formal" {
				copy := item
				if item.Receiver != nil || item.Payload != nil {
					return carrierFlowValue{}, false
				}
				out.Dispatch.Alternatives = append(out.Dispatch.Alternatives, copy)
				continue
			}
			var slot *carrierAdapterSlot
			for i := range target.Slots {
				v.Charge()
				if target.Slots[i].ID == item.Slot {
					slot = &target.Slots[i]
					break
				}
			}
			if slot == nil || slot.Object["kind"] != "formal" {
				return carrierFlowValue{}, false
			}
			var actual carrierFlowValue
			var actualType types.Type
			steps := slot.Steps
			kind, _ := slot.Object["formalKind"].(string)
			context := a.cap.pending[target.Owner].context
			if kind == "receiver" {
				if call.ReceiverLocation == nil || len(steps) == 0 || steps[0].Kind != "deref" {
					return carrierFlowValue{}, false
				}
				actual = call.ReceiverLocation.Before
				ptr, ok := context.signature.Recv().Type().Underlying().(*types.Pointer)
				if !ok {
					return carrierFlowValue{}, false
				}
				actualType = ptr.Elem()
				steps = steps[1:]
			} else if kind == "argument" {
				idx, ok := slot.Object["index"].(int)
				if !ok || idx < 0 || idx >= context.signature.Params().Len() {
					return carrierFlowValue{}, false
				}
				found := false
				for _, input := range call.Inputs {
					v.Charge()
					if input.Formal["kind"] == "argument" && input.Formal["index"] == idx {
						actual = input.Value
						found = true
						break
					}
				}
				if !found {
					return carrierFlowValue{}, false
				}
				actualType = context.signature.Params().At(idx).Type()
			} else {
				return carrierFlowValue{}, false
			}
			a.rememberAggregateType(actualType)
			part := a.projectRegion(v.solver, actual, steps, actualType)
			if part.Dispatch == nil {
				return carrierFlowValue{}, false
			}
			copyDispatch := *part.Dispatch
			copyDispatch.Kind = value.Dispatch.Kind
			part = carrierFlowValue{Origins: []carrierFlowOrigin{}, Unknowns: []string{}, Dispatch: &copyDispatch}
			parts = append(parts, part)
		}
		parts = append(parts, out)
		out = v.solver.join(parts...)
	}
	if value.Aggregate != nil {
		a.rememberAggregateType(typ)
		for _, patch := range value.Aggregate.Overrides {
			v.Charge()
			leaf := a.regionType(v.solver, typ, patch.Path)
			if leaf == nil {
				return carrierFlowValue{}, false
			}
			child, ok := a.dispatchSubstitute(v, patch.Value, target, call, leaf, depth+len(patch.Path))
			if !ok {
				return carrierFlowValue{}, false
			}
			out = a.patchRegion(v.solver, out, typ, patch.Path, child)
		}
	}
	return out, true
}
func (a *carrierResidentAdapter) mergeDispatchRegion(v *carrierFlowVisit, current, membership carrierFlowValue, typ types.Type) carrierFlowValue {
	v.Charge()
	current = v.solver.join(current)
	if membership.Dispatch != nil {
		current.Dispatch = membership.Dispatch
	}
	if membership.Aggregate != nil {
		a.rememberAggregateType(typ)
		for _, patch := range membership.Aggregate.Overrides {
			v.Charge()
			leaf := a.regionType(v.solver, typ, patch.Path)
			if leaf == nil {
				panic(carrierFlowLimit{"dispatch-region-type-unavailable"})
			}
			prior := a.projectRegion(v.solver, current, patch.Path, typ)
			next := a.mergeDispatchRegion(v, prior, patch.Value, leaf)
			current = a.patchRegion(v.solver, current, typ, patch.Path, next)
		}
	}
	return current
}
func (a *carrierResidentAdapter) dispatchDependency(target *carrierAdapterUnit) {
	if a.cap.dependencies[a.c.owner] == nil {
		a.cap.dependencies[a.c.owner] = map[string]bool{}
	}
	a.cap.dependencies[a.c.owner][target.Owner] = true
}
func (a *carrierResidentAdapter) applyDispatchReceiver(v *carrierFlowVisit, call *carrierAdapterCall) {
	target, pending, record := a.dispatchTarget(call)
	if target == nil || target.ReceiverDispatchPoststate == nil || target.ReceiverDispatchPoststate.Coverage != "complete" {
		return
	}
	ptr, ok := pending.context.signature.Recv().Type().Underlying().(*types.Pointer)
	if !ok || evaluationType(ptr.Elem()) != call.ReceiverLocation.PointeeType {
		return
	}
	values := []carrierFlowValue{}
	exits := []int{}
	for _, exit := range target.ReceiverDispatchPoststate.Exits {
		v.Charge()
		value, ok := a.dispatchSubstitute(v, exit.Value, target, call, ptr.Elem(), 0)
		if !ok {
			return
		}
		values = append(values, value)
		exits = append(exits, exit.Block)
	}
	if len(values) == 0 {
		return
	}
	location := call.ReceiverLocation
	obj := a.rootObjects[location.Slot]
	if obj == nil {
		return
	}
	slot := a.projectedSlot(v, obj, location.Path, ptr.Elem())
	current, ok := v.State[slot]
	if !ok {
		return
	}
	value := a.mergeDispatchRegion(v, current, v.solver.join(values...), ptr.Elem())
	a.bindReceiverRegion(v, obj, location.Path, ptr.Elem(), value)
	parent := ""
	if p := a.slots[slot].Parent; p != nil {
		parent = *p
	}
	v.Store(carrierFlowLocation{Slot: slot, Parent: parent, Strong: true, Kind: "direct"}, value)
	domain, _ := record["domain"].(string)
	call.ReceiverDispatchTransfer = &carrierReceiverTransfer{Kind: "receiver-dispatch-transfer", Version: 1, Target: map[string]string{"domain": domain, "authority": a.cap.authority, "function": target.Owner}, DeclarationDigest: target.DeclarationDigest, BodyDigest: target.BodyDigest, Signature: target.Signature, Exits: exits}
	a.dispatchDependency(target)
}
func (a *carrierResidentAdapter) applyDispatchCalls(v *carrierFlowVisit, call *carrierAdapterCall) {
	target, _, record := a.dispatchTarget(call)
	if target == nil || !a.cap.callbackReader(target) {
		return
	}
	domain, _ := record["domain"].(string)
	application := &carrierDispatchApplication{Target: map[string]string{"domain": domain, "authority": a.cap.authority, "function": target.Owner}, DeclarationDigest: target.DeclarationDigest, BodyDigest: target.BodyDigest, Signature: target.Signature, Calls: []carrierDispatchAppliedCall{}}
	for _, inner := range target.CallInputs {
		v.Charge()
		if inner.Dispatch == nil {
			return
		}
		membership, ok := a.dispatchSubstitute(v, inner.Dispatch.Value, target, call, nil, 0)
		if !ok || membership.Dispatch == nil {
			return
		}
		d := &carrierDispatchCall{Value: membership, Kind: "callback", Coverage: "partial", NilPossible: membership.Dispatch.NilPossible, Unknowns: append([]string{}, membership.Dispatch.Unknowns...), Alternatives: []carrierDispatchTarget{}}
		for _, item := range membership.Dispatch.Alternatives {
			v.Charge()
			if item.Kind != "function" || item.Receiver != nil || item.Signature == "unknown" || !a.dispatchContextSignature(v, target, inner, item.Target) || item.Declaration == nil {
				d.Unknowns = append(d.Unknowns, "dispatch-context-target-unavailable")
				continue
			}
			row := carrierDispatchTarget{Target: item.Target, Signature: item.Signature, Declaration: item.Declaration, Construction: item.Construction, ReceiverPassing: "none", Inputs: []carrierDispatchInput{}}
			for _, input := range inner.Inputs {
				v.Charge()
				if input.Formal["kind"] != "argument" {
					d.Unknowns = append(d.Unknowns, "dispatch-context-input-unavailable")
					continue
				}
				value, yes := a.receiverSubstitute(v, input.Value, target, call, nil, 0)
				if !yes {
					value = carrierFlowUnknown("dispatch-context-input-unavailable")
				}
				row.Inputs = append(row.Inputs, carrierDispatchInput{input.Formal, value})
			}
			d.Alternatives = append(d.Alternatives, row)
		}
		d.Unknowns = carrierFlowStrings(d.Unknowns)
		if len(d.Unknowns) == 0 && !d.NilPossible && len(d.Alternatives) > 0 {
			d.Coverage = "complete"
		}
		application.Calls = append(application.Calls, carrierDispatchAppliedCall{inner.Block, inner.Source, d})
	}
	call.DispatchApplication = application
	a.dispatchDependency(target)
}

func (a *carrierResidentAdapter) dispatchContextSignature(v *carrierFlowVisit, target *carrierAdapterUnit, inner carrierAdapterCall, name string) bool {
	context := a.cap.pending[target.Owner].context
	var signature *types.Signature
	ast.Inspect(context.body, func(n ast.Node) bool {
		if n == nil {
			return false
		}
		v.Charge()
		if _, ok := n.(*ast.FuncLit); ok {
			return false
		}
		if call, ok := n.(*ast.CallExpr); ok {
			src := carrierAdapterSource(context, call)
			if src.StartOffset == inner.Source.StartOffset && src.EndOffset == inner.Source.EndOffset {
				signature, _ = context.info.TypeOf(call.Fun).Underlying().(*types.Signature)
				return false
			}
		}
		return true
	})
	typed := a.cap.dispatchFunctions[name]
	return signature != nil && typed != nil && types.Identical(signature, typed)
}

func (a *carrierResidentAdapter) dispatchCollectionType(t types.Type, depth int) bool {
	a.preparation()
	if t == nil {
		return false
	}
	if depth > 8 {
		return true
	}
	if carrierDispatchType(t) == "elements" {
		return true
	}
	switch x := t.Underlying().(type) {
	case *types.Struct:
		for i := 0; i < x.NumFields(); i++ {
			if a.dispatchCollectionType(x.Field(i).Type(), depth+1) {
				return true
			}
		}
	case *types.Array:
		return a.dispatchCollectionType(x.Elem(), depth+1)
	case *types.Pointer:
		return a.dispatchCollectionType(x.Elem(), depth+1)
	}
	return false
}
