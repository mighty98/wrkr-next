// Separate source-root authority over the shared effect inference core.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

const repositoryEffectsMaxBytes = 8 * 1024 * 1024
const repositoryEffectsRootAuditBytes = 1024 * 1024
const repositoryEffectsRootAuditCount = 4096

type repositoryEffectRef struct {
	Domain    string `json:"domain"`
	Authority string `json:"authority"`
	Function  string `json:"function"`
}
type repositoryEffectSymbol struct {
	ID         string `json:"id"`
	SourceKind string `json:"sourceKind,omitempty"`
	Path       string `json:"path"`
	Name       string `json:"name"`
	StartLine  int    `json:"startLine"`
	EndLine    int    `json:"endLine"`
}
type repositoryEffectPackage struct {
	ImportPath   string       `json:"importPath"`
	Directory    string       `json:"directory"`
	Scope        string       `json:"scope"`
	SourceDigest string       `json:"sourceDigest"`
	Files        []sourceFile `json:"files"`
}
type repositoryEffectFacts struct {
	CallInstantiationIndex map[string]any                  `json:"callInstantiationIndex"`
	SourceCoordinates      *goSourceCoordinates            `json:"sourceCoordinates"`
	Kind                   string                          `json:"kind"`
	Version                int                             `json:"version"`
	Compiler               string                          `json:"compiler"`
	Target                 string                          `json:"target"`
	SourceDigests          map[string]string               `json:"sourceDigests"`
	Symbols                []repositoryEffectSymbol        `json:"symbols"`
	Calls                  []struct{ Kind, Target string } `json:"calls"`
}

func repositoryAdapterDigest(acquisitionFile, adapterFile string) string {
	acquisition, err := os.ReadFile(acquisitionFile)
	must(err)
	adapter, err := os.ReadFile(adapterFile)
	must(err)
	raw := []byte("go-repository-adapter-v1\x00")
	raw = append(raw, []byte(strconv.Itoa(len(acquisition))+":")...)
	raw = append(raw, acquisition...)
	raw = append(raw, []byte(strconv.Itoa(len(adapter))+":")...)
	raw = append(raw, adapter...)
	return digest(raw)
}

func repositoryEffectsLimits() map[string]int {
	return map[string]int{"maxFunctions": 2048, "maxPackages": 128, "maxAstNodes": 20000, "maxBytes": repositoryEffectsMaxBytes, "maxPairs": 256, "maxPathSteps": 8, "maxWitnessEdges": 16, "maxCompositionWork": 8192, "maxRootAudit": repositoryEffectsRootAuditCount, "maxRootAuditBytes": repositoryEffectsRootAuditBytes}
}

func writeRepositoryEffectArtifact(output string, body []byte) {
	if len(body) > repositoryEffectsMaxBytes {
		panic("repository effects exceed native artifact bound")
	}
	file, err := os.OpenFile(output, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	must(err)
	_, writeErr := file.Write(body)
	closeErr := file.Close()
	must(writeErr)
	must(closeErr)
}

// Unclassified build inputs cannot authorize new source effects. Preserve the
// original acquisition and an exact, bounded absence receipt instead of making
// this optional proof capability abort an otherwise valid native build.
func unavailableRepositoryEffects(root string, listed []listedPackage, facts repositoryEffectFacts, factsRaw, dependencyRaw []byte, buildDigest, policyFile, adapterFile, acquisitionFile, output string) {
	repository := map[string]bool{}
	for _, p := range listed {
		if within(root, p.Dir) {
			repository[p.ImportPath] = true
		}
	}
	direct := map[string]bool{}
	for _, call := range facts.Calls {
		if call.Kind == "direct" && strings.IndexByte(call.Target, '#') > 0 {
			direct[call.Target] = true
		}
	}
	omitted := []repositoryEffectRef{}
	auditBytes := 0
	for _, id := range effectSorted(direct) {
		domain := "dependency"
		if repository[id[:strings.IndexByte(id, '#')]] {
			domain = "repository"
		}
		ref := repositoryEffectRef{Domain: domain, Authority: "repository-effects", Function: id}
		encoded, err := json.Marshal(ref)
		must(err)
		if len(omitted) >= repositoryEffectsRootAuditCount || auditBytes+len(encoded)+1 > repositoryEffectsRootAuditBytes {
			continue
		}
		omitted = append(omitted, ref)
		auditBytes += len(encoded) + 1
	}
	envelope := map[string]interface{}{"kind": "GoRepositoryEffects", "sourceCoordinates": physicalSourceCoordinates(), "version": 1, "policy": "go-repository-effects-v1", "scope": "selected-repository-root-effects", "complete": false, "compiler": facts.Compiler, "target": facts.Target, "compilerFactsDigest": digest(factsRaw), "dependencyInventoryDigest": digest(dependencyRaw), "buildDigest": buildDigest, "policyDigest": sharedEffectPolicyDigest(policyFile), "adapterDigest": repositoryAdapterDigest(acquisitionFile, adapterFile), "repositoryPackages": []repositoryEffectPackage{}, "rootRefs": []repositoryEffectRef{}, "functions": []map[string]interface{}{}, "dependencyExtensions": []map[string]interface{}{}, "omittedRoots": omitted, "omittedRootCount": len(direct), "omittedRootsTruncated": len(omitted) < len(direct), "unknowns": []string{"repository-build-identity-unavailable"}, "limits": repositoryEffectsLimits()}
	body, err := json.Marshal(envelope)
	must(err)
	if len(body) > 8388608 {
		panic("requested repository facts exceed primary bound")
	}
	writeRepositoryEffectArtifact(output, body)
	fmt.Fprintf(os.Stderr, "repository effects unavailable for unclassified build (%d bytes)\n", len(body))
}

// Dependencies have already been serialized. Nothing in this pass may change
// their summaries, authority, indices or required proof budget.
func repositoryEffects(root string, listed []listedPackage, external []packageBinding, factsFile string, dependencyRaw []byte, baseline *effectAnalyzer, policyFile, adapterFile, acquisitionFile, output string) {
	if baseline == nil {
		panic("repository effects require finalized dependency analysis")
	}
	factsRaw, err := os.ReadFile(factsFile)
	must(err)
	var facts repositoryEffectFacts
	must(json.Unmarshal(factsRaw, &facts))
	var instanceAnalyzer *effectAnalyzer
	var instanceRecords []map[string]any
	defer func() { writeNativeInstantiatedEffects(output, facts, instanceAnalyzer, instanceRecords) }()
	var dependency struct {
		Compiler, Target, BuildDigest, BuildIdentityScope string
		Effects                                           struct {
			SourceCoordinates *goSourceCoordinates `json:"sourceCoordinates"`
		}
	}
	must(json.Unmarshal(dependencyRaw, &dependency))
	var instanceBaseline struct {
		Effects struct {
			Functions []map[string]any `json:"functions"`
		} `json:"effects"`
	}
	must(json.Unmarshal(dependencyRaw, &instanceBaseline))
	baselineInstanceRecords := []map[string]any{}
	for _, record := range instanceBaseline.Effects.Functions {
		copy := map[string]any{}
		for key, value := range record {
			copy[key] = value
		}
		copy["domain"] = "dependency"
		copy["__authority"] = "dependency-effects"
		baselineInstanceRecords = append(baselineInstanceRecords, copy)
	}
	requirePhysicalSourceCoordinates(facts.SourceCoordinates)
	requirePhysicalSourceCoordinates(dependency.Effects.SourceCoordinates)
	if facts.Kind != "GoCompilerSourceFacts" || facts.Version != 4 || facts.Compiler != dependency.Compiler || facts.Target != dependency.Target {
		panic("repository effects require identical complete selected compiler build")
	}
	if dependency.BuildIdentityScope != "complete-original-source-build-v2" {
		unavailableRepositoryEffects(root, listed, facts, factsRaw, dependencyRaw, dependency.BuildDigest, policyFile, adapterFile, acquisitionFile, output)
		return
	}
	baselineBefore, err := json.Marshal(baseline.results)
	must(err)
	packages := map[string]repositoryEffectPackage{}
	unmappedSelectedSource := false
	externalByPath := map[string]packageBinding{}
	for _, p := range external {
		externalByPath[p.ImportPath] = p
	}
	for _, p := range listed {
		if !within(root, p.Dir) {
			continue
		}
		if _, conflict := externalByPath[p.ImportPath]; conflict {
			panic("repository/dependency package ownership conflict")
		}
		relative, err := filepath.Rel(root, p.Dir)
		must(err)
		entry := repositoryEffectPackage{ImportPath: p.ImportPath, Directory: filepath.ToSlash(relative), Scope: "compiler-selected-go-source-v1", Files: []sourceFile{}}
		seen := map[string]bool{}
		for _, name := range p.GoFiles {
			filename := filepath.Join(p.Dir, name)
			if filepath.IsAbs(name) || !within(p.Dir, filename) || !within(root, filename) {
				panic("repository selected source escapes root")
			}
			relative, err := filepath.Rel(root, filename)
			must(err)
			path := filepath.ToSlash(relative)
			if seen[path] {
				continue
			}
			seen[path] = true
			// Compiler facts intentionally exclude engine probes and unsupported
			// package sources. Their bytes remain in selected build/archive identity;
			// they cannot become original repository source-effect authority.
			if _, mapped := facts.SourceDigests[path]; !mapped {
				unmappedSelectedSource = true
				continue
			}
			body, err := os.ReadFile(filename)
			must(err)
			if facts.SourceDigests[path] != digest(body) {
				panic("repository selected source differs from compiler facts")
			}
			entry.Files = append(entry.Files, sourceFile{Path: path, Digest: digest(body), Kind: "go"})
		}
		sort.Slice(entry.Files, func(i, j int) bool { return entry.Files[i].Path < entry.Files[j].Path })
		var rows strings.Builder
		for _, file := range entry.Files {
			rows.WriteString("go\x00" + file.Path + "\x00" + file.Digest + "\n")
		}
		entry.SourceDigest = digest([]byte(rows.String()))
		packages[p.ImportPath] = entry
	}
	symbols := map[string]repositoryEffectSymbol{}
	for _, symbol := range facts.Symbols {
		if _, duplicate := symbols[symbol.ID]; duplicate {
			panic("duplicate native source symbol")
		}
		symbols[symbol.ID] = symbol
	}
	// Cache values are immutable; adding a sidecar package cannot mutate the
	// baseline cache map. Both caches use exactly the same FileSet/importer.
	a := &effectAnalyzer{fset: baseline.fset, importer: baseline.importer, sizes: baseline.sizes, listed: baseline.listed, bindings: map[string]packageBinding{}, loaded: map[string]*effectPackage{}, results: map[string]*functionEffect{}, visiting: map[string]bool{}, foreign: map[string]*functionEffect{}, accessed: map[string]bool{}, writeWitnessLimit: 16}
	for path, p := range baseline.bindings {
		a.bindings[path] = p
	}
	for path, p := range baseline.loaded {
		a.loaded[path] = p
	}
	for id, summary := range baseline.results {
		if summary.Status == "verified" {
			a.foreign[id] = summary
		}
	}
	for path, entry := range packages {
		a.bindings[path] = packageBinding{ImportPath: path, SourceDigest: entry.SourceDigest}
	}
	roots := map[string]bool{}
	externalRoots := map[string]bool{}
	direct := map[string]bool{}
	for _, call := range facts.Calls {
		if call.Kind != "direct" || strings.IndexByte(call.Target, '#') <= 0 {
			continue
		}
		direct[call.Target] = true
		if _, source := symbols[call.Target]; source {
			roots[call.Target] = true
		} else if _, bound := externalByPath[call.Target[:strings.IndexByte(call.Target, '#')]]; bound && a.foreign[call.Target] == nil {
			externalRoots[call.Target] = true
		}
	}
	// Prioritize source-bound requested work, then known concrete instances,
	// before optional discovery spends the shared package/function allowance.
	priority := map[string]int{}
	if facts.CallInstantiationIndex != nil {
		if instances, ok := facts.CallInstantiationIndex["instances"].([]any); ok {
			for _, raw := range instances {
				entry, ok := raw.(map[string]any)
				if !ok {
					continue
				}
				instance, ok := entry["instance"].(map[string]any)
				if !ok || instance["symbolic"] == true {
					continue
				}
				if origin, ok := instance["origin"].(string); ok && direct[origin] {
					priority[origin] = 1
				}
			}
		}
	}
	if demand := evaluationSummaryDemandRequest; demand != nil {
		for _, actual := range demand.Actuals {
			if symbol, ok := symbols[actual.Owner]; ok && symbol.Path == actual.Path && symbol.SourceKind == "" && facts.SourceDigests[actual.Path] == actual.FileDigest {
				direct[actual.Owner], roots[actual.Owner] = true, true
				priority[actual.Owner] = 2
			}
			if actual.Target != nil {
				priority[*actual.Target] = 2
			}
		}
		if demand.Summaries != nil {
			for _, summary := range *demand.Summaries {
				priority[summary.Ref.Function] = 2
			}
		}
	}
	ordered := func(values map[string]bool) []string {
		ids := effectSorted(values)
		sort.SliceStable(ids, func(i, j int) bool { return priority[ids[i]] > priority[ids[j]] })
		return ids
	}
	// Required roots retain their entire transfer-witness closure before optional
	// discovery uses the shared allowance. All phases share finished sets and the
	// original alias budget; no root receives an extra analysis allowance.
	writeVisiting, writeFinished := map[string]bool{}, map[string]bool{}
	aliasVisiting, aliasFinished, aliasBudget := map[string]bool{}, map[string]bool{}, 8192
	closureFinished := map[string]bool{}
	enrichClosure := func(root string) {
		queue := []string{root}
		queued := map[string]bool{root: true}
		for cursor := 0; cursor < len(queue); cursor++ {
			id := queue[cursor]
			if closureFinished[id] {
				continue
			}
			closureFinished[id] = true
			result := a.analyze(id)
			if result == nil {
				continue
			}
			a.enrichWrites(id, writeVisiting, writeFinished)
			a.enrichResultAliases(id, aliasVisiting, aliasFinished, 0, &aliasBudget)
			children := map[string]bool{}
			for _, child := range result.Calls {
				children[child] = true
			}
			for _, write := range result.InputWrites.Writes {
				if write.Via != nil {
					children[write.Via.Function] = true
				}
			}
			for _, alias := range result.ResultAliases.Aliases {
				if alias.Via != nil {
					children[alias.Via.Function] = true
				}
			}
			for _, child := range effectSorted(children) {
				if !queued[child] && !closureFinished[child] && len(queued) < effectMaxFunctions {
					queued[child] = true
					queue = append(queue, child)
				}
			}
		}
	}
	for _, id := range ordered(direct) {
		if priority[id] >= 2 && (roots[id] || externalRoots[id]) {
			enrichClosure(id)
		}
	}
	discoverNativeInstanceRoots(facts, a, priority, func(target string, rank int) {
		if _, source := symbols[target]; source {
			roots[target], direct[target] = true, true
		} else if separator := strings.IndexByte(target, '#'); separator > 0 {
			if _, bound := externalByPath[target[:separator]]; !bound {
				return
			}
			externalRoots[target], direct[target] = true, true
		} else {
			return
		}
		if priority[target] < rank {
			priority[target] = rank
		}
		enrichClosure(target)
	})
	optionalRoots := append(ordered(roots), ordered(externalRoots)...)
	for _, id := range optionalRoots {
		a.analyze(id)
	}
	for _, id := range optionalRoots {
		enrichClosure(id)
	}
	refFor := func(id string) repositoryEffectRef {
		separator := strings.IndexByte(id, '#')
		domain := "dependency"
		if separator > 0 {
			if _, source := packages[id[:separator]]; source {
				domain = "repository"
			}
		}
		authority := "repository-effects"
		if domain == "dependency" && a.results[id] == nil && baseline.results[id] != nil {
			authority = "dependency-effects"
		}
		return repositoryEffectRef{Domain: domain, Authority: authority, Function: id}
	}
	refKey := func(ref repositoryEffectRef) string { raw, _ := json.Marshal(ref); return string(raw) }
	records := map[string]map[string]interface{}{}
	references := map[string][]repositoryEffectRef{}
	recordSizes := map[string]int{}
	recordExclusions := map[string]string{}
	unknowns := map[string]bool{"repository-effects-partial": true}
	if unmappedSelectedSource {
		unknowns["repository-selected-source-unmapped"] = true
	}
	for _, id := range effectSorted(func() map[string]bool {
		m := map[string]bool{}
		for id := range a.results {
			m[id] = true
		}
		return m
	}()) {
		summary := a.results[id]
		if !a.accessed[summary.Package] {
			unknowns["repository-package-analysis-budget"] = true
			recordExclusions[id] = "package-analysis-budget"
			continue
		}
		raw, err := json.Marshal(summary)
		must(err)
		var record map[string]interface{}
		must(json.Unmarshal(raw, &record))
		ref := refFor(id)
		record["domain"] = ref.Domain
		if ref.Domain == "repository" {
			record["symbol"] = nil
			symbol, exists := symbols[id]
			if exists && summary.Path != "" {
				record["symbol"] = symbol
			}
			if summary.Path != "" {
				path := filepath.ToSlash(filepath.Join(packages[summary.Package].Directory, summary.Path))
				record["path"] = path
				// A function summary witnesses the complete declaration, whereas the
				// compiler symbol spans its body. Multiline signatures keep both
				// physical identities rather than replacing either witness.
				bodyMatches := false
				if loaded := a.loaded[summary.Package]; loaded != nil {
					if declaration, found := loaded.decls[id]; found && declaration.fn.Body != nil {
						bodyStart := a.fset.PositionFor(declaration.fn.Body.Lbrace, false)
						bodyEnd := a.fset.PositionFor(declaration.fn.Body.Rbrace, false)
						bodyMatches = symbol.StartLine == bodyStart.Line && symbol.EndLine == bodyEnd.Line && summary.StartLine <= bodyStart.Line && summary.EndLine >= bodyEnd.Line
					}
				}
				if !exists || symbol.Path != path || !bodyMatches || symbol.SourceKind != "" || facts.SourceDigests[path] != summary.FileDigest {
					// Unsupported/synthetic declaration identity cannot authorize a positive
					// effect. Omitting its whole root is safer than rewriting child arrays.
					unknowns["repository-declaration-identity-unavailable"] = true
					recordExclusions[id] = "declaration-identity-unavailable"
					continue
				}
			} else if summary.Status == "verified" || len(summary.InputWrites.Writes) > 0 || len(summary.ResultAliases.Aliases) > 0 {
				panic("positive source effect without declaration")
			}
		} else {
			bound, ok := externalByPath[summary.Package]
			if !ok {
				panic("extension lacks selected external package receipt")
			}
			if bound.SourceDigest != summary.PackageSourceDigest {
				panic("extension package source differs")
			}
			record["baseline"] = nil
			if before := baseline.results[id]; before != nil {
				if before.Status == "verified" {
					panic("verified baseline effect was reanalyzed")
				}
				record["baseline"] = map[string]string{"function": id}
				if before.Path != "" && (before.Path != summary.Path || before.FileDigest != summary.FileDigest || before.BodyDigest != summary.BodyDigest || before.StartOffset != summary.StartOffset || before.EndOffset != summary.EndOffset || before.Receiver != summary.Receiver || before.ParameterCount != summary.ParameterCount || (before.ResultCount == nil) != (summary.ResultCount == nil) || (before.ResultCount != nil && summary.ResultCount != nil && *before.ResultCount != *summary.ResultCount)) {
					panic("extension differs from baseline declaration identity")
				}
			}
			if summary.Path != "" {
				found := false
				for _, file := range bound.Files {
					if file.Path == summary.Path && file.Digest == summary.FileDigest && file.Kind == "go" {
						found = true
					}
				}
				if !found {
					panic("extension declaration not in selected file receipt")
				}
			}
		}
		refs := []repositoryEffectRef{}
		calls := []repositoryEffectRef{}
		for _, callee := range summary.Calls {
			child := refFor(callee)
			calls = append(calls, child)
			refs = append(refs, child)
		}
		record["calls"] = calls
		for _, group := range []struct{ name, items, index string }{{"inputWrites", "writes", "writeIndex"}, {"resultAliases", "aliases", "aliasIndex"}} {
			evidence := record[group.name].(map[string]interface{})
			for _, item := range evidence[group.items].([]interface{}) {
				value := item.(map[string]interface{})
				via, exists := value["via"].(map[string]interface{})
				if !exists {
					continue
				}
				child := refFor(via["function"].(string))
				via["domain"] = child.Domain
				via["authority"] = child.Authority
				refs = append(refs, child)
			}
		}
		key := refKey(ref)
		records[key] = record
		references[key] = refs
		encoded, err := json.Marshal(record)
		must(err)
		recordSizes[key] = len(encoded)
	}
	// Recheck selected source bytes after inference; a changing working tree is
	// never silently attached to the previously captured compiler source map.
	packageSizes := map[string]int{}
	for _, entry := range packages {
		for _, file := range entry.Files {
			if fileDigest(filepath.Join(root, filepath.FromSlash(file.Path))) != file.Digest {
				panic("repository source changed during effects analysis")
			}
		}
		encoded, err := json.Marshal(entry)
		must(err)
		packageSizes[entry.ImportPath] = len(encoded)
	}
	baselineAfter, err := json.Marshal(baseline.results)
	must(err)
	if string(baselineBefore) != string(baselineAfter) {
		panic("repository inference mutated baseline summaries")
	}
	envelope := map[string]interface{}{"kind": "GoRepositoryEffects", "sourceCoordinates": physicalSourceCoordinates(), "version": 1, "policy": "go-repository-effects-v1", "scope": "selected-repository-root-effects", "complete": false, "compiler": facts.Compiler, "target": facts.Target, "compilerFactsDigest": digest(factsRaw), "dependencyInventoryDigest": digest(dependencyRaw), "buildDigest": dependency.BuildDigest, "policyDigest": sharedEffectPolicyDigest(policyFile), "adapterDigest": repositoryAdapterDigest(acquisitionFile, adapterFile), "repositoryPackages": []repositoryEffectPackage{}, "rootRefs": []repositoryEffectRef{}, "functions": []map[string]interface{}{}, "dependencyExtensions": []map[string]interface{}{}, "omittedRoots": []repositoryEffectRef{}, "omittedRootCount": 0, "omittedRootsTruncated": false, "unknowns": []string{}, "limits": repositoryEffectsLimits()}
	base, err := json.Marshal(envelope)
	must(err)
	// Reserve the entire bounded root/omission audit and small counter/reason
	// overhead up front, then admit only whole immutable certificate closures.
	used := len(base) + repositoryEffectsRootAuditBytes + 4096
	admitted := map[string]bool{}
	admittedPackages := map[string]bool{}
	chosen := []repositoryEffectRef{}
	omitted := []repositoryEffectRef{}
	omittedCount, auditBytes, auditCount := 0, 0, 0
	truncated := false
	// Diagnostics are bounded and separate from the proof envelope. They explain
	// the first failed closure edge; they never authorize an omitted record.
	diagnostics := []map[string]interface{}{}
	diagnosticBytes, diagnosticOmitted := 0, 0
	addDiagnostic := func(row map[string]interface{}) {
		encoded, err := json.Marshal(row)
		must(err)
		if len(diagnostics) >= 256 || diagnosticBytes+len(encoded)+1 > 256*1024-4096 {
			diagnosticOmitted++
			return
		}
		diagnosticBytes += len(encoded) + 1
		diagnostics = append(diagnostics, row)
	}
	for _, id := range ordered(direct) {
		ref := refFor(id)
		encoded, _ := json.Marshal(ref)
		if auditCount >= repositoryEffectsRootAuditCount || auditBytes+len(encoded)+1 > repositoryEffectsRootAuditBytes {
			omittedCount++
			truncated = true
			addDiagnostic(map[string]interface{}{"root": ref, "reason": "root-audit-budget"})
			continue
		}
		auditCount++
		auditBytes += len(encoded) + 1
		queue := []repositoryEffectRef{ref}
		closure := map[string]bool{}
		closurePackages := map[string]bool{}
		baselineSeen := map[string]bool{}
		valid := true
		failure := map[string]interface{}{"root": ref}
		extra := 0
		for len(queue) > 0 {
			current := queue[len(queue)-1]
			queue = queue[:len(queue)-1]
			key := refKey(current)
			if current.Authority == "dependency-effects" {
				child := baseline.results[current.Function]
				if current.Domain != "dependency" || child == nil {
					failure["reason"], failure["unavailableRef"] = "baseline-record-unavailable", current
					valid = false
					break
				}
				if baselineSeen[current.Function] {
					continue
				}
				baselineSeen[current.Function] = true
				for _, callee := range child.Calls {
					queue = append(queue, repositoryEffectRef{Domain: "dependency", Authority: "dependency-effects", Function: callee})
				}
				for _, write := range child.InputWrites.Writes {
					if write.Via != nil {
						queue = append(queue, repositoryEffectRef{Domain: "dependency", Authority: "dependency-effects", Function: write.Via.Function})
					}
				}
				for _, alias := range child.ResultAliases.Aliases {
					if alias.Via != nil {
						queue = append(queue, repositoryEffectRef{Domain: "dependency", Authority: "dependency-effects", Function: alias.Via.Function})
					}
				}
				continue
			}
			if admitted[key] || closure[key] {
				continue
			}
			if records[key] == nil {
				failure["reason"], failure["unavailableRef"] = "record-unavailable", current
				if reason := recordExclusions[current.Function]; reason != "" {
					failure["recordExclusion"] = reason
				}
				if summary := a.results[current.Function]; summary != nil {
					failure["analysisReasons"] = summary.Reasons
				}
				valid = false
				break
			}
			closure[key] = true
			extra += recordSizes[key] + 1
			if current.Domain == "repository" {
				path := records[key]["package"].(string)
				if !admittedPackages[path] && !closurePackages[path] {
					closurePackages[path] = true
					extra += packageSizes[path] + 1
				}
			}
			if len(admitted)+len(closure) > effectMaxFunctions || len(admittedPackages)+len(closurePackages) > effectMaxPackages || used+extra > repositoryEffectsMaxBytes {
				failure["reason"], failure["unavailableRef"] = "closure-budget", current
				failure["functions"], failure["packages"], failure["bytes"] = len(admitted)+len(closure), len(admittedPackages)+len(closurePackages), used+extra
				valid = false
				break
			}
			queue = append(queue, references[key]...)
		}
		if !valid {
			addDiagnostic(failure)
			omitted = append(omitted, ref)
			omittedCount++
			unknowns["repository-root-closure-unavailable-or-budget"] = true
			continue
		}
		for key := range closure {
			admitted[key] = true
		}
		for path := range closurePackages {
			admittedPackages[path] = true
		}
		used += extra
		chosen = append(chosen, ref)
	}
	sourceRecords, extensions := []map[string]interface{}{}, []map[string]interface{}{}
	keys := make([]string, 0, len(admitted))
	for key := range admitted {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		record := records[key]
		if record["domain"] == "repository" {
			sourceRecords = append(sourceRecords, record)
		} else {
			extensions = append(extensions, record)
		}
	}
	// Serialization order is function identity, not map/ref field order.
	byID := func(records []map[string]interface{}) {
		sort.Slice(records, func(i, j int) bool { return records[i]["id"].(string) < records[j]["id"].(string) })
	}
	byID(sourceRecords)
	byID(extensions)
	packageList := []repositoryEffectPackage{}
	for path := range admittedPackages {
		packageList = append(packageList, packages[path])
	}
	sort.Slice(packageList, func(i, j int) bool { return packageList[i].ImportPath < packageList[j].ImportPath })
	envelope["repositoryPackages"] = packageList
	envelope["rootRefs"], envelope["functions"], envelope["dependencyExtensions"] = chosen, sourceRecords, extensions
	instanceAnalyzer = a
	instanceRecords = append(append(baselineInstanceRecords, sourceRecords...), extensions...)
	envelope["omittedRoots"], envelope["omittedRootCount"], envelope["omittedRootsTruncated"] = omitted, omittedCount, truncated
	if truncated {
		unknowns["repository-root-audit-budget"] = true
	}
	envelope["unknowns"] = effectSorted(unknowns)
	body, err := json.Marshal(envelope)
	must(err)
	if len(body) > repositoryEffectsMaxBytes {
		// Only the bounded audit/package envelope itself can defeat the reserved
		// admission bound. Preserve explicit unavailability rather than partial refs.
		envelope["repositoryPackages"] = []repositoryEffectPackage{}
		envelope["rootRefs"] = []repositoryEffectRef{}
		envelope["functions"] = []map[string]interface{}{}
		envelope["dependencyExtensions"] = []map[string]interface{}{}
		envelope["omittedRoots"] = []repositoryEffectRef{}
		envelope["omittedRootCount"] = len(direct)
		envelope["omittedRootsTruncated"] = len(direct) > 0
		envelope["unknowns"] = []string{"repository-audit-envelope-byte-budget"}
		body, err = json.Marshal(envelope)
		must(err)
		if len(body) > repositoryEffectsMaxBytes {
			panic("repository effect unavailable envelope exceeds bound")
		}
	}
	summaryDemand := newGoEvaluationSummaryDemand("repository-effects")
	if summaryDemand != nil {
		envelope["evaluationSummaryDemand"] = summaryDemand.receipt
		body, err = json.Marshal(envelope)
		must(err)
	}
	if evaluationPolicyDigest != "" {
		retained := append(append([]map[string]interface{}{}, sourceRecords...), extensions...)
		// If the baseline envelope fell back, it has no admitted declarations.
		if len(envelope["functions"].([]map[string]interface{})) == 0 && len(envelope["dependencyExtensions"].([]map[string]interface{})) == 0 {
			retained = nil
		}
		carrier := newCarrierAdapterCapability(carrierAdapterPolicy(evaluationPolicyDigest), true)
		carrier.verifyDemandContext(facts.Compiler, facts.Target, facts.SourceDigests)
		if carrier != nil && carrier.demand != nil {
			carrier.authority = "repository-effects"
			envelope["carrierDemand"] = carrier.demandReceipt()
			body, err = json.Marshal(envelope)
			must(err)
		}
		if capability := a.evaluationSummaries(retained, "repository-effects", facts.SourceDigests, len(body), summaryDemand, carrier); capability != nil {
			envelope["evaluationProvenance"] = capability
			body, err = json.Marshal(envelope)
			must(err)
		}
		if carrier != nil {
			reserve := 0
			if carrier.demand != nil {
				reserve = 32768
			}
			if selected := carrierAdapterFit(carrier, len(body)+reserve, 8*1024*1024); selected != nil {
				envelope["carrierFlow"] = selected
				body, err = json.Marshal(envelope)
				must(err)
			}
		}
	}
	if summaryDemand != nil {
		cap, _ := envelope["evaluationProvenance"].(*evaluationFunctionCapability)
		summaryDemand.finish(cap)
	}
	// Fitting may return nil after updating demand outcomes. Serialize the
	// receipt again even when no optional capability fits.
	body, err = json.Marshal(envelope)
	must(err)
	writeRepositoryEffectArtifact(output, body)
	diagnosticBody, err := json.Marshal(map[string]interface{}{"kind": "GoRepositoryOmissionDiagnostics", "version": 1, "proofAuthority": false, "reasons": diagnostics, "omittedDiagnosticCount": diagnosticOmitted})
	must(err)
	diagnosticFile, err := os.OpenFile(filepath.Join(filepath.Dir(output), "pw-go-repository-omission-diagnostics.json"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	must(err)
	_, diagnosticErr := diagnosticFile.Write(diagnosticBody)
	diagnosticCloseErr := diagnosticFile.Close()
	must(diagnosticErr)
	must(diagnosticCloseErr)
	fmt.Fprintf(os.Stderr, "bound %d repository functions and %d external extensions (%d bytes)\n", len(sourceRecords), len(extensions), len(body))
}
