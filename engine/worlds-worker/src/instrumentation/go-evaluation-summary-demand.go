package main

// Optional request scheduling only. No classification, inference or authority is
// added; returned forests retain their original typed evaluator and work limits.
import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"sort"
	"strings"
)

type evaluationDemandInstance struct {
	InstanceID                 string `json:"instanceId"`
	InstanceDigest             string `json:"instanceDigest"`
	DeclarationAuthorityDigest string `json:"declarationAuthorityDigest"`
}
type evaluationDemandInstanceContext struct {
	Caller *evaluationDemandInstance `json:"caller"`
	Callee *evaluationDemandInstance `json:"callee"`
}
type evaluationDemandActual struct {
	Owner           string                           `json:"owner"`
	Path            string                           `json:"path"`
	FileDigest      string                           `json:"fileDigest"`
	Target          *string                          `json:"target"`
	StartOffset     int                              `json:"startOffset"`
	EndOffset       int                              `json:"endOffset"`
	ActualIndex     int                              `json:"actualIndex"`
	InstanceContext *evaluationDemandInstanceContext `json:"instanceContext,omitempty"`
}
type evaluationDemandScope struct {
	Revision              string `json:"revision"`
	Compiler              string `json:"compiler"`
	Target                string `json:"target"`
	BuildDigest           string `json:"buildDigest"`
	SourceInventoryDigest string `json:"sourceInventoryDigest"`
	PolicyDigest          string `json:"policyDigest"`
}
type evaluationDemandRequest struct {
	Kind    string `json:"kind"`
	Version int    `json:"version"`
	evaluationDemandScope
	Actuals   []evaluationDemandActual       `json:"actuals"`
	Summaries *[]evaluationSummaryDemandUnit `json:"summaries,omitempty"`
}

type evaluationSummaryDemandRef struct {
	Domain    string `json:"domain"`
	Authority string `json:"authority"`
	Function  string `json:"function"`
}
type evaluationSummaryDemandUnit struct {
	Ref         evaluationSummaryDemandRef `json:"ref"`
	Path        string                     `json:"path"`
	FileDigest  string                     `json:"fileDigest"`
	BodyDigest  string                     `json:"bodyDigest"`
	StartOffset int                        `json:"startOffset"`
	EndOffset   int                        `json:"endOffset"`
	Instance    json.RawMessage            `json:"instance,omitempty"`
}
type evaluationSummaryDemandOutcome struct {
	Summary evaluationSummaryDemandUnit `json:"summary"`
	Status  string                      `json:"status"`
	Reason  *string                     `json:"reason"`
}
type evaluationSummaryDemandReceipt struct {
	Kind                string                           `json:"kind"`
	Version             int                              `json:"version"`
	Authority           string                           `json:"authority"`
	Digest              string                           `json:"digest"`
	Scope               evaluationDemandScope            `json:"scope"`
	Requested           int                              `json:"requested"`
	UnrequestedCount    int                              `json:"unrequestedCount"`
	Outcomes            []evaluationSummaryDemandOutcome `json:"outcomes"`
	OmittedOutcomeCount int                              `json:"omittedOutcomeCount"`
}
type evaluationSummaryDemandState struct {
	receipt   *evaluationSummaryDemandReceipt
	positions map[string]int
	computed  map[string]bool
}

var evaluationSummaryDemandRequest *evaluationDemandRequest
var evaluationSummaryDemandRaw []byte

func evaluationDemandCanonical(v interface{}) []byte {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	must(e.Encode(v))
	return bytes.TrimSuffix(b.Bytes(), []byte("\n"))
}
func evaluationSummaryDemandKey(r evaluationSummaryDemandRef) string {
	return string(evaluationDemandCanonical([]string{r.Domain, r.Authority, r.Function}))
}
func evaluationDemandInstanceKey(s *evaluationDemandInstance) interface{} {
	if s == nil {
		return nil
	}
	if !carrierDemandHash(s.InstanceID) || !carrierDemandHash(s.InstanceDigest) || !carrierDemandHash(s.DeclarationAuthorityDigest) {
		panic("evaluation demand instance")
	}
	return []string{s.InstanceID, s.InstanceDigest, s.DeclarationAuthorityDigest}
}
func evaluationSummaryDemandSelector(raw json.RawMessage) *evaluationDemandInstance {
	var value *evaluationDemandInstance
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	must(d.Decode(&value))
	var extra interface{}
	if d.Decode(&extra) != io.EOF || !bytes.Equal(raw, evaluationDemandCanonical(value)) {
		panic("evaluation summary instance canonical identity")
	}
	evaluationDemandInstanceKey(value)
	return value
}
func evaluationSummaryDemandUnitKey(s evaluationSummaryDemandUnit) string {
	if len(s.Instance) == 0 {
		return evaluationSummaryDemandKey(s.Ref)
	}
	return string(evaluationDemandCanonical([]interface{}{s.Ref.Domain, s.Ref.Authority, s.Ref.Function, "instance-v3", evaluationDemandInstanceKey(evaluationSummaryDemandSelector(s.Instance))}))
}
func evaluationDemandActualKey(a evaluationDemandActual) string {
	parts := []interface{}{a.Owner, a.Path, a.Target, a.StartOffset, a.EndOffset, a.ActualIndex}
	if a.InstanceContext != nil {
		parts = append(parts, "instance-v3", evaluationDemandInstanceKey(a.InstanceContext.Caller), evaluationDemandInstanceKey(a.InstanceContext.Callee))
	}
	return string(evaluationDemandCanonical(parts))
}
func evaluationDemandText(s string) bool {
	return len(s) > 0 && len(s) <= 2048 && !strings.ContainsAny(s, "\x00\r\n")
}
func evaluationDemandPath(s string) bool {
	if !evaluationDemandText(s) || strings.HasPrefix(s, "/") || strings.Contains(s, "\\") {
		return false
	}
	for _, part := range strings.Split(s, "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
	}
	return true
}
func readGoEvaluationDemandRequest(policy string) (evaluationDemandRequest, []byte) {
	raw, err := os.ReadFile(os.Getenv("PW_GO_EVALUATION_DEMAND"))
	must(err)
	if len(raw) > 262144 {
		panic("evaluation demand byte bound")
	}
	var r evaluationDemandRequest
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	must(d.Decode(&r))
	var extra interface{}
	if d.Decode(&extra) != io.EOF || !bytes.Equal(raw, evaluationDemandCanonical(r)) {
		panic("evaluation demand canonical request")
	}
	total := len(r.Actuals)
	if r.Summaries != nil {
		total += len(*r.Summaries)
	}
	if r.Kind != "GoEvaluationDemand" || (r.Version != 1 && r.Version != 2 && r.Version != 3) || (r.Version == 1) != (r.Summaries == nil) || r.Actuals == nil || total < 1 || total > 32 || (len(r.Revision) != 40 && len(r.Revision) != 64) || !carrierDemandHex(r.Revision) || !evaluationDemandText(r.Compiler) || !evaluationDemandText(r.Target) || !carrierDemandHash(r.BuildDigest) || !carrierDemandHash(r.SourceInventoryDigest) || r.PolicyDigest != policy {
		panic("evaluation demand identity")
	}
	seen := map[string]bool{}
	previous := ""
	for _, a := range r.Actuals {
		if !evaluationDemandText(a.Owner) || !strings.Contains(a.Owner, "#") || !evaluationDemandPath(a.Path) || !carrierDemandHash(a.FileDigest) || a.Target != nil && !evaluationDemandText(*a.Target) || a.StartOffset < 0 || a.EndOffset <= a.StartOffset || a.ActualIndex < 0 || a.ActualIndex > 4095 {
			panic("evaluation demand actual")
		}
		if (r.Version == 3) != (a.InstanceContext != nil) {
			panic("evaluation demand actual version")
		}
		key := evaluationDemandActualKey(a)
		if seen[key] || previous > key {
			panic("evaluation demand actual ordering")
		}
		seen[key] = true
		previous = key
	}
	if r.Summaries != nil {
		seen = map[string]bool{}
		previous = ""
		for _, s := range *r.Summaries {
			ref := s.Ref
			if !evaluationDemandText(ref.Function) || !strings.Contains(ref.Function, "#") || !(ref.Domain == "repository" && ref.Authority == "repository-effects" || ref.Domain == "dependency" && (ref.Authority == "dependency-effects" || ref.Authority == "repository-effects")) || !evaluationDemandPath(s.Path) || !carrierDemandHash(s.FileDigest) || !carrierDemandHash(s.BodyDigest) || s.StartOffset < 0 || s.EndOffset <= s.StartOffset {
				panic("evaluation summary demand binding")
			}
			if (r.Version == 3) != (len(s.Instance) != 0) {
				panic("evaluation summary demand version")
			}
			key := evaluationSummaryDemandUnitKey(s)
			if seen[key] || previous > key {
				panic("evaluation summary demand ordering")
			}
			seen[key] = true
			previous = key
		}
	}
	return r, raw
}
func verifyGoEvaluationSummaryDemandBuild(compiler, target, buildDigest string, complete bool, sources map[string]string) {
	if os.Getenv("PW_GO_EVALUATION_DEMAND") == "" {
		return
	}
	r, raw := readGoEvaluationDemandRequest(evaluationPolicyDigest)
	if r.Version == 1 {
		return
	}
	names := []string{}
	for name := range sources {
		names = append(names, name)
	}
	sort.Strings(names)
	pairs := [][2]string{}
	for _, name := range names {
		pairs = append(pairs, [2]string{name, sources[name]})
	}
	if !complete || r.Compiler != compiler || r.Target != target || r.BuildDigest != buildDigest || r.SourceInventoryDigest != evaluationDigest(evaluationDemandCanonical(pairs)) {
		panic("evaluation summary demand build differs")
	}
	evaluationSummaryDemandRequest = &r
	evaluationSummaryDemandRaw = raw
}
func newGoEvaluationSummaryDemand(authority string) *evaluationSummaryDemandState {
	r := evaluationSummaryDemandRequest
	if r == nil {
		return nil
	}
	d := &evaluationSummaryDemandState{receipt: &evaluationSummaryDemandReceipt{Kind: "GoEvaluationSummaryDemandReceipt", Version: 1, Authority: authority, Digest: evaluationDigest(evaluationSummaryDemandRaw), Scope: r.evaluationDemandScope, Outcomes: []evaluationSummaryDemandOutcome{}}, positions: map[string]int{}, computed: map[string]bool{}}
	for _, s := range *r.Summaries {
		if s.Ref.Authority != authority {
			continue
		}
		d.positions[evaluationSummaryDemandUnitKey(s)] = len(d.receipt.Outcomes)
		reason := "evaluation-demand-typed-binding-unavailable"
		d.receipt.Outcomes = append(d.receipt.Outcomes, evaluationSummaryDemandOutcome{s, "binding-unavailable", &reason})
	}
	d.receipt.Requested = len(d.receipt.Outcomes)
	return d
}
func (d *evaluationSummaryDemandState) want(record map[string]interface{}, authority string) bool {
	if d == nil {
		return true
	}
	key := evaluationSummaryDemandKey(evaluationSummaryDemandRef{record["domain"].(string), authority, record["id"].(string)})
	i, ok := d.positions[key]
	if !ok {
		d.receipt.UnrequestedCount++
		return false
	}
	s := d.receipt.Outcomes[i].Summary
	if s.Path != record["path"] || s.FileDigest != record["fileDigest"] || s.BodyDigest != record["bodyDigest"] || float64(s.StartOffset) != record["startOffset"] || float64(s.EndOffset) != record["endOffset"] {
		panic("evaluation summary demand record differs")
	}
	return true
}
func (d *evaluationSummaryDemandState) budget(record map[string]interface{}, authority string) {
	if d == nil {
		return
	}
	if i, ok := d.positions[evaluationSummaryDemandKey(evaluationSummaryDemandRef{record["domain"].(string), authority, record["id"].(string)})]; ok {
		reason := "evaluation-demand-analysis-budget"
		d.receipt.Outcomes[i].Status = "budget-unattempted"
		d.receipt.Outcomes[i].Reason = &reason
	}
}
func (d *evaluationSummaryDemandState) mark(record map[string]interface{}, authority string) {
	if d != nil {
		d.computed[evaluationSummaryDemandKey(evaluationSummaryDemandRef{record["domain"].(string), authority, record["id"].(string)})] = true
	}
}
func (d *evaluationSummaryDemandState) finish(cap *evaluationFunctionCapability) {
	if d == nil {
		return
	}
	delivered := map[string]bool{}
	if cap != nil {
		for _, s := range cap.Summaries {
			ref := s["ref"].(map[string]interface{})
			delivered[evaluationSummaryDemandKey(evaluationSummaryDemandRef{ref["domain"].(string), ref["authority"].(string), ref["function"].(string)})] = true
		}
	}
	for i, o := range d.receipt.Outcomes {
		key := evaluationSummaryDemandUnitKey(o.Summary)
		if delivered[key] {
			d.receipt.Outcomes[i].Status = "admitted"
			d.receipt.Outcomes[i].Reason = nil
		} else if d.computed[key] {
			reason := "evaluation-demand-native-byte-or-shard-fit"
			d.receipt.Outcomes[i].Status = "native-delivery-omitted"
			d.receipt.Outcomes[i].Reason = &reason
		}
	}
}

// Final v3 delivery accounting runs after sidecar fitting. A declaration-only
// forest never satisfies an instance request. The publisher independently binds
// the remaining selector digests to its freshly normalized declaration authority.
func finalGoInstanceSummaryDemandReceipts(rows []any, computedRows ...[]any) []*evaluationSummaryDemandReceipt {
	request := evaluationSummaryDemandRequest
	if request == nil || request.Version != 3 {
		return nil
	}
	receipts := []*evaluationSummaryDemandReceipt{}
	for _, authority := range []string{"dependency-effects", "repository-effects"} {
		state := newGoEvaluationSummaryDemand(authority)
		requestedInstances := map[string]bool{}
		for _, outcome := range state.receipt.Outcomes {
			if selector := evaluationSummaryDemandSelector(outcome.Summary.Instance); selector != nil {
				requestedInstances[selector.InstanceID] = true
			}
		}
		for _, raw := range rows {
			row, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			ref, ok := row["ref"].(map[string]any)
			id, hasID := row["instanceId"].(string)
			if ok && hasID && ref["authority"] == authority && !requestedInstances[id] {
				state.receipt.UnrequestedCount++
			}
		}
		for i, outcome := range state.receipt.Outcomes {
			selector := evaluationSummaryDemandSelector(outcome.Summary.Instance)
			if selector == nil {
				continue
			}
			for _, computed := range computedRows {
				for _, raw := range computed {
					row, ok := raw.(map[string]any)
					if !ok || row["instanceId"] != selector.InstanceID {
						continue
					}
					ref, ok := row["ref"].(map[string]any)
					if !ok || ref["domain"] != outcome.Summary.Ref.Domain || ref["authority"] != authority || ref["function"] != outcome.Summary.Ref.Function {
						continue
					}
					if _, ok := row["evaluation"].(map[string]any); ok {
						reason := "evaluation-demand-native-byte-or-shard-fit"
						state.receipt.Outcomes[i].Status = "native-delivery-omitted"
						state.receipt.Outcomes[i].Reason = &reason
					}
				}
			}
			for _, raw := range rows {
				row, ok := raw.(map[string]any)
				if !ok || row["instanceId"] != selector.InstanceID {
					continue
				}
				ref, ok := row["ref"].(map[string]any)
				if !ok || ref["domain"] != outcome.Summary.Ref.Domain || ref["authority"] != authority || ref["function"] != outcome.Summary.Ref.Function {
					continue
				}
				evaluation, ok := row["evaluation"].(map[string]any)
				if !ok {
					continue
				}
				requested := outcome.Summary
				if evaluation["path"] != requested.Path || evaluation["fileDigest"] != requested.FileDigest || evaluation["bodyDigest"] != requested.BodyDigest || evaluation["startOffset"] != float64(requested.StartOffset) || evaluation["endOffset"] != float64(requested.EndOffset) {
					panic("instance summary demand source differs")
				}
				state.receipt.Outcomes[i].Status = "admitted"
				state.receipt.Outcomes[i].Reason = nil
				break
			}
		}
		receipts = append(receipts, state.receipt)
	}
	return receipts
}
