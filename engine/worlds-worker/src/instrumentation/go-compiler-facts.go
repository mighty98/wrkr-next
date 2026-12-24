// Native compiler facts for the selected build, before instrumentation.
// Resolve owns causal interpretation; this collector makes no closure claim.
package main

import (
	"bytes"
	"container/heap"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
)

type sourcePackage struct {
	Dir, ImportPath, Export              string
	GoFiles, CgoFiles, SFiles, SysoFiles []string
	Imports                              []string
	Module                               *struct{ GoVersion string }
}
type sourceSymbol struct {
	EntryID    string    `json:"entryId,omitempty"`
	ID         string    `json:"id"`
	SourceKind string    `json:"sourceKind,omitempty"`
	Path       string    `json:"path"`
	Name       string    `json:"name"`
	StartLine  int       `json:"startLine"`
	EndLine    int       `json:"endLine"`
	Start, End token.Pos `json:"-"`
}
type sourceCall struct {
	Owner     string `json:"owner"`
	Path      string `json:"path"`
	Line      int    `json:"line"`
	Column    int    `json:"column"`
	Kind      string `json:"kind"`
	Execution string `json:"execution,omitempty"`
	Target    string `json:"target,omitempty"`
}

type instantiationSiteKey struct {
	owner, path string
	start, end  int
}
type callBindingRange struct {
	StartOffset int `json:"startOffset"`
	EndOffset   int `json:"endOffset"`
	Line        int `json:"line"`
	Column      int `json:"column"`
	EndLine     int `json:"endLine"`
	EndColumn   int `json:"endColumn"`
}
type callBindingActual struct {
	callBindingRange
	Type string `json:"type"`
}
type callBindingFormal struct {
	Kind  string `json:"kind"`
	Index *int   `json:"index,omitempty"`
}
type callBindingRoot struct {
	Kind       string `json:"kind"`
	ID         string `json:"id,omitempty"`
	Owner      string `json:"owner,omitempty"`
	FormalKind string `json:"formalKind,omitempty"`
	Index      *int   `json:"index,omitempty"`
}
type bindingResultWitness struct {
	StartOffset int `json:"startOffset"`
	EndOffset   int `json:"endOffset"`
	StartLine   int `json:"startLine"`
	EndLine     int `json:"endLine"`
	StartColumn int `json:"startColumn"`
	EndColumn   int `json:"endColumn"`
}
type bindingResultStep struct {
	Kind      string `json:"kind"`
	Package   string `json:"package,omitempty"`
	OwnerType string `json:"ownerType,omitempty"`
	Name      string `json:"name,omitempty"`
	Index     []int  `json:"index,omitempty"`
	Container string `json:"container,omitempty"`
}
type bindingResultLocal struct {
	ID          string               `json:"id"`
	Definition  bindingResultWitness `json:"definition"`
	Initializer bindingResultWitness `json:"initializer"`
}
type bindingResultOrigin struct {
	Owner       string               `json:"owner"`
	Path        string               `json:"path"`
	StartOffset int                  `json:"startOffset"`
	EndOffset   int                  `json:"endOffset"`
	Target      string               `json:"target"`
	ResultIndex int                  `json:"resultIndex"`
	Steps       []bindingResultStep  `json:"steps"`
	ViaLocals   []bindingResultLocal `json:"viaLocals"`
}
type bindingResultWrite struct {
	ResultIndex int                  `json:"resultIndex"`
	Steps       []bindingResultStep  `json:"steps"`
	Mode        string               `json:"mode"`
	Witness     bindingResultWitness `json:"witness"`
	ViaLocals   []bindingResultLocal `json:"viaLocals"`
	Unknowns    []string             `json:"unknowns"`
}
type bindingResultUse struct {
	Version     int                  `json:"version"`
	Complete    bool                 `json:"complete"`
	UseCoverage string               `json:"useCoverage"`
	Writes      []bindingResultWrite `json:"writes"`
	Unknowns    []string             `json:"unknowns"`
}
type bindingResultStorage struct {
	Index   int    `json:"index"`
	Storage string `json:"storage"`
	Type    string `json:"type"`
}
type callBindingValue struct {
	ResultOrigins []bindingResultOrigin `json:"resultOrigins"`
	ActualIndex   int                   `json:"actualIndex"`
	Passing       string                `json:"passing"`
	Storage       string                `json:"storage"`
	Root          callBindingRoot       `json:"root"`
	PackageRoots  []string              `json:"packageRoots"`
	Unknowns      []string              `json:"unknowns"`
}
type callBindingInput struct {
	Formal callBindingFormal `json:"formal"`
	callBindingValue
}
type callBindingPackElement struct {
	callBindingValue
	Conversion string `json:"conversion"`
}
type callBindingPack struct {
	Kind           string                   `json:"kind"`
	Version        int                      `json:"version"`
	Formal         callBindingFormal        `json:"formal"`
	SliceType      string                   `json:"sliceType"`
	ElementType    string                   `json:"elementType"`
	SliceTypeKey   string                   `json:"sliceTypeKey,omitempty"`
	ElementTypeKey string                   `json:"elementTypeKey,omitempty"`
	Allocation     string                   `json:"allocation"`
	Length         int                      `json:"length"`
	Elements       []callBindingPackElement `json:"elements"`
}

func bindingActualValues(site *callBindingSite) []*callBindingValue {
	values := make([]*callBindingValue, 0, len(site.Inputs))
	for i := range site.Inputs {
		values = append(values, &site.Inputs[i].callBindingValue)
	}
	if site.VariadicPack != nil {
		for i := range site.VariadicPack.Elements {
			values = append(values, &site.VariadicPack.Elements[i].callBindingValue)
		}
	}
	return values
}

type callBindingSelection struct {
	Kind     string `json:"kind"`
	Index    []int  `json:"index"`
	Indirect bool   `json:"indirect"`
}
type argumentCopyWitness struct {
	Owner       string `json:"owner"`
	Path        string `json:"path"`
	Target      string `json:"target"`
	StartOffset int    `json:"startOffset"`
	EndOffset   int    `json:"endOffset"`
	ActualIndex int    `json:"actualIndex"`
	Type        string `json:"type"`
	BasicKind   string `json:"basicKind"`
	Evaluation  string `json:"evaluation"`
}
type argumentCopyInventory struct {
	Kind                string                `json:"kind"`
	Version             int                   `json:"version"`
	Scope               string                `json:"scope"`
	Complete            bool                  `json:"complete"`
	Limits              map[string]int        `json:"limits"`
	Witnesses           []argumentCopyWitness `json:"witnesses"`
	OmittedWitnessCount int                   `json:"omittedWitnessCount"`
	Truncated           bool                  `json:"truncated"`
}

type callBindingSite struct {
	ReceiverAdjustment    *evaluationReceiverAdjustment    `json:"receiverAdjustment,omitempty"`
	NativeInstanceContext *evaluationNativeInstanceContext `json:"nativeInstanceContext,omitempty"`
	argumentCopies        []argumentCopyWitness

	callBindingRange
	Owner         string                 `json:"owner"`
	Path          string                 `json:"path"`
	Target        string                 `json:"target"`
	Actuals       []callBindingActual    `json:"actuals"`
	ResultCount   int                    `json:"resultCount"`
	ResultStorage []bindingResultStorage `json:"resultStorage"`
	ResultUse     bindingResultUse       `json:"resultUse"`
	Inputs        []callBindingInput     `json:"inputs"`
	VariadicPack  *callBindingPack       `json:"variadicPack,omitempty"`
	Selection     *callBindingSelection  `json:"selection,omitempty"`
	Unknowns      []string               `json:"unknowns"`
}
type callBindingFacts struct {
	Kind         string            `json:"kind"`
	Version      int               `json:"version"`
	Scope        string            `json:"scope"`
	Complete     bool              `json:"complete"`
	Truncated    bool              `json:"truncated"`
	OmittedSites int               `json:"omittedSites"`
	Sites        []callBindingSite `json:"sites"`
	bytes        int
	candidates   bindingCandidateHeap
}

const (
	bindingMaxShardBytes    = 256 * 1024
	bindingMaxSitesPerShard = 64
	bindingMaxStoredBytes   = 16 * 1024 * 1024
	bindingMaxStoredSites   = 16384
	bindingMaxOwners        = 4096
	bindingMaxShards        = 4096
	bindingMaxIndexBytes    = 2 * 1024 * 1024
)

type bindingCandidate struct {
	site  callBindingSite
	bytes int
}
type bindingCandidateHeap []bindingCandidate

func bindingSiteLess(a, b callBindingSite) bool {
	if a.Path != b.Path {
		return a.Path < b.Path
	}
	if a.StartOffset != b.StartOffset {
		return a.StartOffset < b.StartOffset
	}
	if a.EndOffset != b.EndOffset {
		return a.EndOffset < b.EndOffset
	}
	if a.Owner != b.Owner {
		return a.Owner < b.Owner
	}
	return a.Target < b.Target
}
func (h bindingCandidateHeap) Len() int            { return len(h) }
func (h bindingCandidateHeap) Less(i, j int) bool  { return bindingSiteLess(h[j].site, h[i].site) }
func (h bindingCandidateHeap) Swap(i, j int)       { h[i], h[j] = h[j], h[i] }
func (h *bindingCandidateHeap) Push(v interface{}) { *h = append(*h, v.(bindingCandidate)) }
func (h *bindingCandidateHeap) Pop() interface{} {
	old := *h
	v := old[len(old)-1]
	*h = old[:len(old)-1]
	return v
}

type callBindingShardDescriptor struct {
	Digest string `json:"digest"`
	Bytes  int    `json:"bytes"`
	Sites  int    `json:"sites"`
}
type callBindingShardOwner struct {
	HasResultLinks  bool                         `json:"hasResultLinks"`
	Owner           string                       `json:"owner"`
	Path            string                       `json:"path"`
	SourceDigest    string                       `json:"sourceDigest"`
	StartLine       int                          `json:"startLine"`
	EndLine         int                          `json:"endLine"`
	DirectSites     int                          `json:"directSites"`
	RetainedSites   int                          `json:"retainedSites"`
	OmittedSites    int                          `json:"omittedSites"`
	UnresolvedSites int                          `json:"unresolvedSites"`
	Shards          []callBindingShardDescriptor `json:"shards"`
}
type callBindingWriterBucket struct {
	Variable string   `json:"variable"`
	Owner    string   `json:"owner"`
	Shards   []string `json:"shards"`
}
type callBindingShardLimits struct {
	MaxShardBytes    int `json:"maxShardBytes"`
	MaxSitesPerShard int `json:"maxSitesPerShard"`
	MaxStoredBytes   int `json:"maxStoredBytes"`
	MaxStoredSites   int `json:"maxStoredSites"`
	MaxOwners        int `json:"maxOwners"`
	MaxShards        int `json:"maxShards"`
	MaxIndexBytes    int `json:"maxIndexBytes"`
}
type callBindingShardIndex struct {
	Kind                 string                    `json:"kind"`
	Version              int                       `json:"version"`
	Scope                string                    `json:"scope"`
	Complete             bool                      `json:"complete"`
	Truncated            bool                      `json:"truncated"`
	OmittedSites         int                       `json:"omittedSites"`
	OmittedOwners        int                       `json:"omittedOwners"`
	WriterIndexTruncated bool                      `json:"writerIndexTruncated"`
	Limits               callBindingShardLimits    `json:"limits"`
	Owners               []callBindingShardOwner   `json:"owners"`
	PackageRootWriters   []callBindingWriterBucket `json:"packageRootWriters"`
}
type callBindingShard struct {
	Kind         string            `json:"kind"`
	Version      int               `json:"version"`
	Scope        string            `json:"scope"`
	Complete     bool              `json:"complete"`
	Compiler     string            `json:"compiler"`
	Target       string            `json:"target"`
	Owner        string            `json:"owner"`
	Path         string            `json:"path"`
	SourceDigest string            `json:"sourceDigest"`
	Sites        []callBindingSite `json:"sites"`
}
type bindingArtifact struct {
	body  []byte
	sites []callBindingSite
}

func bindingDigest(body []byte) string {
	sum := sha256.Sum256(body)
	return "sha256:" + hex.EncodeToString(sum[:])
}
func bindingUnresolved(site callBindingSite) bool {
	if len(site.Unknowns) > 0 || len(site.ResultUse.Unknowns) > 0 || site.ResultUse.UseCoverage != "complete-syntactic" {
		return true
	}
	for _, item := range site.ResultStorage {
		if item.Storage == "unknown" {
			return true
		}
	}
	for _, write := range site.ResultUse.Writes {
		if len(write.Unknowns) > 0 {
			return true
		}
	}
	for _, input := range bindingActualValues(&site) {
		if len(input.Unknowns) > 0 || input.Root.Kind == "unknown" || input.Passing == "unknown" || input.Storage == "unknown" || (input.Storage != "value-only" && (input.Root.Kind != "package" || len(input.PackageRoots) == 0)) {
			return true
		}
	}
	return false
}

// Optional proof admission never changes native binding bytes or their budgets.
func buildArgumentCopies(artifacts map[string]bindingArtifact, baselineBytes int) *argumentCopyInventory {
	const maxBytes = 2 * 1024 * 1024
	const maxWitnesses = 8192
	candidates := []argumentCopyWitness{}
	for _, artifact := range artifacts {
		for _, site := range artifact.sites {
			candidates = append(candidates, site.argumentCopies...)
		}
	}
	sort.Slice(candidates, func(i, j int) bool {
		a, b := candidates[i], candidates[j]
		if a.Path != b.Path {
			return a.Path < b.Path
		}
		if a.StartOffset != b.StartOffset {
			return a.StartOffset < b.StartOffset
		}
		if a.EndOffset != b.EndOffset {
			return a.EndOffset < b.EndOffset
		}
		if a.Owner != b.Owner {
			return a.Owner < b.Owner
		}
		if a.Target != b.Target {
			return a.Target < b.Target
		}
		return a.ActualIndex < b.ActualIndex
	})
	result := &argumentCopyInventory{Kind: "GoArgumentCopies", Version: 1, Scope: "typed-basic-parameter-value-copy-v1", Limits: map[string]int{"maxWitnesses": maxWitnesses, "maxBytes": maxBytes}, Witnesses: []argumentCopyWitness{}}
	fits := func(count int) bool {
		result.Witnesses = candidates[:count]
		result.OmittedWitnessCount = len(candidates) - count
		result.Truncated = result.OmittedWitnessCount > 0
		raw, err := json.Marshal(result)
		must(err)
		return len(raw) <= maxBytes && baselineBytes+len(`,"argumentCopies":`)+len(raw) < 8*1024*1024
	}
	if !fits(0) {
		fmt.Fprintln(os.Stderr, "argument-copy capability unavailable: original primary facts leave no optional header capacity")
		return nil
	}
	high := len(candidates)
	if high > maxWitnesses {
		high = maxWitnesses
	}
	low := 0
	for low < high {
		mid := low + (high-low+1)/2
		if fits(mid) {
			low = mid
		} else {
			high = mid - 1
		}
	}
	fits(low)
	return result
}

// This is a safe-Go basic parameter transfer claim, not evaluation purity or
// disjointness under unsafe/native/reflection effects in the callee.
func basicArgumentCopy(expression ast.Expr, actual, formal types.Type, info *types.Info) (string, string, bool) {
	if actual == nil || formal == nil || !types.Identical(actual, formal) {
		return "", "", false
	}
	basic, ok := actual.Underlying().(*types.Basic)
	if !ok || basic.Info()&types.IsUntyped != 0 {
		return "", "", false
	}
	names := map[types.BasicKind]string{types.Bool: "bool", types.Int: "int", types.Int8: "int8", types.Int16: "int16", types.Int32: "int32", types.Int64: "int64", types.Uint: "uint", types.Uint8: "uint8", types.Uint16: "uint16", types.Uint32: "uint32", types.Uint64: "uint64", types.Uintptr: "uintptr", types.Float32: "float32", types.Float64: "float64", types.Complex64: "complex64", types.Complex128: "complex128", types.String: "string"}
	kind, ok := names[basic.Kind()]
	if !ok {
		return "", "", false
	}
	safe, work := true, 0
	ast.Inspect(expression, func(node ast.Node) bool {
		if node == nil {
			return false
		}
		work++
		if work > 512 {
			safe = false
			return false
		}
		if _, literal := node.(*ast.FuncLit); literal {
			safe = false
			return false
		}
		if e, ok := node.(ast.Expr); ok {
			if t := info.TypeOf(e); t != nil {
				if b, ok := t.Underlying().(*types.Basic); ok && b.Kind() == types.UnsafePointer {
					safe = false
					return false
				}
			}
		}
		if id, ok := node.(*ast.Ident); ok {
			if object := info.Uses[id]; object != nil && object.Pkg() != nil && object.Pkg().Path() == "unsafe" {
				safe = false
				return false
			}
		}
		return safe
	})
	if !safe {
		return "", "", false
	}
	evaluation := "runtime"
	if info.Types[expression].Value != nil {
		evaluation = "constant"
	}
	return kind, evaluation, true
}

func buildBindingShards(result *facts) (*callBindingShardIndex, map[string]bindingArtifact) {
	index := &callBindingShardIndex{Kind: "GoCallBindingShardIndex", Version: 2, Scope: "typed-formal-actual-may-alias-v1", Limits: callBindingShardLimits{bindingMaxShardBytes, bindingMaxSitesPerShard, bindingMaxStoredBytes, bindingMaxStoredSites, bindingMaxOwners, bindingMaxShards, bindingMaxIndexBytes}, Owners: []callBindingShardOwner{}, PackageRootWriters: []callBindingWriterBucket{}}
	symbols := map[string]sourceSymbol{}
	for _, symbol := range result.Symbols {
		symbols[symbol.ID] = symbol
	}
	directCounts := map[string]int{}
	totalDirect := 0
	for _, call := range result.Calls {
		if call.Kind == "direct" {
			directCounts[call.Owner]++
			totalDirect++
		}
	}
	ownerIDs := []string{}
	for id := range directCounts {
		ownerIDs = append(ownerIDs, id)
	}
	sort.Strings(ownerIDs)
	byOwner := map[string][]callBindingSite{}
	for _, site := range result.CallBindings.Sites {
		byOwner[site.Owner] = append(byOwner[site.Owner], site)
	}
	artifacts := map[string]bindingArtifact{}
	storedBytes := 0
	for ordinal, id := range ownerIDs {
		if ordinal >= bindingMaxOwners {
			break
		}
		symbol, ok := symbols[id]
		if !ok {
			panic("direct call lacks indexed source owner")
		}
		sourceDigest, ok := result.SourceDigests[symbol.Path]
		if !ok {
			panic("binding owner lacks finalized source digest")
		}
		owner := callBindingShardOwner{Owner: id, Path: symbol.Path, SourceDigest: sourceDigest, StartLine: symbol.StartLine, EndLine: symbol.EndLine, DirectSites: directCounts[id], Shards: []callBindingShardDescriptor{}}
		group := []callBindingSite{}
		encode := func(sites []callBindingSite) []byte {
			body, err := json.Marshal(callBindingShard{Kind: "GoCallBindingShard", Version: 2, Scope: index.Scope, Compiler: result.Compiler, Target: result.Target, Owner: id, Path: symbol.Path, SourceDigest: sourceDigest, Sites: sites})
			must(err)
			return body
		}
		flush := func() {
			if len(group) == 0 {
				return
			}
			body := encode(group)
			if len(body) <= bindingMaxShardBytes && len(artifacts) < bindingMaxShards && storedBytes+len(body) <= bindingMaxStoredBytes {
				hash := bindingDigest(body)
				if _, exists := artifacts[hash]; exists {
					panic("duplicate binding shard identity")
				}
				sites := append([]callBindingSite{}, group...)
				artifacts[hash] = bindingArtifact{body: body, sites: sites}
				storedBytes += len(body)
				owner.Shards = append(owner.Shards, callBindingShardDescriptor{Digest: hash, Bytes: len(body), Sites: len(sites)})
				owner.RetainedSites += len(sites)
				for _, site := range sites {
					if bindingHasResultLinks(site) {
						owner.HasResultLinks = true
					}
					if bindingUnresolved(site) {
						owner.UnresolvedSites++
					}
				}
			}
			group = []callBindingSite{}
		}
		for _, site := range byOwner[id] {
			if site.Path != owner.Path {
				panic("binding site owner/source mismatch")
			}
			trial := append(append([]callBindingSite{}, group...), site)
			if len(trial) > bindingMaxSitesPerShard || len(encode(trial)) > bindingMaxShardBytes {
				flush()
			}
			if len(encode([]callBindingSite{site})) > bindingMaxShardBytes {
				continue
			}
			group = append(group, site)
		}
		flush()
		owner.OmittedSites = owner.DirectSites - owner.RetainedSites
		if owner.OmittedSites < 0 {
			panic("binding owner exceeds source direct calls")
		}
		sort.Slice(owner.Shards, func(i, j int) bool { return owner.Shards[i].Digest < owner.Shards[j].Digest })
		index.Owners = append(index.Owners, owner)
	}
	rebuild := func() {
		retained := 0
		buckets := map[string]*callBindingWriterBucket{}
		seen := map[string]map[string]bool{}
		for _, owner := range index.Owners {
			retained += owner.RetainedSites
			for _, descriptor := range owner.Shards {
				for _, site := range artifacts[descriptor.Digest].sites {
					for _, input := range bindingActualValues(&site) {
						if input.Storage != "reference-bearing" {
							continue
						}
						for _, variable := range input.PackageRoots {
							key := variable + "\x00" + owner.Owner
							if buckets[key] == nil {
								buckets[key] = &callBindingWriterBucket{Variable: variable, Owner: owner.Owner, Shards: []string{}}
								seen[key] = map[string]bool{}
							}
							if !seen[key][descriptor.Digest] {
								buckets[key].Shards = append(buckets[key].Shards, descriptor.Digest)
								seen[key][descriptor.Digest] = true
							}
						}
					}
				}
			}
		}
		for _, owner := range index.Owners {
			if owner.HasResultLinks {
				for _, bucket := range buckets {
					if bucket.Owner == owner.Owner {
						bucket.Shards = []string{}
						for _, descriptor := range owner.Shards {
							bucket.Shards = append(bucket.Shards, descriptor.Digest)
						}
					}
				}
			}
		}
		keys := []string{}
		for key := range buckets {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		index.PackageRootWriters = []callBindingWriterBucket{}
		for _, key := range keys {
			bucket := buckets[key]
			sort.Strings(bucket.Shards)
			index.PackageRootWriters = append(index.PackageRootWriters, *bucket)
		}
		index.OmittedSites = totalDirect - retained
		index.OmittedOwners = len(ownerIDs) - len(index.Owners)
		index.Truncated = index.OmittedSites > 0 || index.OmittedOwners > 0
		index.WriterIndexTruncated = index.Truncated
	}
	// Directory admission is a monotonic owner prefix. Bound exact JSON size
	// checks logarithmically rather than rescanning once per omitted owner.
	allOwners := index.Owners
	fits := func(count int) bool {
		index.Owners = allOwners[:count]
		rebuild()
		body, err := json.Marshal(index)
		must(err)
		return len(body) <= bindingMaxIndexBytes
	}
	if !fits(len(allOwners)) {
		low, high := 0, len(allOwners)
		for low < high {
			mid := low + (high-low+1)/2
			if fits(mid) {
				low = mid
			} else {
				high = mid - 1
			}
		}
		if !fits(low) {
			panic("binding index wrapper exceeds ceiling")
		}
	}

	retainedArtifacts := map[string]bindingArtifact{}
	for _, owner := range index.Owners {
		for _, descriptor := range owner.Shards {
			retainedArtifacts[descriptor.Digest] = artifacts[descriptor.Digest]
		}
	}
	if index.Truncated {
		result.Gaps = append(result.Gaps, struct{ Package, Reason string }{"*", "typed call binding shard budget exhausted; omitted sites/owners and writer index remain unknown"})
	}
	return index, retainedArtifacts
}

// finishImmutableArtifact keeps permission changes and durability on the same
// descriptor that received the bytes. A path lookup is not write authority.
func finishImmutableArtifact(file *os.File, body []byte) (err error) {
	defer func() {
		if closeErr := file.Close(); err == nil {
			err = closeErr
		}
	}()
	n, err := file.Write(body)
	if err != nil {
		return err
	}
	if n != len(body) {
		return io.ErrShortWrite
	}
	if err = file.Chmod(0644); err != nil {
		return err
	}
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0644 || info.Size() != int64(len(body)) {
		return fmt.Errorf("immutable compiler artifact postcondition failed")
	}
	return file.Sync()
}

// The complete manifest is published last. An existing output/sidecar is never
// overwritten. After linking the primary, even a durability error preserves the
// referenced shards; callers must reconcile that output or use a fresh location.
func writeBindingArtifacts(output string, primary []byte, artifacts map[string]bindingArtifact) {
	directory := output + ".bindings"
	if _, err := os.Lstat(output); !os.IsNotExist(err) {
		panic("compiler output already exists or cannot be inspected")
	}
	parent, err := os.Open(filepath.Dir(output))
	must(err)
	defer parent.Close()
	must(os.Mkdir(directory, 0700))
	committed := false
	defer func() {
		if !committed {
			os.RemoveAll(directory)
		}
	}()
	directoryFile, err := os.Open(directory)
	must(err)
	defer directoryFile.Close()
	hashes := []string{}
	for hash := range artifacts {
		hashes = append(hashes, hash)
	}
	sort.Strings(hashes)
	for _, hash := range hashes {
		name := strings.TrimPrefix(hash, "sha256:") + ".json"
		file, err := os.OpenFile(filepath.Join(directory, name), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		must(err)
		must(finishImmutableArtifact(file, artifacts[hash].body))
	}
	temporary, err := os.CreateTemp(filepath.Dir(output), ".pw-go-facts-")
	must(err)
	name := temporary.Name()
	defer os.Remove(name)
	must(finishImmutableArtifact(temporary, primary))
	// Public facts remain readable under an application image's non-root USER.
	// Persist both shard contents and their directory entries before publication.
	must(directoryFile.Chmod(0755))
	directoryInfo, err := directoryFile.Stat()
	must(err)
	if !directoryInfo.IsDir() || directoryInfo.Mode().Perm() != 0755 {
		panic("compiler sidecar directory postcondition failed")
	}
	must(directoryFile.Sync())
	// Persist the sidecar's parent entry before the primary can become visible.
	must(parent.Sync())
	must(os.Link(name, output))
	committed = true
	must(os.Remove(name))
	// A failed sync is reported, but cannot roll back the already-visible primary.
	must(parent.Sync())
}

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

type facts struct {
	receiverSelectedFiles  map[string]string
	receiverFieldFiles     map[string]*receiverFieldSourceFile
	instantiations         *callInstantiationBuilder
	CallInstantiationIndex map[string]any                     `json:"callInstantiationIndex,omitempty"`
	EvaluationDemand       *evaluationDemandReceipt           `json:"evaluationDemand,omitempty"`
	CarrierDemand          interface{}                        `json:"carrierDemand,omitempty"`
	EvaluationProvenance   *evaluationCapability              `json:"evaluationProvenance,omitempty"`
	CarrierFlow            *carrierAdapterCapability          `json:"carrierFlow,omitempty"`
	SourceCoordinates      goSourceCoordinates                `json:"sourceCoordinates"`
	ArgumentCopies         *argumentCopyInventory             `json:"argumentCopies,omitempty"`
	Kind                   string                             `json:"kind"`
	Version                int                                `json:"version"`
	Compiler               string                             `json:"compiler"`
	Target                 string                             `json:"target"`
	ExecutionModes         string                             `json:"executionModes"`
	CausalCompleteness     bool                               `json:"causalCompleteness"`
	SourceDigests          map[string]string                  `json:"sourceDigests"`
	Symbols                []sourceSymbol                     `json:"symbols"`
	Calls                  []sourceCall                       `json:"calls"`
	CallBindings           *callBindingFacts                  `json:"-"`
	CallBindingShards      *callBindingShardIndex             `json:"callBindingShards"`
	DirectState            *directStateFacts                  `json:"directState,omitempty"`
	Gaps                   []struct{ Package, Reason string } `json:"gaps"`
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}
func functionID(fn *types.Func) string {
	name := fn.Name()
	sig := fn.Type().(*types.Signature)
	if receiver := sig.Recv(); receiver != nil {
		t := receiver.Type()
		if p, ok := t.(*types.Pointer); ok {
			t = p.Elem()
		}
		if n, ok := t.(*types.Named); ok {
			name = n.Obj().Name() + "." + name
		}
	}
	packageName := "builtin"
	if fn.Pkg() != nil {
		packageName = fn.Pkg().Path()
	}
	return packageName + "#" + name
}

// A concrete outer receiver can promote a method from an embedded interface.
// Follow the compiler's selection path rather than assuming the outer type
// determines whether dispatch has a statically known implementation.
func interfaceDispatch(selection *types.Selection) bool {
	t := selection.Recv()
	indices := selection.Index()
	for _, index := range indices[:len(indices)-1] {
		if pointer, ok := t.Underlying().(*types.Pointer); ok {
			t = pointer.Elem()
		}
		structure, ok := t.Underlying().(*types.Struct)
		if !ok {
			return true // Unmapped selection must not become a direct edge.
		}
		t = structure.Field(index).Type()
	}
	return types.IsInterface(t)
}

func selectedObject(expr ast.Expr, info *types.Info) (types.Object, bool) {
	switch x := expr.(type) {
	case *ast.Ident:
		return info.Uses[x], false
	case *ast.SelectorExpr:
		if selection := info.Selections[x]; selection != nil {
			return selection.Obj(), interfaceDispatch(selection)
		}
		return info.Uses[x.Sel], false
	case *ast.IndexExpr:
		return selectedObject(x.X, info)
	case *ast.IndexListExpr:
		return selectedObject(x.X, info)
	case *ast.ParenExpr:
		return selectedObject(x.X, info)
	}
	return nil, false
}

type immutableFunctionTarget struct {
	// Callable type authority follows the exact immutable definition; target
	// identity alone cannot reconstruct a captured method's receiver.
	signature            *types.Signature
	methodBinding        bool
	genericInstantiation bool
	id                   string
	assignmentEnd        token.Pos
	recursiveBody        *ast.BlockStmt
	packageLevel         bool
}

func unparen(expression ast.Expr) ast.Expr {
	for {
		parenthesized, ok := expression.(*ast.ParenExpr)
		if !ok {
			return expression
		}
		expression = parenthesized.X
	}
}

// Resolve single-assignment function bindings using compiler object identity.
// A copied function value has the same target, but a mutable variable, registry,
// interface receiver, address escape or uncertain control flow stays dynamic.
// Package bindings are restricted to private initializers in ordinary typed Go;
// unsafe/native mutation remains outside this inference's semantic boundary.
func immutableFunctionTargets(files []*ast.File, info *types.Info, symbols []sourceSymbol, allowPackageBindings bool) map[types.Object]immutableFunctionTarget {
	parents := map[ast.Node]ast.Node{}
	unsafeFiles := map[*ast.File]bool{}
	for _, file := range files {
		stack := []ast.Node{}
		ast.Inspect(file, func(node ast.Node) bool {
			if node == nil {
				stack = stack[:len(stack)-1]
				return true
			}
			if len(stack) > 0 {
				parents[node] = stack[len(stack)-1]
			}
			stack = append(stack, node)
			if branch, ok := node.(*ast.BranchStmt); ok && branch.Tok == token.GOTO {
				unsafeFiles[file] = true
			}
			if declaration, ok := node.(*ast.FuncDecl); ok && declaration.Body == nil {
				allowPackageBindings = false
			}
			return true
		})
		for _, imported := range file.Imports {
			if imported.Path.Value == `"unsafe"` {
				allowPackageBindings = false
			}
		}
		for _, group := range file.Comments {
			for _, comment := range group.List {
				if strings.Contains(comment.Text, "go:linkname") {
					allowPackageBindings = false
				}
			}
		}
	}
	type binding struct {
		value        ast.Expr
		end          token.Pos
		block        *ast.BlockStmt
		file         *ast.File
		packageLevel bool
	}
	declarations := map[types.Object]*ast.BlockStmt{}
	writes := map[types.Object]int{}
	escaped := map[types.Object]bool{}
	bindings := map[types.Object]binding{}
	write := func(identifier *ast.Ident, value ast.Expr, statement ast.Stmt, file *ast.File, packageInitializer bool, end token.Pos) {
		object := info.ObjectOf(identifier)
		variable, ok := object.(*types.Var)
		if !ok || variable.Pkg() == nil {
			return
		}
		if _, ok := variable.Type().Underlying().(*types.Signature); !ok {
			return
		}
		writes[object]++
		if value == nil {
			return
		}
		packageLevel := variable.Parent() == variable.Pkg().Scope()
		block, _ := parents[statement].(*ast.BlockStmt)
		if packageLevel {
			if !packageInitializer || variable.Exported() || !allowPackageBindings {
				return
			}
		} else if block == nil || unsafeFiles[file] {
			return
		}
		bindings[object] = binding{value, end, block, file, packageLevel}
	}
	for _, file := range files {
		ast.Inspect(file, func(node ast.Node) bool {
			switch node := node.(type) {
			case *ast.ValueSpec:
				declaration, _ := parents[node].(*ast.GenDecl)
				statement, _ := parents[declaration].(*ast.DeclStmt)
				block, _ := parents[statement].(*ast.BlockStmt)
				_, packageInitializer := parents[declaration].(*ast.File)
				for i, name := range node.Names {
					if block != nil {
						declarations[info.Defs[name]] = block
					}
					if len(node.Values) > 0 {
						var value ast.Expr
						if len(node.Values) == len(node.Names) {
							value = node.Values[i]
						}
						end := node.End()
						if statement != nil {
							end = statement.End()
						}
						write(name, value, statement, file, packageInitializer, end)
					}
				}
			case *ast.AssignStmt:
				block, _ := parents[node].(*ast.BlockStmt)
				for i, expression := range node.Lhs {
					identifier, ok := unparen(expression).(*ast.Ident)
					if !ok {
						continue
					}
					if object := info.Defs[identifier]; object != nil && block != nil {
						declarations[object] = block
					}
					var value ast.Expr
					if len(node.Rhs) == len(node.Lhs) {
						value = node.Rhs[i]
					}
					write(identifier, value, node, file, false, node.End())
				}
			case *ast.RangeStmt:
				for _, expression := range []ast.Expr{node.Key, node.Value} {
					if identifier, ok := unparen(expression).(*ast.Ident); ok {
						write(identifier, nil, node, file, false, node.End())
					}
				}
			case *ast.UnaryExpr:
				if node.Op == token.AND {
					if identifier, ok := unparen(node.X).(*ast.Ident); ok {
						escaped[info.ObjectOf(identifier)] = true
					}
				}
			}
			return true
		})
	}
	result := map[types.Object]immutableFunctionTarget{}
	visiting := map[types.Object]bool{}
	var resolve func(types.Object) (immutableFunctionTarget, bool)
	resolve = func(object types.Object) (immutableFunctionTarget, bool) {
		if target, ok := result[object]; ok {
			return target, true
		}
		b, ok := bindings[object]
		if !ok || visiting[object] || writes[object] != 1 || escaped[object] || (!b.packageLevel && (declarations[object] == nil || declarations[object] != b.block)) {
			return immutableFunctionTarget{}, false
		}
		visiting[object] = true
		defer delete(visiting, object)
		target := immutableFunctionTarget{assignmentEnd: b.end, packageLevel: b.packageLevel}
		ast.Inspect(b.value, func(node ast.Node) bool {
			if _, literal := node.(*ast.FuncLit); literal {
				return false
			}
			if id, ok := node.(*ast.Ident); ok {
				if _, instance := info.Instances[id]; instance {
					target.genericInstantiation = true
				}
			}
			return true
		})
		if literal, ok := unparen(b.value).(*ast.FuncLit); ok {
			for _, symbol := range symbols {
				if symbol.Start == literal.Body.Pos() && symbol.End == literal.Body.End() {
					target.id, target.recursiveBody = symbol.ID, literal.Body
					target.signature, _ = info.TypeOf(literal).Underlying().(*types.Signature)
					break
				}
			}
		} else {
			valueObject, dynamic := selectedObject(b.value, info)
			switch value := valueObject.(type) {
			case *types.Func:
				if !dynamic {
					target.id = functionID(value)
					target.signature, _ = value.Type().(*types.Signature)
					if selector, ok := unparen(b.value).(*ast.SelectorExpr); ok {
						selection := info.Selections[selector]
						target.methodBinding = selection != nil && (selection.Kind() == types.MethodVal || selection.Kind() == types.MethodExpr)
					}
				}
			case *types.Var:
				prior, ok := resolve(value)
				// The alias must copy an already initialized value. The special
				// recursive-literal allowance never transfers through an alias.
				if ok && (prior.packageLevel || (!b.packageLevel && b.value.Pos() >= prior.assignmentEnd)) {
					target.id = prior.id
					target.signature = prior.signature
					target.methodBinding = prior.methodBinding
					target.genericInstantiation = target.genericInstantiation || prior.genericInstantiation
				}
			}
		}
		if target.id == "" {
			return immutableFunctionTarget{}, false
		}
		result[object] = target
		return target, true
	}
	for object := range bindings {
		resolve(object)
	}
	return result
}

// Evaluation demand changes scheduling only. Every returned DAG still uses the
// normal typed collector, source binding, shard filter and unchanged budgets.
type evaluationDemandOutcome struct {
	Actual evaluationDemandActual `json:"actual"`
	Status string                 `json:"status"`
	Reason *string                `json:"reason"`
}
type evaluationDemandReceipt struct {
	Kind                string                    `json:"kind"`
	Version             int                       `json:"version"`
	Digest              string                    `json:"digest"`
	Scope               evaluationDemandScope     `json:"scope"`
	Requested           int                       `json:"requested"`
	UnrequestedCount    int                       `json:"unrequestedCount"`
	Outcomes            []evaluationDemandOutcome `json:"outcomes"`
	OmittedOutcomeCount int                       `json:"omittedOutcomeCount"`
}
type evaluationDemandState struct {
	request   evaluationDemandRequest
	receipt   evaluationDemandReceipt
	positions map[string]int
	computed  map[string]bool
	resolved  map[string]string
}

func evaluationDemandKey(owner, path string, target *string, start, end, index int) string {
	raw, _ := json.Marshal([]interface{}{owner, path, target, start, end, index})
	return string(raw)
}
func evaluationDemandReason(text string) *string { return &text }
func readEvaluationDemand(cap *evaluationCapability) *evaluationDemandState {
	file := os.Getenv("PW_GO_EVALUATION_DEMAND")
	if file == "" {
		return nil
	}
	if cap == nil {
		panic("evaluation demand requires native capability")
	}
	request, raw := readGoEvaluationDemandRequest(cap.PolicyDigest)
	state := &evaluationDemandState{request: request, positions: map[string]int{}, computed: map[string]bool{}, receipt: evaluationDemandReceipt{Kind: "GoEvaluationDemandReceipt", Version: 1, Digest: evaluationDigest(raw), Scope: request.evaluationDemandScope, Requested: len(request.Actuals), Outcomes: []evaluationDemandOutcome{}}}
	for i, a := range request.Actuals {
		if a.Owner == "" || a.Path == "" || strings.HasPrefix(a.Path, "/") || strings.ContainsAny(a.Path, "\\\x00\r\n") || !carrierDemandHash(a.FileDigest) || a.StartOffset < 0 || a.EndOffset <= a.StartOffset || a.ActualIndex < 0 || a.ActualIndex > 4095 {
			panic("evaluation demand actual")
		}
		for _, part := range strings.Split(a.Path, "/") {
			if part == "" || part == "." || part == ".." {
				panic("evaluation demand path")
			}
		}
		key := evaluationDemandActualKey(a)
		if _, ok := state.positions[key]; ok {
			panic("evaluation demand repeats actual")
		}
		state.positions[key] = i
		state.receipt.Outcomes = append(state.receipt.Outcomes, evaluationDemandOutcome{a, "binding-unavailable", evaluationDemandReason("evaluation-demand-typed-binding-unavailable")})
	}
	return state
}

// Bind nominations to compiler-proven identities. Projected authority digests
// remain in the receipt for the publication verifier to authenticate.
func nativeActualInstanceContext(site *callBindingSite, context *evaluationContext, call *ast.CallExpr, namedCaller bool) *evaluationNativeInstanceContext {
	if context == nil || !namedCaller || context.signature == nil {
		return nil
	}
	sig := context.signature
	if sig.TypeParams().Len() != 0 || sig.RecvTypeParams().Len() != 0 {
		return nil
	}
	object, dynamic := selectedObject(call.Fun, context.info)
	target, ok := object.(*types.Func)
	if !ok || dynamic || functionID(target) != site.Target {
		return nil
	}
	targetSig, ok := target.Origin().Type().(*types.Signature)
	if !ok {
		return nil
	}
	instanceID := context.callInstances[call]
	if instanceID != "" {
		return &evaluationNativeInstanceContext{true, false, &instanceID}
	}
	if targetSig.TypeParams().Len() != 0 || targetSig.RecvTypeParams().Len() != 0 {
		return nil
	}
	return &evaluationNativeInstanceContext{true, true, nil}
}
func (d *evaluationDemandState) bindInstanceActuals(site *callBindingSite) {
	if d == nil || d.request.Version != 3 || site.NativeInstanceContext == nil {
		return
	}
	proof := site.NativeInstanceContext

	if d.resolved == nil {
		d.resolved = map[string]string{}
	}
	for _, actual := range d.request.Actuals {
		if actual.Owner != site.Owner || actual.Path != site.Path || actual.Target == nil || *actual.Target != site.Target || actual.StartOffset != site.StartOffset || actual.EndOffset != site.EndOffset || actual.InstanceContext == nil || actual.InstanceContext.Caller != nil {
			continue
		}
		selector := actual.InstanceContext.Callee
		if selector == nil {
			if !proof.CalleeNonGeneric {
				continue
			}
		} else if proof.CalleeInstanceID == nil || selector.InstanceID != *proof.CalleeInstanceID {
			continue
		}
		physical := evaluationDemandKey(actual.Owner, actual.Path, actual.Target, actual.StartOffset, actual.EndOffset, actual.ActualIndex)
		qualified := evaluationDemandActualKey(actual)
		if previous, exists := d.resolved[physical]; exists && previous != qualified {
			d.resolved[physical] = ""
		} else if !exists {
			d.resolved[physical] = qualified
		}
	}
}
func (d *evaluationDemandState) resolvedKey(physical string) string {
	if d != nil && d.request.Version == 3 {
		return d.resolved[physical]
	}
	return physical
}
func (d *evaluationDemandState) want(site *callBindingSite, index int, fileDigest string) bool {
	if d == nil {
		return true
	}
	target := site.Target
	key := d.resolvedKey(evaluationDemandKey(site.Owner, site.Path, &target, site.StartOffset, site.EndOffset, index))
	position, ok := d.positions[key]
	if !ok {
		d.receipt.UnrequestedCount++
		return false
	}
	if d.request.Actuals[position].FileDigest != fileDigest {
		panic("evaluation demand file identity differs")
	}
	return true
}
func (d *evaluationDemandState) budget(site *callBindingSite, index int) {
	if d == nil {
		return
	}
	target := site.Target
	key := d.resolvedKey(evaluationDemandKey(site.Owner, site.Path, &target, site.StartOffset, site.EndOffset, index))
	if position, ok := d.positions[key]; ok {
		d.receipt.Outcomes[position].Status = "budget-unattempted"
		d.receipt.Outcomes[position].Reason = evaluationDemandReason("evaluation-demand-analysis-budget")
	}
}
func (d *evaluationDemandState) mark(site *callBindingSite, index int) {
	if d == nil {
		return
	}
	target := site.Target
	d.computed[d.resolvedKey(evaluationDemandKey(site.Owner, site.Path, &target, site.StartOffset, site.EndOffset, index))] = true
}
func (d *evaluationDemandState) unavailable(site *callBindingSite, index int, reason string) {
	if d == nil {
		return
	}
	target := site.Target
	key := d.resolvedKey(evaluationDemandKey(site.Owner, site.Path, &target, site.StartOffset, site.EndOffset, index))
	delete(d.computed, key)
	if position, ok := d.positions[key]; ok {
		d.receipt.Outcomes[position].Status = "binding-unavailable"
		d.receipt.Outcomes[position].Reason = evaluationDemandReason(reason)
	}
}
func (d *evaluationDemandState) verify(compiler, target string, sources map[string]string) {
	if d == nil {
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
	var raw bytes.Buffer
	encoder := json.NewEncoder(&raw)
	encoder.SetEscapeHTML(false)
	must(encoder.Encode(pairs))
	if compiler != d.request.Compiler || target != d.request.Target || evaluationDigest([]byte(strings.TrimSuffix(raw.String(), "\n"))) != d.request.SourceInventoryDigest {
		panic("evaluation demand source context differs")
	}
	for _, a := range d.request.Actuals {
		if sources[a.Path] != a.FileDigest {
			panic("evaluation demand requested source differs")
		}
	}
}
func (d *evaluationDemandState) finish(cap *evaluationCapability) {
	if d == nil {
		return
	}
	delivered := map[string]evaluationExpression{}
	if cap != nil {
		for _, e := range cap.Expressions {
			delivered[d.resolvedKey(evaluationDemandKey(e.Call.Owner, e.Call.Path, e.Call.Target, e.Call.StartOffset, e.Call.EndOffset, e.ActualIndex))] = e
		}
	}
	for i, a := range d.request.Actuals {
		key := evaluationDemandActualKey(a)
		if e, ok := delivered[key]; ok {
			if e.SourceDigest != a.FileDigest {
				panic("evaluation demand delivered source differs")
			}
			d.receipt.Outcomes[i].Status = "admitted"
			d.receipt.Outcomes[i].Reason = nil
		} else if d.computed[key] {
			d.receipt.Outcomes[i].Status = "native-delivery-omitted"
			d.receipt.Outcomes[i].Reason = evaluationDemandReason("evaluation-demand-native-byte-or-shard-fit")
		}
	}
}

func main() {
	if len(os.Args) != 4 && len(os.Args) != 5 {
		panic("expected source root, main package, output file")
	}
	var evaluation *evaluationCapability
	if len(os.Args) == 5 {
		raw, err := os.ReadFile(os.Args[4])
		must(err)
		evaluation = &evaluationCapability{Kind: "GoEvaluationProvenance", Version: 5, Scope: "typed-call-actual-evaluation-v1", PolicyDigest: evaluationDigest(raw), Limits: evaluationLimits(false), Expressions: []evaluationExpression{}}
	}
	evaluationDemand := readEvaluationDemand(evaluation)
	helperPolicy := ""
	if evaluation != nil {
		helperPolicy = evaluation.PolicyDigest
	}
	carrier := newCarrierAdapterCapability(carrierAdapterPolicy(helperPolicy), false)
	root, err := filepath.Abs(os.Args[1])
	must(err)
	cmd := exec.Command("go", "list", "-deps", "-export", "-json", os.Args[2])
	cmd.Stderr = os.Stderr
	pipe, err := cmd.StdoutPipe()
	must(err)
	must(cmd.Start())
	packages := []sourcePackage{}
	exports := map[string]string{}
	decoder := json.NewDecoder(pipe)
	for {
		var p sourcePackage
		err := decoder.Decode(&p)
		if err == io.EOF {
			break
		}
		must(err)
		packages = append(packages, p)
		if p.Export != "" {
			exports[p.ImportPath] = p.Export
		}
	}
	must(cmd.Wait())
	// A foreign selected package may use go:linkname to alias an otherwise
	// private variable. Inspect the selected sources, not only its own package.
	linkedPackages := map[string]bool{}
	linknameScanComplete := true
	for _, p := range packages {
		for _, name := range append(append([]string{}, p.GoFiles...), p.CgoFiles...) {
			body, err := os.ReadFile(filepath.Join(p.Dir, name))
			if err != nil {
				linknameScanComplete = false
				continue
			}
			for _, line := range strings.Split(string(body), "\n") {
				fields := strings.Fields(strings.TrimSpace(line))
				if len(fields) >= 3 && fields[0] == "//go:linkname" {
					if index := strings.LastIndex(fields[2], "."); index > 0 {
						linkedPackages[fields[2][:index]] = true
					}
				}
			}
		}
	}
	fset := token.NewFileSet()
	reader := importer.ForCompiler(fset, "gc", func(path string) (io.ReadCloser, error) {
		file, ok := exports[path]
		if !ok {
			return nil, fmt.Errorf("compiler export is unavailable for %s", path)
		}
		return os.Open(file)
	})
	result := facts{receiverSelectedFiles: map[string]string{}, receiverFieldFiles: map[string]*receiverFieldSourceFile{}, instantiations: newCallInstantiationBuilder(), SourceCoordinates: physicalSourceCoordinates(), CallBindings: &callBindingFacts{Kind: "GoCallBindings", Version: 1, Scope: "typed-formal-actual-may-alias-v1", Sites: []callBindingSite{}, bytes: 256}, DirectState: newDirectState(), Kind: "GoCompilerSourceFacts", Version: 4, ExecutionModes: "go-defer-outer-call-v1", Compiler: runtime.Version(), Target: os.Args[2], SourceDigests: map[string]string{}, Symbols: []sourceSymbol{}, Calls: []sourceCall{}, Gaps: []struct{ Package, Reason string }{}}
	instantiationsBySite := map[instantiationSiteKey]string{}
	indexedInstantiations := 0
	for _, selected := range packages {
		relative, err := filepath.Rel(root, selected.Dir)
		if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) || len(selected.CgoFiles) > 0 {
			continue
		}
		for _, name := range selected.GoFiles {
			if name != "zz_worlds_coverage.go" && name != "zz_worlds_trace.go" {
				result.receiverSelectedFiles[filepath.Clean(filepath.Join(selected.Dir, name))] = selected.ImportPath
			}
		}
	}
	for _, p := range packages {
		rel, err := filepath.Rel(root, p.Dir)
		must(err)
		if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			continue
		}
		if len(p.CgoFiles) > 0 {
			result.Gaps = append(result.Gaps, struct{ Package, Reason string }{p.ImportPath, "cgo-generated bindings require compiler source mapping"})
			continue
		}
		files := []*ast.File{}
		paths := map[*ast.File]string{}
		carrierSources := map[*ast.File][]byte{}
		for _, name := range p.GoFiles {
			file := filepath.Join(p.Dir, name)
			body, err := os.ReadFile(file)
			must(err)
			parsed, err := parser.ParseFile(fset, file, body, parser.ParseComments|parser.SkipObjectResolution)
			must(err)
			files = append(files, parsed)
			if name == "zz_worlds_coverage.go" || name == "zz_worlds_trace.go" {
				continue
			}
			path, err := filepath.Rel(root, file)
			must(err)
			path = filepath.ToSlash(path)
			paths[parsed] = path
			if carrier != nil {
				carrierSources[parsed] = body
			}
			digest := sha256.Sum256(body)
			result.SourceDigests[path] = "sha256:" + hex.EncodeToString(digest[:])
		}
		info := &types.Info{InitOrder: []*types.Initializer{}, Types: map[ast.Expr]types.TypeAndValue{}, Defs: map[*ast.Ident]types.Object{}, Uses: map[*ast.Ident]types.Object{}, Selections: map[*ast.SelectorExpr]*types.Selection{}, Instances: map[*ast.Ident]types.Instance{}}
		config := types.Config{Importer: reader}
		if p.Module != nil && p.Module.GoVersion != "" {
			config.GoVersion = "go" + p.Module.GoVersion
		}
		if _, err := config.Check(p.ImportPath, fset, files, info); err != nil {
			result.Gaps = append(result.Gaps, struct{ Package, Reason string }{p.ImportPath, "native type reconstruction failed"})
			continue
		}
		evaluationOwners := map[string]*evaluationContext{}
		evaluationNamedOwners := map[string]bool{}
		evaluationParsedFiles := map[*token.File]bool{}
		for _, file := range files {
			evaluationParsedFiles[fset.File(file.Pos())] = true
		}
		packageSymbols := []sourceSymbol{}
		symbolsByFile := map[*ast.File][]sourceSymbol{}
		for _, file := range files {
			path, admitted := paths[file]
			if !admitted {
				continue
			}
			local := []sourceSymbol{}
			ast.Inspect(file, func(node ast.Node) bool {
				var body *ast.BlockStmt
				var name, id string
				var evaluationSignature *types.Signature
				switch fn := node.(type) {
				case *ast.FuncDecl:
					if fn.Body == nil {
						return true
					}
					object, ok := info.Defs[fn.Name].(*types.Func)
					if !ok {
						panic("typed callable lacks its declaration")
					}
					body = fn.Body
					name = fn.Name.Name
					id = functionID(object)
					evaluationSignature, _ = object.Type().(*types.Signature)
					evaluationNamedOwners[id] = true
					if name == "init" {
						id = fmt.Sprintf("%s@%s:%d", id, path, fset.PositionFor(fn.Pos(), false).Offset)
					}
				case *ast.FuncLit:
					body = fn.Body
					evaluationSignature, _ = info.TypeOf(fn).(*types.Signature)
					position := fset.PositionFor(fn.Pos(), false)
					name = fmt.Sprintf("func@%d:%d", position.Line, position.Column)
					id = p.ImportPath + "#" + path + ":" + name
				default:
					return true
				}
				if evaluationSignature != nil {
					result.instantiations.bindSignature(id, evaluationSignature)
				}
				if evaluation != nil {
					context := &evaluationContext{fset: fset, info: info, owner: id, packagePath: p.ImportPath, path: path, fileDigest: result.SourceDigests[path], body: body, signature: evaluationSignature, work: &evaluation.Work, parsedFiles: evaluationParsedFiles}
					context.declarations = func(pos token.Pos, width int) *evaluationDeclaration {
						first := fset.PositionFor(pos, false)
						relative, err := filepath.Rel(root, first.Filename)
						if err != nil {
							return nil
						}
						relative = filepath.ToSlash(relative)
						digest, ok := result.SourceDigests[relative]
						if !ok {
							return nil
						}
						last := fset.PositionFor(pos+token.Pos(width), false)
						if last.Filename != first.Filename {
							return nil
						}
						return &evaluationDeclaration{relative, digest, evaluationRange{first.Offset, last.Offset, first.Line, last.Line, first.Column, last.Column}}
					}
					evaluationOwners[id] = context
					if carrier != nil {
						entry := sha256.Sum256([]byte(fmt.Sprintf("%s:%d", path, fset.PositionFor(body.Lbrace, false).Offset)))
						entryID := hex.EncodeToString(entry[:])
						carrier.collect(context, node, carrierSources[file], nil, &entryID)
					}
				}
				entryHash := sha256.Sum256([]byte(fmt.Sprintf("%s:%d", path, fset.PositionFor(body.Lbrace, false).Offset)))
				local = append(local, sourceSymbol{EntryID: hex.EncodeToString(entryHash[:]), ID: id, Path: path, Name: name, StartLine: fset.PositionFor(body.Lbrace, false).Line, EndLine: fset.PositionFor(body.Rbrace, false).Line, Start: body.Pos(), End: body.End()})
				return true
			})
			result.Symbols = append(result.Symbols, local...)
			packageSymbols = append(packageSymbols, local...)
			symbolsByFile[file] = local
		}
		collectDirectState(root, p, files, paths, info, fset, symbolsByFile, &result)
		functionTargets := immutableFunctionTargets(files, info, packageSymbols, linknameScanComplete && !linkedPackages[p.ImportPath] && len(p.SFiles) == 0 && len(p.SysoFiles) == 0)
		for _, file := range files {
			path, admitted := paths[file]
			if !admitted {
				continue
			}
			local := symbolsByFile[file]
			bindCall := callBindingProducer(root, p.ImportPath, file, path, info, fset, local, &result, functionTargets)
			fileBindings := map[*ast.CallExpr]*callBindingSite{}
			// Argument expressions of go/defer execute synchronously; only the
			// statement's outer call is scheduled or deferred.
			executionKinds := map[*ast.CallExpr]string{}
			ast.Inspect(file, func(node ast.Node) bool {
				switch statement := node.(type) {
				case *ast.GoStmt:
					executionKinds[statement.Call] = "goroutine"
				case *ast.DeferStmt:
					executionKinds[statement.Call] = "deferred"
				}
				return true
			})
			ast.Inspect(file, func(node ast.Node) bool {
				call, ok := node.(*ast.CallExpr)
				if !ok {
					return true
				}
				if value, ok := info.Types[call.Fun]; ok && value.IsType() {
					return true
				}
				owner := p.ImportPath + "#" + path + ":package-init"
				var width token.Pos
				for _, symbol := range local {
					if call.Pos() >= symbol.Start && call.End() <= symbol.End && (width == 0 || symbol.End-symbol.Start < width) {
						owner = symbol.ID
						width = symbol.End - symbol.Start
					}
				}
				position := fset.PositionFor(call.Pos(), false)
				fact := sourceCall{Owner: owner, Path: path, Line: position.Line, Column: position.Column, Kind: "dynamic-function", Execution: executionKinds[call]}
				object, dynamic := selectedObject(call.Fun, info)
				switch target := object.(type) {
				case *types.Builtin:
					fact.Kind = "builtin"
					fact.Target = target.Name()
				case *types.Func:
					fact.Target = functionID(target)
					fact.Kind = "direct"
					if dynamic {
						fact.Kind = "interface-dispatch"
					}
				case *types.Var:
					if binding, ok := functionTargets[target]; ok && (binding.packageLevel || call.Pos() >= binding.assignmentEnd || (binding.recursiveBody != nil && call.Pos() >= binding.recursiveBody.Pos() && call.End() <= binding.recursiveBody.End())) {
						fact.Kind, fact.Target = "direct", binding.id
					}
				}
				// An immediately invoked literal has a concrete source body even
				// though go/types has no named function object for it.
				var expression ast.Expr = call.Fun
				for {
					parenthesized, ok := expression.(*ast.ParenExpr)
					if !ok {
						break
					}
					expression = parenthesized.X
				}
				if literal, ok := expression.(*ast.FuncLit); ok {
					for _, symbol := range local {
						if symbol.Start == literal.Body.Pos() && symbol.End == literal.Body.End() {
							fact.Kind, fact.Target = "direct", symbol.ID
							break
						}
					}
				}
				result.Calls = append(result.Calls, fact)
				if fact.Kind == "direct" {
					binding := bindCall(call, fact)
					fileBindings[call] = &binding
				}
				return true
			})
			// Index only newly admitted memberships. Scanning every prior generic
			// instance for each call was quadratic on large repositories.
			for ; indexedInstantiations < len(result.instantiations.memberships); indexedInstantiations++ {
				membership := result.instantiations.memberships[indexedInstantiations]
				key := instantiationSiteKey{membership["owner"].(string), membership["path"].(string), membership["startOffset"].(int), membership["endOffset"].(int)}
				if _, exists := instantiationsBySite[key]; !exists {
					instantiationsBySite[key] = membership["instance"].(string)
				}
			}
			enrichBindingResults(root, p.ImportPath, path, file, info, fset, local, fileBindings)
			for call, site := range fileBindings {
				if context := evaluationOwners[site.Owner]; context != nil {
					if context.callInstances == nil {
						context.callInstances = map[*ast.CallExpr]string{}
					}
					if instance, found := instantiationsBySite[instantiationSiteKey{site.Owner, site.Path, site.StartOffset, site.EndOffset}]; found {
						context.callInstances[call] = instance
					}
				}
			}
			orderedCalls := []*ast.CallExpr{}
			for call := range fileBindings {
				orderedCalls = append(orderedCalls, call)
			}
			sort.Slice(orderedCalls, func(i, j int) bool { return orderedCalls[i].Pos() < orderedCalls[j].Pos() })
			for _, call := range orderedCalls {
				if evaluation != nil {
					site := fileBindings[call]
					site.NativeInstanceContext = nativeActualInstanceContext(site, evaluationOwners[site.Owner], call, evaluationNamedOwners[site.Owner])
					evaluationDemand.bindInstanceActuals(site)
					expressions := append([]ast.Expr{}, call.Args...)
					if selector, ok := unparen(call.Fun).(*ast.SelectorExpr); ok {
						if selection := info.Selections[selector]; selection != nil && selection.Kind() == types.MethodVal {
							expressions = append([]ast.Expr{selector.X}, expressions...)
						}
					}
					if len(expressions) == len(site.Actuals) {
						for index, expression := range expressions {
							if !evaluationDemand.want(site, index, result.SourceDigests[path]) {
								evaluation.OmittedExpressionCount++
								evaluation.Truncated = true
								continue
							}
							context := evaluationOwners[site.Owner]
							if context == nil || evaluation.Work.Exhausted || len(evaluation.Expressions) >= 8192 {
								if context != nil {
									evaluationDemand.budget(site, index)
								}
								evaluation.OmittedExpressionCount++
								evaluation.Truncated = true
								continue
							}
							passing := "value"
							for _, input := range bindingActualValues(site) {
								if input.ActualIndex == index {
									passing = input.Passing
								}
							}
							if site.ReceiverAdjustment != nil && site.ReceiverAdjustment.ActualIndex == index {
								passing = "value"
							}
							evaluationDemand.mark(site, index)
							context.typeKey = func(typ types.Type) (string, error) {
								key, _, err := result.instantiations.encode(typ, fset, 0, map[types.Type]bool{})
								return key, err
							}
							root, nodes, coverage, unknowns := collectGoEvaluationPassing(context, expression, passing)
							context.typeKey = nil
							typeKey, _ := nodes[root]["typeKey"].(string)
							if nodes[root]["type"] != site.Actuals[index].Type || typeKey == "" && site.Actuals[index].Type != "unknown" {
								evaluation.OmittedExpressionCount++
								evaluation.Truncated = true
								evaluationDemand.unavailable(site, index, "evaluation-demand-structural-type-unavailable")
								continue
							}
							target := site.Target
							evaluationAppendBounded(evaluation, evaluationExpression{NativeInstanceContext: site.NativeInstanceContext, Call: evaluationCall{site.Owner, site.Path, &target, site.StartOffset, site.EndOffset, context.callInstances[call]}, ActualIndex: index, SourceDigest: result.SourceDigests[path], Type: nodes[root]["type"].(string), TypeKey: typeKey, Root: root, SyntaxCoverage: coverage, Nodes: nodes, Unknowns: unknowns})
						}
					}
				}
				appendCallBinding(*fileBindings[call], p.ImportPath, &result)
			}
		}
	}
	sort.Slice(result.Symbols, func(i, j int) bool { return result.Symbols[i].ID < result.Symbols[j].ID })
	sort.Slice(result.Calls, func(i, j int) bool {
		a, b := result.Calls[i], result.Calls[j]
		if a.Path != b.Path {
			return a.Path < b.Path
		}
		if a.Line != b.Line {
			return a.Line < b.Line
		}
		return a.Column < b.Column
	})
	for _, candidate := range result.CallBindings.candidates {
		result.CallBindings.Sites = append(result.CallBindings.Sites, candidate.site)
	}
	sort.Slice(result.CallBindings.Sites, func(i, j int) bool {
		a, b := result.CallBindings.Sites[i], result.CallBindings.Sites[j]
		if a.Path != b.Path {
			return a.Path < b.Path
		}
		if a.StartOffset != b.StartOffset {
			return a.StartOffset < b.StartOffset
		}
		if a.EndOffset != b.EndOffset {
			return a.EndOffset < b.EndOffset
		}
		if a.Owner != b.Owner {
			return a.Owner < b.Owner
		}
		return a.Target < b.Target
	})
	evaluationDemand.verify(result.Compiler, result.Target, result.SourceDigests)
	if evaluationDemand != nil {
		result.EvaluationDemand = &evaluationDemand.receipt
	}
	carrier.verifyDemandContext(result.Compiler, result.Target, result.SourceDigests)
	result.CarrierDemand = carrier.demandReceipt()
	index, artifacts := buildBindingShards(&result)
	result.CallBindingShards = index
	result.CallInstantiationIndex = result.instantiations.index(result.Compiler, result.Target)
	data, err := json.Marshal(result)
	must(err)
	// The runtime projection has a 16 MiB authenticated paging contract. Keep
	// the complete source inventory within that contract; selected bindings are
	// narrowed separately before any evidence is emitted to Resolve.
	if len(data) >= 16*1024*1024 {
		panic("primary compiler facts exceed 16 MiB source artifact ceiling")
	}
	result.ArgumentCopies = buildArgumentCopies(artifacts, len(data))
	if result.ArgumentCopies != nil {
		data, err = json.Marshal(result)
		must(err)
		if len(data) >= 16*1024*1024 {
			panic("optional argument copies exceeded source artifact ceiling")
		}
	}
	if evaluation != nil {
		admitted := map[string]bool{}
		key := func(owner, path, target string, start, end int) string {
			raw, _ := json.Marshal([]interface{}{owner, path, target, start, end})
			return string(raw)
		}
		for _, artifact := range artifacts {
			for _, site := range artifact.sites {
				admitted[key(site.Owner, site.Path, site.Target, site.StartOffset, site.EndOffset)] = true
			}
		}
		selected := []evaluationExpression{}
		for _, expression := range evaluation.Expressions {
			if expression.Call.Target != nil && admitted[key(expression.Call.Owner, expression.Call.Path, *expression.Call.Target, expression.Call.StartOffset, expression.Call.EndOffset)] {
				selected = append(selected, expression)
			} else {
				evaluation.OmittedExpressionCount++
				evaluation.Truncated = true
			}
		}
		sort.Slice(selected, func(i, j int) bool {
			a, b := selected[i], selected[j]
			if a.Call.Path != b.Call.Path {
				return a.Call.Path < b.Call.Path
			}
			if a.Call.StartOffset != b.Call.StartOffset {
				return a.Call.StartOffset < b.Call.StartOffset
			}
			if a.Call.EndOffset != b.Call.EndOffset {
				return a.Call.EndOffset < b.Call.EndOffset
			}
			if a.Call.Owner != b.Call.Owner {
				return a.Call.Owner < b.Call.Owner
			}
			if *a.Call.Target != *b.Call.Target {
				return *a.Call.Target < *b.Call.Target
			}
			return a.ActualIndex < b.ActualIndex
		})
		evaluation.Expressions = selected
		reserve := 0
		if evaluationDemand != nil {
			reserve = 4096
		}
		result.EvaluationProvenance = evaluationFitCaller(evaluation, len(data)+reserve)
		evaluationDemand.finish(result.EvaluationProvenance)
		data, err = json.Marshal(result)
		must(err)
	}
	if carrier != nil {
		reserve := 0
		if carrier.demand != nil {
			reserve = 32768
		}
		// The compiler artifact is bounded at 16 MiB below. Its compact
		// projection may still omit carrier units, but the image must retain
		// current native authority for later source-bound acquisition.
		result.CarrierFlow = carrierAdapterFit(carrier, len(data)+reserve, 16*1024*1024)
		data, err = json.Marshal(result)
		must(err)
	}
	if len(data) > 16*1024*1024 {
		panic("requested compiler facts exceed source artifact bound")
	}
	writeBindingArtifacts(os.Args[3], data, artifacts)
}

// These are compiler-owned lexical accesses, not a heap/alias or lifecycle proof.
type directStateVariable struct {
	ID      string `json:"id"`
	Package string `json:"package"`
	Name    string `json:"name"`
	Path    string `json:"path,omitempty"`
	Line    int    `json:"line,omitempty"`
	Column  int    `json:"column,omitempty"`
}
type directStateAccess struct {
	Owner    string `json:"owner"`
	Variable string `json:"variable"`
	Path     string `json:"path"`
	Line     int    `json:"line"`
	Column   int    `json:"column"`
	Mode     string `json:"mode"`
}

// A source-bound possible reachable-storage alias, not an exclusive points-to
// identity. Later assignments do not erase possible historical relationships.
type directStateAlias struct {
	Owner  string `json:"owner"`
	From   string `json:"from"`
	To     string `json:"to"`
	Path   string `json:"path"`
	Line   int    `json:"line"`
	Column int    `json:"column"`
}
type directStateGap struct {
	Owner  string `json:"owner"`
	Path   string `json:"path"`
	Line   int    `json:"line"`
	Column int    `json:"column"`
	Reason string `json:"reason"`
}
type directStateInitializer struct {
	Owner     string   `json:"owner"`
	Variables []string `json:"variables"`
}
type directStatePackage struct {
	Package              string                   `json:"package"`
	Imports              []string                 `json:"imports"`
	ZeroInitializers     []string                 `json:"zeroInitializers"`
	VariableInitializers []directStateInitializer `json:"variableInitializers"`
	FunctionInitializers []string                 `json:"functionInitializers"`
}
type directStateFacts struct {
	Kind               string                `json:"kind"`
	Version            int                   `json:"version"`
	Scope              string                `json:"scope"`
	CausalCompleteness bool                  `json:"causalCompleteness"`
	Variables          []directStateVariable `json:"variables"`
	Accesses           []directStateAccess   `json:"accesses"`
	Aliases            []directStateAlias    `json:"aliases"`
	Packages           []directStatePackage  `json:"packages"`
	Gaps               []directStateGap      `json:"gaps"`
}

func newDirectState() *directStateFacts {
	return &directStateFacts{Kind: "GoDirectStateFacts", Version: 1, Scope: "typed-direct-package-state-v1", Variables: []directStateVariable{}, Accesses: []directStateAccess{}, Aliases: []directStateAlias{}, Packages: []directStatePackage{}, Gaps: []directStateGap{}}
}
func packageVariable(object types.Object) (*types.Var, bool) {
	v, ok := object.(*types.Var)
	return v, ok && v.Pkg() != nil && v.Parent() == v.Pkg().Scope() && v.Name() != "_"
}
func stateVariableID(v *types.Var) string { return v.Pkg().Path() + "#var:" + v.Name() }
func collectDirectState(root string, p sourcePackage, files []*ast.File, paths map[*ast.File]string, info *types.Info, fset *token.FileSet, byFile map[*ast.File][]sourceSymbol, result *facts) {
	state := result.DirectState
	pkg := directStatePackage{Package: p.ImportPath, Imports: append([]string{}, p.Imports...), ZeroInitializers: []string{}, VariableInitializers: []directStateInitializer{}, FunctionInitializers: []string{}}
	register := func(v *types.Var, path string, position token.Position) {
		id := stateVariableID(v)
		value := directStateVariable{ID: id, Package: v.Pkg().Path(), Name: v.Name(), Path: path}
		if path != "" {
			value.Line = position.Line
			value.Column = position.Column
		}
		for i, old := range state.Variables {
			if old.ID == id {
				if path != "" {
					state.Variables[i] = value
				}
				return
			}
		}
		state.Variables = append(state.Variables, value)
	}
	alias := func(from *types.Var, rhs ast.Expr, owner, path string) {
		// Only reference-bearing copies or an explicit address can carry a
		// reachable alias. Scalar and value-only aggregate copies cannot.
		value := unwrapStateExpr(rhs)
		if address, ok := value.(*ast.UnaryExpr); ok && address.Op == token.AND {
			value = address.X
		} else if !stateReferenceBearing(info.TypeOf(value), map[types.Type]bool{}) {
			return
		}
		root := packageStateRoot(value, info)
		if root == nil {
			return
		}
		to, _ := packageVariable(info.Uses[root])
		if from == to {
			return
		}
		register(from, "", token.Position{})
		register(to, "", token.Position{})
		position := fset.PositionFor(rhs.Pos(), false)
		state.Aliases = append(state.Aliases, directStateAlias{Owner: owner, From: stateVariableID(from), To: stateVariableID(to), Path: path, Line: position.Line, Column: position.Column})
	}
	addSymbol := func(file *ast.File, symbol sourceSymbol) {
		byFile[file] = append(byFile[file], symbol)
		result.Symbols = append(result.Symbols, symbol)
	}
	// The file zero-initialization owner is synthetic and never an observed entry.
	for _, file := range files {
		path, ok := paths[file]
		if !ok {
			continue
		}
		id := p.ImportPath + "#" + path + ":package-init"
		addSymbol(file, sourceSymbol{ID: id, SourceKind: "package-initializer", Path: path, Name: "package-init", StartLine: 1, EndLine: fset.PositionFor(file.End(), false).Line, Start: file.Pos(), End: file.End()})
		pkg.ZeroInitializers = append(pkg.ZeroInitializers, id)
		for _, decl := range file.Decls {
			if fn, ok := decl.(*ast.FuncDecl); ok && fn.Name.Name == "init" && fn.Recv == nil {
				for _, symbol := range byFile[file] {
					if symbol.Start == fn.Body.Pos() && symbol.End == fn.Body.End() {
						pkg.FunctionInitializers = append(pkg.FunctionInitializers, symbol.ID)
						for i := range byFile[file] {
							if byFile[file][i].ID == symbol.ID {
								byFile[file][i].SourceKind = "package-initializer"
							}
						}
						for i := range result.Symbols {
							if result.Symbols[i].ID == symbol.ID {
								result.Symbols[i].SourceKind = "package-initializer"
							}
						}
					}
				}
			}
		}
	}
	// go/types returns variable initialization dependency order, not text order.
	for index, initializer := range info.InitOrder {
		var file *ast.File
		for _, candidate := range files {
			if initializer.Rhs.Pos() >= candidate.Pos() && initializer.Rhs.End() <= candidate.End() {
				file = candidate
				break
			}
		}
		path, ok := paths[file]
		if !ok {
			continue
		}
		position := fset.PositionFor(initializer.Rhs.Pos(), false)
		id := fmt.Sprintf("%s#%s:variable-init@%d", p.ImportPath, path, position.Offset)
		addSymbol(file, sourceSymbol{ID: id, SourceKind: "package-initializer", Path: path, Name: fmt.Sprintf("variable-init-%d", index), StartLine: position.Line, EndLine: fset.PositionFor(initializer.Rhs.End(), false).Line, Start: initializer.Rhs.Pos(), End: initializer.Rhs.End()})
		item := directStateInitializer{Owner: id, Variables: []string{}}
		for _, v := range initializer.Lhs {
			if v.Name() != "_" {
				item.Variables = append(item.Variables, stateVariableID(v))
				state.Accesses = append(state.Accesses, directStateAccess{Owner: id, Variable: stateVariableID(v), Path: path, Line: position.Line, Column: position.Column, Mode: "write"})
			}
		}
		if len(initializer.Lhs) == 1 && initializer.Lhs[0].Name() != "_" {
			alias(initializer.Lhs[0], initializer.Rhs, id, path)
		}
		pkg.VariableInitializers = append(pkg.VariableInitializers, item)
	}
	ownerAt := func(file *ast.File, node ast.Node) string {
		owner := p.ImportPath + "#" + paths[file] + ":package-init"
		var width token.Pos
		for _, symbol := range byFile[file] {
			if node.Pos() >= symbol.Start && node.End() <= symbol.End && (width == 0 || symbol.End-symbol.Start < width) {
				owner = symbol.ID
				width = symbol.End - symbol.Start
			}
		}
		return owner
	}
	for _, file := range files {
		path, ok := paths[file]
		if !ok {
			continue
		}
		localRoot := localReferenceStateRoots(file, info)
		modes := map[*ast.Ident]string{}
		modeTarget := func(expression ast.Expr, mode string) {
			for {
				if paren, ok := expression.(*ast.ParenExpr); ok {
					expression = paren.X
				} else {
					break
				}
			}
			if id, ok := expression.(*ast.Ident); ok {
				modes[id] = mode
			} else if selector, ok := expression.(*ast.SelectorExpr); ok {
				if v, global := packageVariable(info.Uses[selector.Sel]); global {
					register(v, "", token.Position{})
					modes[selector.Sel] = mode
					return
				}
			}
			// The root is a known state dependency even when its reachable
			// storage aliases another variable. Keep that uncertainty separately;
			// do not drop the writer or mistake index/key inputs for write roots.
			if indirectStateTarget(expression, info) {
				if root := packageStateRoot(expression, info); root != nil {
					v, _ := packageVariable(info.Uses[root])
					register(v, "", token.Position{})
					if mode == "address" {
						modes[root] = "address"
					} else {
						modes[root] = "reachable-write"
					}
				} else if variable := localRoot(expression); variable != nil {
					// This is possible reachable storage, never replacement of the
					// package variable or an exclusive heap identity. Keep the
					// existing indirect-operation gap alongside the extra writer.
					register(variable, "", token.Position{})
					position := fset.PositionFor(expression.Pos(), false)
					accessMode := "reachable-write"
					if mode == "address" {
						accessMode = "address"
					}
					state.Accesses = append(state.Accesses, directStateAccess{Owner: ownerAt(file, expression), Variable: stateVariableID(variable), Path: path, Line: position.Line, Column: position.Column, Mode: accessMode})
				}
			}
		}
		ast.Inspect(file, func(node ast.Node) bool {
			if expression, ok := node.(ast.Expr); ok {
				if value, known := info.Types[expression]; known && value.Value != nil {
					return false
				}
			}
			switch n := node.(type) {
			case *ast.CallExpr:
				// These language builtins can mutate storage reachable from their
				// first argument without an assignment to the package variable.
				// Resolve the compiler object so a shadowed name is never treated
				// as a builtin. Append may allocate, but may also reuse backing
				// storage; retain that possible writer without claiming an alias.
				name, named := unwrapStateExpr(n.Fun).(*ast.Ident)
				if !named || len(n.Args) == 0 {
					break
				}
				builtin, known := info.Uses[name].(*types.Builtin)
				if !known {
					break
				}
				switch builtin.Name() {
				case "delete", "clear", "copy", "append":
					if root := packageStateRoot(n.Args[0], info); root != nil {
						v, _ := packageVariable(info.Uses[root])
						register(v, "", token.Position{})
						modes[root] = "reachable-write"
					} else if variable := localRoot(n.Args[0]); variable != nil {
						register(variable, "", token.Position{})
						position := fset.PositionFor(n.Args[0].Pos(), false)
						state.Accesses = append(state.Accesses, directStateAccess{Owner: ownerAt(file, n), Variable: stateVariableID(variable), Path: path, Line: position.Line, Column: position.Column, Mode: "reachable-write"})
					}
					position := fset.PositionFor(n.Pos(), false)
					state.Gaps = append(state.Gaps, directStateGap{Owner: ownerAt(file, n), Path: path, Line: position.Line, Column: position.Column, Reason: "builtin-mutation-requires-alias-model"})
				}
			case *ast.AssignStmt:
				if (n.Tok == token.ASSIGN || n.Tok == token.DEFINE) && len(n.Lhs) == len(n.Rhs) {
					for index, lhs := range n.Lhs {
						if root := packageStateRoot(lhs, info); root != nil {
							from, _ := packageVariable(info.Uses[root])
							alias(from, n.Rhs[index], ownerAt(file, n), path)
						}
					}
				}
				mode := "write"
				if n.Tok != token.ASSIGN && n.Tok != token.DEFINE {
					mode = "read-write"
				}
				for _, lhs := range n.Lhs {
					modeTarget(lhs, mode)
					if indirectStateTarget(lhs, info) {
						position := fset.PositionFor(lhs.Pos(), false)
						state.Gaps = append(state.Gaps, directStateGap{Owner: ownerAt(file, lhs), Path: path, Line: position.Line, Column: position.Column, Reason: "indirect-assignment-requires-alias-model"})
					}
				}
			case *ast.IncDecStmt:
				modeTarget(n.X, "read-write")
				if indirectStateTarget(n.X, info) {
					position := fset.PositionFor(n.Pos(), false)
					state.Gaps = append(state.Gaps, directStateGap{Owner: ownerAt(file, n), Path: path, Line: position.Line, Column: position.Column, Reason: "indirect-increment-requires-alias-model"})
				}
			case *ast.RangeStmt:
				if n.Tok == token.ASSIGN {
					if n.Key != nil {
						modeTarget(n.Key, "write")
						if indirectStateTarget(n.Key, info) {
							position := fset.PositionFor(n.Key.Pos(), false)
							state.Gaps = append(state.Gaps, directStateGap{Owner: ownerAt(file, n.Key), Path: path, Line: position.Line, Column: position.Column, Reason: "indirect-assignment-requires-alias-model"})
						}
					}
					if n.Value != nil {
						modeTarget(n.Value, "write")
						if indirectStateTarget(n.Value, info) {
							position := fset.PositionFor(n.Value.Pos(), false)
							state.Gaps = append(state.Gaps, directStateGap{Owner: ownerAt(file, n.Value), Path: path, Line: position.Line, Column: position.Column, Reason: "indirect-assignment-requires-alias-model"})
						}
					}
				}
			case *ast.UnaryExpr:
				if n.Op == token.AND {
					modeTarget(n.X, "address")
					position := fset.PositionFor(n.Pos(), false)
					state.Gaps = append(state.Gaps, directStateGap{Owner: ownerAt(file, n), Path: path, Line: position.Line, Column: position.Column, Reason: "address-escape-requires-alias-model"})
				}
			}
			return true
		})
		ast.Inspect(file, func(node ast.Node) bool {
			if expression, ok := node.(ast.Expr); ok {
				if value, known := info.Types[expression]; known && value.Value != nil {
					return false
				}
			}
			id, ok := node.(*ast.Ident)
			if !ok {
				return true
			}
			position := fset.PositionFor(id.Pos(), false)
			if v, global := packageVariable(info.Defs[id]); global {
				register(v, path, position)
				state.Accesses = append(state.Accesses, directStateAccess{Owner: p.ImportPath + "#" + path + ":package-init", Variable: stateVariableID(v), Path: path, Line: position.Line, Column: position.Column, Mode: "write"})
			}
			if v, global := packageVariable(info.Uses[id]); global {
				register(v, "", token.Position{})
				mode := modes[id]
				if mode == "" {
					mode = "read"
				}
				state.Accesses = append(state.Accesses, directStateAccess{Owner: ownerAt(file, id), Variable: stateVariableID(v), Path: path, Line: position.Line, Column: position.Column, Mode: mode})
			}
			return true
		})
	}
	state.Packages = append(state.Packages, pkg)
}
func callBindingProducer(root, packageName string, file *ast.File, path string, info *types.Info, fset *token.FileSet, symbols []sourceSymbol, result *facts, functionTargets map[types.Object]immutableFunctionTarget) func(*ast.CallExpr, sourceCall) callBindingSite {
	rangeOf := func(node ast.Node) callBindingRange {
		start, end := fset.PositionFor(node.Pos(), false), fset.PositionFor(node.End(), false)
		return callBindingRange{start.Offset, end.Offset, start.Line, start.Column, end.Line, end.Column}
	}
	objectID := func(object types.Object) string {
		if object == nil || !object.Pos().IsValid() {
			return ""
		}
		position := fset.PositionFor(object.Pos(), false)
		relative, err := filepath.Rel(root, position.Filename)
		if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
			return ""
		}
		return fmt.Sprintf("%s#object:%s:%d", packageName, filepath.ToSlash(relative), position.Offset)
	}
	formalRoots := map[types.Object]callBindingRoot{}
	ast.Inspect(file, func(node ast.Node) bool {
		var typ *ast.FuncType
		var receiver *ast.FieldList
		var body *ast.BlockStmt
		switch fn := node.(type) {
		case *ast.FuncDecl:
			typ, receiver, body = fn.Type, fn.Recv, fn.Body
		case *ast.FuncLit:
			typ, body = fn.Type, fn.Body
		default:
			return true
		}
		if body == nil {
			return true
		}
		owner := ""
		for _, symbol := range symbols {
			if symbol.Start == body.Pos() && symbol.End == body.End() {
				owner = symbol.ID
				break
			}
		}
		if owner == "" {
			return true
		}
		add := func(fields *ast.FieldList, kind string) {
			if fields == nil {
				return
			}
			ordinal := 0
			for _, field := range fields.List {
				if len(field.Names) == 0 {
					ordinal++
					continue
				}
				for _, name := range field.Names {
					object := info.Defs[name]
					id := objectID(object)
					if id != "" {
						value := callBindingRoot{Kind: "formal", ID: id, Owner: owner, FormalKind: kind}
						if kind == "argument" {
							index := ordinal
							value.Index = &index
						}
						formalRoots[object] = value
					}
					ordinal++
				}
			}
		}
		add(receiver, "receiver")
		add(typ.Params, "argument")
		return true
	})
	localRoot := localReferenceStateRootsMode(file, info, true, formalRoots)
	register := func(variable *types.Var) {
		id := stateVariableID(variable)
		for _, prior := range result.DirectState.Variables {
			if prior.ID == id {
				return
			}
		}
		value := directStateVariable{ID: id, Package: variable.Pkg().Path(), Name: variable.Name()}
		if variable.Pos().IsValid() {
			position := fset.PositionFor(variable.Pos(), false)
			relative, err := filepath.Rel(root, position.Filename)
			if err == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
				value.Path = filepath.ToSlash(relative)
				value.Line = position.Line
				value.Column = position.Column
			}
		}
		result.DirectState.Variables = append(result.DirectState.Variables, value)
	}
	// Root projection is a bounded possible origin, never disjointness or an
	// exclusive object/field path. Nested calls remain independent source calls.
	expressionObject := func(expression ast.Expr) types.Object {
		for steps := 0; steps < 64 && expression != nil; steps++ {
			switch value := expression.(type) {
			case *ast.ParenExpr:
				expression = value.X
			case *ast.Ident:
				return info.Uses[value]
			case *ast.SelectorExpr:
				if _, global := packageVariable(info.Uses[value.Sel]); global {
					return info.Uses[value.Sel]
				}
				if selection := info.Selections[value]; selection != nil && selection.Kind() == types.FieldVal {
					expression = value.X
				} else {
					return nil
				}
			case *ast.IndexExpr:
				expression = value.X
			case *ast.SliceExpr:
				expression = value.X
			case *ast.StarExpr:
				expression = value.X
			case *ast.UnaryExpr:
				if value.Op == token.AND {
					expression = value.X
				} else {
					return nil
				}
			default:
				return nil
			}
		}
		return nil
	}
	return func(call *ast.CallExpr, fact sourceCall) callBindingSite {
		site := callBindingSite{callBindingRange: rangeOf(call), Owner: fact.Owner, Path: path, Target: fact.Target, Actuals: []callBindingActual{}, Inputs: []callBindingInput{}, Unknowns: []string{}}
		expressions := append([]ast.Expr{}, call.Args...)
		object, _ := selectedObject(call.Fun, info)
		target, named := object.(*types.Func)
		var signature *types.Signature
		if named {
			signature, _ = target.Type().(*types.Signature)
		} else if binding, ok := functionTargets[object]; ok && fact.Kind == "direct" && fact.Target == binding.id && !binding.methodBinding && !binding.genericInstantiation {
			// Use the same immutable typed definition and availability premise as
			// direct target emission. Bound methods and generic instantiations
			// require a different receiver/instantiation proof and stay unmapped.
			available := binding.packageLevel || call.Pos() >= binding.assignmentEnd || (binding.recursiveBody != nil && call.Pos() >= binding.recursiveBody.Pos() && call.End() <= binding.recursiveBody.End())
			candidate := binding.signature
			if available && candidate != nil && candidate.Recv() == nil && candidate.TypeParams().Len() == 0 && candidate.RecvTypeParams().Len() == 0 && types.Identical(info.TypeOf(call.Fun), candidate) {
				signature = candidate
			}
		}
		function := unparen(call.Fun)
		var selection *types.Selection
		if selector, ok := function.(*ast.SelectorExpr); ok {
			selection = info.Selections[selector]
			if selection != nil && (selection.Kind() == types.MethodVal || selection.Kind() == types.MethodExpr) {
				kind := "method-value"
				if selection.Kind() == types.MethodExpr {
					kind = "method-expression"
				} else {
					expressions = append([]ast.Expr{selector.X}, expressions...)
				}
				site.Selection = &callBindingSelection{Kind: kind, Index: append([]int{}, selection.Index()...), Indirect: selection.Indirect()}
				if len(selection.Index()) > 16 {
					site.Unknowns = append(site.Unknowns, "selection-budget-exhausted")
				}
			}
		}
		if len(expressions) > 64 {
			return callBindingSite{Owner: fact.Owner, Path: path, Target: fact.Target, Unknowns: []string{"actual-budget-exhausted"}}
		}
		for _, expression := range expressions {
			typ := info.TypeOf(expression)
			display := "unknown"
			if typ != nil {
				display = types.TypeString(typ, func(pkg *types.Package) string { return pkg.Path() })
			}
			if len(display) > 2048 {
				display = "unknown"
				site.Unknowns = append(site.Unknowns, "type-display-budget-exhausted")
			}
			site.Actuals = append(site.Actuals, callBindingActual{rangeOf(expression), display})
			if _, tuple := typ.(*types.Tuple); tuple {
				site.Unknowns = append(site.Unknowns, "tuple-arguments-unmapped")
			}
		}
		if signature == nil {
			site.Unknowns = append(site.Unknowns, "function-value-formals-unmapped")
			return site
		}
		result.instantiations.observe(call, fact, signature, selection, info, fset, path, result.SourceDigests[path])
		if instance, found := info.Instances[callDesignatorIdentifier(call.Fun)]; found {
			if effective, ok := instance.Type.(*types.Signature); ok {
				signature = effective
			}
		}
		if selection != nil && len(selection.Index()) > 1 && len(expressions) > 0 {
			adjustment, err := buildReceiverAdjustment(root, expressions[0], selection, signature, info, fset, result)
			if err != nil {
				site.Unknowns = append(site.Unknowns, "promoted-receiver-requires-field-provenance")
			} else {
				site.ReceiverAdjustment = adjustment
			}
		}
		packed := signature.Variadic() && !call.Ellipsis.IsValid()
		if !packed && (signature.Variadic() || call.Ellipsis.IsValid()) {
			// A typed slice spread passes the existing slice header by value;
			// its backing storage keeps the same reference provenance. It has
			// one actual for the variadic slice formal, just like ordinary
			// slice arguments. Packed arguments use the separate synthetic
			// slice allocation contract below.
			spread := signature.Variadic() && call.Ellipsis.IsValid() && len(call.Args) > 0 && signature.Params().Len() > 0
			if spread {
				actual := info.TypeOf(call.Args[len(call.Args)-1])
				formal := signature.Params().At(signature.Params().Len() - 1).Type()
				if actual == nil {
					spread = false
				} else {
					_, slice := actual.Underlying().(*types.Slice)
					spread = slice && types.AssignableTo(actual, formal)
				}
			}
			if !spread {
				site.Unknowns = append(site.Unknowns, "variadic-arguments-unmapped")
			}
		}
		genericMapped := false
		if n := len(result.instantiations.memberships); n > 0 {
			membership := result.instantiations.memberships[n-1]
			if membership["owner"] == fact.Owner && membership["path"] == path && membership["startOffset"] == site.StartOffset && membership["endOffset"] == site.EndOffset {
				instance := result.instantiations.instances[membership["instance"].(string)]
				genericMapped = instance["symbolic"] == false
			}
		}
		_, hasFunctionInstance := info.Instances[callDesignatorIdentifier(call.Fun)]
		if !genericMapped && (signature.TypeParams().Len() > 0 || signature.RecvTypeParams().Len() > 0 || hasFunctionInstance) {
			site.Unknowns = append(site.Unknowns, "generic-instantiation-unmapped")
		}
		if len(site.Unknowns) > 0 {
			if packed {
				site.Unknowns = append(site.Unknowns, "variadic-arguments-unmapped")
			}
			return site
		}
		receiverCount := 0
		if signature.Recv() != nil {
			receiverCount = 1
			if site.Selection == nil {
				site.Unknowns = append(site.Unknowns, "receiver-evaluation-unmapped")
				return site
			}
		}
		expectedCount := signature.Params().Len() + receiverCount
		if (!packed && len(expressions) != expectedCount) || (packed && len(expressions) < expectedCount-1) {
			site.Unknowns = append(site.Unknowns, "formal-actual-arity-unmapped")
			return site
		}
		var packedType types.Type
		if packed {
			ordinal := signature.Params().Len() - 1
			slice, ok := signature.Params().At(ordinal).Type().Underlying().(*types.Slice)
			if !ok {
				site.Unknowns = append(site.Unknowns, "variadic-slice-type-unmapped")
				return site
			}
			packedType = slice.Elem()
			allocation := "fresh"
			if len(expressions) == expectedCount-1 {
				allocation = "nil"
			}
			sliceDisplay := types.TypeString(signature.Params().At(ordinal).Type(), func(pkg *types.Package) string { return pkg.Path() })
			elementDisplay := types.TypeString(packedType, func(pkg *types.Package) string { return pkg.Path() })
			if len(sliceDisplay) > 2048 || len(elementDisplay) > 2048 {
				site.Unknowns = append(site.Unknowns, "type-display-budget-exhausted")
				return site
			}
			site.VariadicPack = &callBindingPack{Kind: "GoVariadicPack", Version: 1, Formal: callBindingFormal{Kind: "argument", Index: &ordinal}, SliceType: sliceDisplay, ElementType: elementDisplay, Allocation: allocation, Length: len(expressions) - (expectedCount - 1), Elements: []callBindingPackElement{}}
			sliceKey, _, sliceErr := result.instantiations.encode(signature.Params().At(ordinal).Type(), fset, 0, map[types.Type]bool{})
			elementKey, _, elementErr := result.instantiations.encode(packedType, fset, 0, map[types.Type]bool{})
			if sliceErr == nil && elementErr == nil {
				site.VariadicPack.SliceTypeKey = sliceKey
				site.VariadicPack.ElementTypeKey = elementKey
			} else {
				site.Unknowns = append(site.Unknowns, "variadic-structural-type-unmapped")
			}
		}
		for index, expression := range expressions {
			formal := callBindingFormal{Kind: "receiver"}
			if index >= receiverCount {
				ordinal := index - receiverCount
				if packed && ordinal >= signature.Params().Len()-1 {
					ordinal = signature.Params().Len() - 1
				}
				formal = callBindingFormal{Kind: "argument", Index: &ordinal}
			}
			input := callBindingInput{Formal: formal, callBindingValue: callBindingValue{ActualIndex: index, Passing: "value", Storage: "unknown", Root: callBindingRoot{Kind: "unknown"}, PackageRoots: []string{}, Unknowns: []string{}}}
			packElement := packed && index >= expectedCount-1
			effectiveType := info.TypeOf(expression)
			if formal.Kind == "receiver" && site.ReceiverAdjustment != nil {
				input.Passing = site.ReceiverAdjustment.Passing
				effectiveType = signature.Recv().Type()
				input.Unknowns = append(input.Unknowns, "receiver-projection-transfer-required")
			}
			if formal.Kind == "receiver" && effectiveType != nil && site.ReceiverAdjustment == nil {
				expected := signature.Recv().Type()
				if !types.Identical(effectiveType, expected) {
					if pointer, ok := expected.(*types.Pointer); ok && types.Identical(effectiveType, pointer.Elem()) {
						input.Passing = "implicit-address"
						effectiveType = expected
					} else if pointer, ok := effectiveType.(*types.Pointer); ok && types.Identical(pointer.Elem(), expected) {
						input.Passing = "implicit-deref"
						effectiveType = expected
					} else {
						input.Passing = "unknown"
						input.Unknowns = append(input.Unknowns, "receiver-adjustment-unmapped")
						effectiveType = nil
					}
				}
			}
			if effectiveType != nil {
				input.Storage = "value-only"
				if stateReferenceBearing(effectiveType, map[types.Type]bool{}) {
					input.Storage = "reference-bearing"
				}
			}
			origin := expressionObject(expression)
			resolvedOrigin := localRoot(expression)
			if resolvedOrigin != nil {
				origin = resolvedOrigin
			}
			if variable, global := packageVariable(origin); global {
				input.Root = callBindingRoot{Kind: "package", ID: stateVariableID(variable)}
				register(variable)
				if input.Storage == "reference-bearing" {
					input.PackageRoots = append(input.PackageRoots, stateVariableID(variable))
				}
			} else if formalRoot, ok := formalRoots[origin]; ok && formalRoot.Owner == fact.Owner {
				if resolvedOrigin == origin {
					input.Root = formalRoot
				} else {
					input.Unknowns = append(input.Unknowns, "formal-reference-root-unresolved")
				}
			} else if variable, ok := origin.(*types.Var); ok && objectID(variable) != "" {
				declarationInOwner := false
				for _, symbol := range symbols {
					if symbol.ID == fact.Owner && variable.Pos() >= symbol.Start && variable.Pos() <= symbol.End {
						declarationInOwner = true
						break
					}
				}
				if _, captured := formalRoots[origin]; captured || !declarationInOwner {
					input.Unknowns = append(input.Unknowns, "captured-formal-root-unmapped")
				} else {
					input.Root = callBindingRoot{Kind: "local", ID: objectID(variable), Owner: fact.Owner}
					input.Unknowns = append(input.Unknowns, "local-reference-root-unresolved")
				}
			} else {
				input.Unknowns = append(input.Unknowns, "expression-root-unresolved")
			}
			// Retain every original root/unknown. The optional certificate only
			// specializes writable-argument storage; runtime reads remain provenance.
			if input.Passing == "value" && input.Storage == "value-only" && len(input.Unknowns) > 0 {
				supportedUnknowns := true
				for _, reason := range input.Unknowns {
					if reason != "expression-root-unresolved" && reason != "local-reference-root-unresolved" && reason != "formal-reference-root-unresolved" {
						supportedUnknowns = false
					}
				}
				var formalType types.Type
				if formal.Kind == "receiver" {
					formalType = signature.Recv().Type()
				} else {
					formalType = signature.Params().At(*formal.Index).Type()
					if packElement {
						formalType = packedType
					}
				}
				if supportedUnknowns {
					if basic, evaluation, ok := basicArgumentCopy(expression, info.TypeOf(expression), formalType, info); ok {
						display := types.TypeString(formalType, func(pkg *types.Package) string { return pkg.Path() })
						actualDisplay := types.TypeString(info.TypeOf(expression), func(pkg *types.Package) string { return pkg.Path() })
						// Identical aliases may have different display spellings. The
						// lean certificate carries one exact type string, so omit
						// those adaptations rather than contradicting the actual.
						if len(display) <= 2048 && actualDisplay == display {
							site.argumentCopies = append(site.argumentCopies, argumentCopyWitness{Owner: site.Owner, Path: site.Path, Target: site.Target, StartOffset: site.StartOffset, EndOffset: site.EndOffset, ActualIndex: index, Type: display, BasicKind: basic, Evaluation: evaluation})
						}
					}
				}
			}
			if packElement {
				conversion := "assignable"
				if types.Identical(info.TypeOf(expression), packedType) && site.Actuals[index].Type == site.VariadicPack.ElementType {
					conversion = "identity"
				}
				if info.TypeOf(expression) == nil || !types.AssignableTo(info.TypeOf(expression), packedType) {
					site.Unknowns = append(site.Unknowns, "variadic-element-conversion-unmapped")
				}
				site.VariadicPack.Elements = append(site.VariadicPack.Elements, callBindingPackElement{callBindingValue: input.callBindingValue, Conversion: conversion})
			} else {
				site.Inputs = append(site.Inputs, input)
			}
		}
		return site
	}
}
func appendCallBinding(site callBindingSite, packageName string, result *facts) {
	unique := func(values []string) []string {
		sort.Strings(values)
		out := []string{}
		for _, value := range values {
			if len(out) == 0 || out[len(out)-1] != value {
				out = append(out, value)
			}
		}
		return out
	}
	site.Unknowns = unique(site.Unknowns)
	for _, input := range bindingActualValues(&site) {
		input.Unknowns = unique(input.Unknowns)
		input.PackageRoots = unique(input.PackageRoots)
	}
	body, err := json.Marshal(site)
	must(err)
	facts := result.CallBindings
	if site.EndOffset <= site.StartOffset || len(body) > bindingMaxShardBytes || (site.Selection != nil && len(site.Selection.Index) > 16) {
		facts.Truncated = true
		return
	}
	// Keep a bounded lexical prefix independent of source enumeration order.
	// Final shard headers and directory bytes have separate exact ceilings.
	heap.Push(&facts.candidates, bindingCandidate{site: site, bytes: len(body)})
	facts.bytes += len(body)
	for len(facts.candidates) > bindingMaxStoredSites || facts.bytes > bindingMaxStoredBytes {
		dropped := heap.Pop(&facts.candidates).(bindingCandidate)
		facts.bytes -= dropped.bytes
		facts.Truncated = true
	}

}

func unwrapStateExpr(expression ast.Expr) ast.Expr {
	for {
		if paren, ok := expression.(*ast.ParenExpr); ok {
			expression = paren.X
		} else {
			return expression
		}
	}
}

func indirectStateTarget(expression ast.Expr, info *types.Info) bool {
	switch target := unwrapStateExpr(expression).(type) {
	case *ast.SelectorExpr:
		_, global := packageVariable(info.Uses[target.Sel])
		return !global
	case *ast.IndexExpr, *ast.StarExpr:
		return true
	default:
		return false
	}
}

// Follow only compiler-typed storage projections. Calls, type assertions and
// local aliases need a separate provenance model and cannot name a root here.
func packageStateRoot(expression ast.Expr, info *types.Info) *ast.Ident {
	switch value := unwrapStateExpr(expression).(type) {
	case *ast.Ident:
		if _, global := packageVariable(info.Uses[value]); global {
			return value
		}
	case *ast.SelectorExpr:
		if _, global := packageVariable(info.Uses[value.Sel]); global {
			return value.Sel
		}
		if selection := info.Selections[value]; selection != nil && selection.Kind() == types.FieldVal {
			return packageStateRoot(value.X, info)
		}
	case *ast.IndexExpr:
		return packageStateRoot(value.X, info)
	case *ast.SliceExpr:
		// Slicing arrays/slices preserves possible backing-storage sharing.
		// Bounds remain ordinary read dependencies; they are never roots.
		if typ := info.TypeOf(value); typ != nil {
			if _, slice := typ.Underlying().(*types.Slice); slice {
				return packageStateRoot(value.X, info)
			}
		}
	case *ast.StarExpr:
		return packageStateRoot(value.X, info)
	}
	return nil
}

func copiedValueSlotRoot(target ast.Expr, info *types.Info, local func(types.Object) bool) types.Object {
	e := unwrapStateExpr(target)
	for depth := 0; depth < 64 && e != nil; depth++ {
		switch x := e.(type) {
		case *ast.Ident:
			if local(info.ObjectOf(x)) {
				return info.ObjectOf(x)
			}
			return nil
		case *ast.SelectorExpr:
			selection := info.Selections[x]
			if selection == nil || selection.Kind() != types.FieldVal {
				return nil
			}
			t := info.TypeOf(x.X)
			if t == nil {
				return nil
			}
			for _, index := range selection.Index() {
				if _, pointer := t.Underlying().(*types.Pointer); pointer {
					return nil
				}
				structure, ok := t.Underlying().(*types.Struct)
				if !ok || index >= structure.NumFields() {
					return nil
				}
				t = structure.Field(index).Type()
			}
			e = unwrapStateExpr(x.X)
		case *ast.IndexExpr:
			t := info.TypeOf(x.X)
			if t == nil {
				return nil
			}
			if _, array := t.Underlying().(*types.Array); !array {
				return nil
			}
			e = unwrapStateExpr(x.X)
		default:
			return nil
		}
	}
	return nil
}

// A deliberately bounded may-write model for local reference copies. The
// compiler's object identity separates shadowed names. Only a single direct
// declaration in one function body is admitted; reassignments, captured or
// escaped bindings, branches, tuple declarations and opaque values stay unknown.
// A value-copied aggregate is followed only after a typed shared reference
// carrier is crossed. Scalar fields and newly sliced copied arrays stay local.
func localReferenceStateRoots(file *ast.File, info *types.Info) func(ast.Expr) *types.Var {
	return localReferenceStateRootsMode(file, info, false, nil)
}
func localReferenceStateRootsMode(file *ast.File, info *types.Info, allowCallArguments bool, formalRoots map[types.Object]callBindingRoot) func(ast.Expr) *types.Var {
	parents := map[ast.Node]ast.Node{}
	stack := []ast.Node{}
	unsafeFile := false
	ast.Inspect(file, func(node ast.Node) bool {
		if node == nil {
			stack = stack[:len(stack)-1]
			return true
		}
		if len(stack) > 0 {
			parents[node] = stack[len(stack)-1]
		}
		stack = append(stack, node)
		if branch, ok := node.(*ast.BranchStmt); ok && branch.Tok == token.GOTO {
			unsafeFile = true
		}
		return true
	})
	for _, imported := range file.Imports {
		if imported.Path.Value == `"unsafe"` {
			unsafeFile = true
		}
	}
	for _, group := range file.Comments {
		for _, comment := range group.List {
			if strings.Contains(comment.Text, "go:linkname") {
				unsafeFile = true
			}
		}
	}
	function := func(node ast.Node) ast.Node {
		for node != nil {
			switch node.(type) {
			case *ast.FuncDecl, *ast.FuncLit:
				return node
			}
			node = parents[node]
		}
		return nil
	}
	formalOwners := map[types.Object]ast.Node{}
	ast.Inspect(file, func(node ast.Node) bool {
		if id, ok := node.(*ast.Ident); ok {
			object := info.Defs[id]
			if _, known := formalRoots[object]; known {
				formalOwners[object] = function(id)
			}
		}
		return true
	})
	reference := func(typ types.Type) bool {
		if typ == nil {
			return false
		}
		switch typ.Underlying().(type) {
		case *types.Map, *types.Slice, *types.Pointer:
			return true
		}
		return false
	}
	aggregate := func(typ types.Type) bool {
		if typ == nil || allowCallArguments {
			return false
		}
		switch typ.Underlying().(type) {
		case *types.Struct, *types.Array:
			return bindingResultType(typ, 0) == "reference-bearing"
		}
		return false
	}
	type binding struct {
		value ast.Expr
		end   token.Pos
		owner ast.Node
	}
	bindings := map[types.Object]binding{}
	writes := map[types.Object]int{}
	escaped := map[types.Object]bool{}
	record := func(id *ast.Ident, rhs ast.Expr, statement ast.Node) {
		object := info.ObjectOf(id)
		variable, ok := object.(*types.Var)
		if !ok {
			return
		}
		writes[object]++
		if _, global := packageVariable(object); global || (!reference(variable.Type()) && !aggregate(variable.Type())) || rhs == nil || info.Defs[id] != object {
			return
		}
		block, ok := parents[statement].(*ast.BlockStmt)
		if !ok {
			return
		}
		owner := function(statement)
		switch fn := owner.(type) {
		case *ast.FuncDecl:
			if fn.Body != block {
				return
			}
		case *ast.FuncLit:
			if fn.Body != block {
				return
			}
		default:
			return
		}
		bindings[object] = binding{rhs, statement.End(), owner}
	}
	ast.Inspect(file, func(node ast.Node) bool {
		switch n := node.(type) {
		case *ast.AssignStmt:
			for _, lhs := range n.Lhs {
				if id, ok := unwrapStateExpr(lhs).(*ast.Ident); ok {
					var rhs ast.Expr
					if n.Tok == token.DEFINE && len(n.Lhs) == 1 && len(n.Rhs) == 1 {
						rhs = n.Rhs[0]
					}
					record(id, rhs, n)
				}
			}
		case *ast.ValueSpec:
			statement, _ := parents[parents[n]].(*ast.DeclStmt)
			for _, id := range n.Names {
				var rhs ast.Expr
				if len(n.Names) == 1 && len(n.Values) == 1 {
					rhs = n.Values[0]
				}
				record(id, rhs, statement)
			}
		case *ast.RangeStmt:
			for _, expression := range []ast.Expr{n.Key, n.Value} {
				if id, ok := unwrapStateExpr(expression).(*ast.Ident); ok {
					record(id, nil, n)
				}
			}
		case *ast.IncDecStmt:
			if id, ok := unwrapStateExpr(n.X).(*ast.Ident); ok {
				record(id, nil, n)
			}
		}
		return true
	})
	// Replacing a copied reference slot invalidates its original carrier. Share
	// the typed slot traversal used by returned-result provenance.
	localSlot := func(target ast.Expr) types.Object {
		return copiedValueSlotRoot(target, info, func(object types.Object) bool { _, ok := bindings[object]; return ok })
	}
	ast.Inspect(file, func(node ast.Node) bool {
		switch n := node.(type) {
		case *ast.AssignStmt:
			for _, lhs := range n.Lhs {
				if _, direct := unwrapStateExpr(lhs).(*ast.Ident); direct {
					continue
				}
				if bindingResultType(info.TypeOf(lhs), 0) != "value-only" {
					if object := localSlot(lhs); object != nil {
						writes[object]++
					}
				}
			}
		case *ast.UnaryExpr:
			if n.Op == token.AND {
				if object := localSlot(n.X); object != nil {
					escaped[object] = true
				}
			}
		case *ast.SliceExpr:
			// A slice of a copied array can expose its reference-header slots.
			// Writes through that slice may replace the carrier subsequently
			// read from the aggregate, even without an AST field assignment.
			if typ := info.TypeOf(n.X); typ != nil {
				if _, array := typ.Underlying().(*types.Array); array && bindingResultType(typ, 0) != "value-only" {
					if object := localSlot(n.X); object != nil {
						escaped[object] = true
					}
				}
			}
		case *ast.SelectorExpr:
			selection := info.Selections[n]
			if selection == nil || selection.Kind() != types.MethodVal {
				break
			}
			method, ok := selection.Obj().(*types.Func)
			if !ok {
				break
			}
			signature, ok := method.Type().(*types.Signature)
			if !ok || signature.Recv() == nil {
				break
			}
			actual := info.TypeOf(n.X)
			if actual == nil {
				break
			}
			_, pointerReceiver := signature.Recv().Type().Underlying().(*types.Pointer)
			_, pointerActual := actual.Underlying().(*types.Pointer)
			if pointerReceiver && !pointerActual {
				if object := localSlot(n.X); object != nil {
					escaped[object] = true
				}
			}
		}
		return true
	})
	// These compiler-owned destination positions do not expose the local header
	// itself. Follow only the destination's reference spine: bounds, keys, copied
	// elements, source arguments and nested calls are not escape exceptions.
	builtinDestinationUse := func(call *ast.CallExpr, id *ast.Ident) bool {
		name, ok := unwrapStateExpr(call.Fun).(*ast.Ident)
		if !ok || len(call.Args) == 0 {
			return false
		}
		builtin, ok := info.Uses[name].(*types.Builtin)
		if !ok {
			return false
		}
		switch builtin.Name() {
		case "copy", "clear", "delete", "append":
		default:
			return false
		}
		var expression ast.Expr = call.Args[0]
		for depth := 0; expression != nil && depth < 64; depth++ {
			if expression == id {
				return true
			}
			switch value := expression.(type) {
			case *ast.ParenExpr:
				expression = value.X
			case *ast.SelectorExpr:
				selection := info.Selections[value]
				if selection == nil || selection.Kind() != types.FieldVal {
					return false
				}
				expression = value.X
			case *ast.IndexExpr:
				expression = value.X
			case *ast.SliceExpr:
				expression = value.X
			case *ast.StarExpr:
				expression = value.X
			default:
				return false
			}
		}
		return false
	}
	// A use crossing a function boundary, taking an address or passing through
	// a call/return may escape or rewrite the binding. Do not infer its provenance.
	ast.Inspect(file, func(node ast.Node) bool {
		id, ok := node.(*ast.Ident)
		if !ok {
			return true
		}
		object := info.Uses[id]
		b, known := bindings[object]
		formalOwner, formal := formalOwners[object]
		if !known && !formal {
			return true
		}
		owner := b.owner
		if formal {
			owner = formalOwner
		}
		if function(id) != owner {
			escaped[object] = true
		}
		for parent := parents[id]; parent != nil && parent != owner; parent = parents[parent] {
			switch p := parent.(type) {
			case *ast.CallExpr:
				if !allowCallArguments && !builtinDestinationUse(p, id) {
					escaped[object] = true
				}
			case *ast.ReturnStmt:
				escaped[object] = true
			case *ast.UnaryExpr:
				if p.Op == token.AND {
					escaped[object] = true
				}
			}
		}
		return true
	})
	visiting := map[types.Object]bool{}
	// Fixed budgets bound both stack depth and aggregate traversal per file.
	// Exhaustion only loses a possible root: the indirect-operation gap stays.
	remaining := 8192
	type resolutionKey struct {
		object  types.Object
		carrier bool
	}
	resolved := map[resolutionKey]*types.Var{}
	selectionCarrier := func(value *ast.SelectorExpr, selection *types.Selection) bool {
		if reference(info.TypeOf(value)) {
			return true
		}
		// Promoted fields can cross an embedded pointer without a separate
		// selector node. A copied outer value still shares that pointee.
		typ := info.TypeOf(value.X)
		if len(selection.Index()) > 64 {
			return false
		}
		for _, index := range selection.Index() {
			if typ == nil {
				return false
			}
			if _, pointer := typ.Underlying().(*types.Pointer); pointer {
				return true
			}
			structure, ok := typ.Underlying().(*types.Struct)
			if !ok || index < 0 || index >= structure.NumFields() {
				return false
			}
			typ = structure.Field(index).Type()
		}
		return false
	}
	var resolve func(ast.Expr, ast.Node, int, bool) *types.Var
	resolve = func(expression ast.Expr, owner ast.Node, depth int, carrier bool) *types.Var {
		if expression == nil || depth >= 64 || remaining == 0 {
			return nil
		}
		remaining--
		switch value := unwrapStateExpr(expression).(type) {
		case *ast.Ident:
			object := info.Uses[value]
			if variable, global := packageVariable(object); global {
				return variable
			}
			if _, formal := formalRoots[object]; formal {
				if writes[object] != 0 || escaped[object] || formalOwners[object] != owner {
					return nil
				}
				variable, _ := object.(*types.Var)
				return variable
			}
			b, known := bindings[object]
			if !known || writes[object] != 1 || escaped[object] || visiting[object] || b.owner != owner || value.Pos() < b.end {
				return nil
			}
			if aggregate(object.Type()) && !carrier {
				return nil
			}
			key := resolutionKey{object, carrier}
			if variable := resolved[key]; variable != nil {
				return variable
			}
			// Copies must preserve references; address-taking is checked through
			// its operand, which may be scalar storage rooted at package scope.
			rhs := unwrapStateExpr(b.value)
			if address, ok := rhs.(*ast.UnaryExpr); ok && address.Op == token.AND {
				rhs = address.X
			} else if !reference(info.TypeOf(rhs)) && !(carrier && aggregate(object.Type()) && types.Identical(object.Type(), info.TypeOf(rhs))) {
				return nil
			}
			visiting[object] = true
			result := resolve(rhs, owner, depth+1, carrier)
			delete(visiting, object)
			if result != nil {
				resolved[key] = result
			}
			return result
		case *ast.SelectorExpr:
			if variable, global := packageVariable(info.Uses[value.Sel]); global {
				return variable
			}
			if selection := info.Selections[value]; selection != nil && selection.Kind() == types.FieldVal {
				return resolve(value.X, owner, depth+1, carrier || selectionCarrier(value, selection))
			}
		case *ast.IndexExpr:
			return resolve(value.X, owner, depth+1, carrier || reference(info.TypeOf(value)))
		case *ast.SliceExpr:
			return resolve(value.X, owner, depth+1, carrier)
		case *ast.StarExpr:
			return resolve(value.X, owner, depth+1, carrier)
		}
		return nil
	}
	return func(expression ast.Expr) *types.Var {
		if unsafeFile {
			return nil
		}
		return resolve(expression, function(expression), 0, false)
	}
}

func stateReferenceBearing(typ types.Type, seen map[types.Type]bool) bool {
	if typ == nil || seen[typ] {
		return false
	}
	seen[typ] = true
	switch value := typ.Underlying().(type) {
	case *types.Pointer, *types.Map, *types.Slice, *types.Interface, *types.Chan, *types.Signature:
		return true
	case *types.Array:
		return stateReferenceBearing(value.Elem(), seen)
	case *types.Struct:
		for i := 0; i < value.NumFields(); i++ {
			if stateReferenceBearing(value.Field(i).Type(), seen) {
				return true
			}
		}
	}
	return false
}

// Result links are native source provenance only. They do not invent package
// accesses or assume that a returned reference is fresh or disjoint.
func bindingResultType(t types.Type, depth int) string {
	if t == nil || depth > 16 {
		return "unknown"
	}
	switch v := t.Underlying().(type) {
	case *types.Pointer, *types.Map, *types.Slice:
		return "reference-bearing"
	case *types.Interface, *types.Signature, *types.Chan:
		return "unknown"
	case *types.Basic:
		if v.Kind() == types.UnsafePointer || v.Kind() == types.Invalid {
			return "unknown"
		}
		return "value-only"
	case *types.Array:
		return bindingResultType(v.Elem(), depth+1)
	case *types.Struct:
		state := "value-only"
		for i := 0; i < v.NumFields(); i++ {
			s := bindingResultType(v.Field(i).Type(), depth+1)
			if s == "reference-bearing" {
				state = s
			} else if s == "unknown" && state == "value-only" {
				state = s
			}
		}
		return state
	default:
		return "unknown"
	}
}
func bindingResultName(t types.Type) string {
	if t == nil {
		return "unknown"
	}
	s := types.TypeString(t, func(p *types.Package) string { return p.Path() })
	if len(s) > 2048 {
		return "unknown"
	}
	return s
}
func bindingHasResultLinks(site callBindingSite) bool {
	for _, input := range bindingActualValues(&site) {
		if len(input.ResultOrigins) > 0 {
			return true
		}
	}
	reference := false
	for _, r := range site.ResultStorage {
		if r.Storage != "value-only" {
			reference = true
		}
	}
	return reference && (len(site.ResultUse.Writes) > 0 || len(site.ResultUse.Unknowns) > 0 || site.ResultUse.UseCoverage == "partial")
}
func enrichBindingResults(root, packageName, path string, file *ast.File, info *types.Info, fset *token.FileSet, symbols []sourceSymbol, sites map[*ast.CallExpr]*callBindingSite) {
	witness := func(n ast.Node) bindingResultWitness {
		a, b := fset.PositionFor(n.Pos(), false), fset.PositionFor(n.End(), false)
		return bindingResultWitness{a.Offset, b.Offset, a.Line, b.Line, a.Column, b.Column}
	}
	rangeKey := func(n ast.Node) string {
		return fmt.Sprintf("%d:%d", fset.PositionFor(n.Pos(), false).Offset, fset.PositionFor(n.End(), false).Offset)
	}
	siteByRange := map[string]*callBindingSite{}
	for call, site := range sites {
		site.ResultStorage = []bindingResultStorage{}
		site.ResultUse = bindingResultUse{Version: 1, UseCoverage: "complete-syntactic", Writes: []bindingResultWrite{}, Unknowns: []string{}}
		for _, input := range bindingActualValues(site) {
			input.ResultOrigins = []bindingResultOrigin{}
		}
		t := info.TypeOf(call)
		results := []types.Type{}
		if tuple, ok := t.(*types.Tuple); ok {
			for i := 0; i < tuple.Len(); i++ {
				results = append(results, tuple.At(i).Type())
			}
		} else if t != nil {
			results = append(results, t)
		}
		site.ResultCount = len(results)
		if len(results) > 64 {
			site.EndOffset = site.StartOffset
			site.Unknowns = append(site.Unknowns, "result-arity-budget-exhausted")
			continue
		}
		for i, t := range results {
			name := bindingResultName(t)
			storage := bindingResultType(t, 0)
			if name == "unknown" {
				storage = "unknown"
			}
			site.ResultStorage = append(site.ResultStorage, bindingResultStorage{i, storage, name})
		}
		siteByRange[fmt.Sprintf("%d:%d", site.StartOffset, site.EndOffset)] = site
	}
	hasReference := func(site *callBindingSite) bool {
		for _, r := range site.ResultStorage {
			if r.Storage != "value-only" {
				return true
			}
		}
		return false
	}
	addUnknown := func(site *callBindingSite, reason string) {
		if !hasReference(site) {
			return
		}
		site.ResultUse.Unknowns = append(site.ResultUse.Unknowns, reason)
	}
	parents := map[ast.Node]ast.Node{}
	owners := map[ast.Node]string{}
	expressions := map[string]ast.Expr{}
	nodes := []ast.Node{}
	stack := []ast.Node{}
	ownerStack := []string{}
	bodyOwners := map[token.Pos]string{}
	for _, s := range symbols {
		bodyOwners[s.Start] = s.ID
	}
	scanComplete := true
	work := 0
	ast.Inspect(file, func(n ast.Node) bool {
		if n == nil {
			stack = stack[:len(stack)-1]
			ownerStack = ownerStack[:len(ownerStack)-1]
			return true
		}
		work++
		if work > 8192 {
			scanComplete = false
			return false
		}
		owner := ""
		if len(stack) > 0 {
			parents[n] = stack[len(stack)-1]
			owner = ownerStack[len(ownerStack)-1]
		}
		switch fn := n.(type) {
		case *ast.FuncDecl:
			if fn.Body != nil {
				owner = bodyOwners[fn.Body.Pos()]
			}
		case *ast.FuncLit:
			owner = bodyOwners[fn.Body.Pos()]
		}
		stack = append(stack, n)
		ownerStack = append(ownerStack, owner)
		owners[n] = owner
		nodes = append(nodes, n)
		if e, ok := n.(ast.Expr); ok {
			expressions[rangeKey(e)] = e
		}
		return true
	})
	if !scanComplete {
		for _, site := range sites {
			if hasReference(site) {
				site.ResultUse.UseCoverage = "partial"
				addUnknown(site, "result-use-file-work-budget")
			}
		}
		return
	}
	type localBinding struct {
		id      *ast.Ident
		rhs     ast.Expr
		ordinal int
		end     token.Pos
		owner   string
	}
	locals := map[types.Object]localBinding{}
	assignments := map[types.Object]int{}
	escaped := map[types.Object]bool{}
	record := func(id *ast.Ident, rhs ast.Expr, ordinal int, end token.Pos, owner string) {
		o := info.ObjectOf(id)
		if o == nil || id.Name == "_" {
			return
		}
		assignments[o]++
		if info.Defs[id] == o && rhs != nil && owner != "" {
			if _, global := packageVariable(o); !global {
				locals[o] = localBinding{id, rhs, ordinal, end, owner}
			}
		}
	}
	for _, node := range nodes {
		switch n := node.(type) {
		case *ast.AssignStmt:
			for i, lhs := range n.Lhs {
				id, ok := unwrapStateExpr(lhs).(*ast.Ident)
				if !ok {
					continue
				}
				var rhs ast.Expr
				ordinal := 0
				if n.Tok == token.DEFINE {
					if len(n.Rhs) == len(n.Lhs) {
						rhs = n.Rhs[i]
					} else if len(n.Rhs) == 1 {
						if tuple, ok := info.TypeOf(n.Rhs[0]).(*types.Tuple); ok && tuple.Len() == len(n.Lhs) {
							rhs = n.Rhs[0]
							ordinal = i
						}
					}
				}
				record(id, rhs, ordinal, n.End(), owners[n])
			}
		case *ast.ValueSpec:
			for i, id := range n.Names {
				var rhs ast.Expr
				ordinal := 0
				if len(n.Values) == len(n.Names) {
					rhs = n.Values[i]
				} else if len(n.Values) == 1 {
					if tuple, ok := info.TypeOf(n.Values[0]).(*types.Tuple); ok && tuple.Len() == len(n.Names) {
						rhs = n.Values[0]
						ordinal = i
					}
				}
				record(id, rhs, ordinal, n.End(), owners[n])
			}
		case *ast.IncDecStmt:
			if id, ok := unwrapStateExpr(n.X).(*ast.Ident); ok {
				assignments[info.ObjectOf(id)]++
			}
		case *ast.RangeStmt:
			for _, e := range []ast.Expr{n.Key, n.Value} {
				if id, ok := e.(*ast.Ident); ok {
					assignments[info.ObjectOf(id)]++
				}
			}
		case *ast.UnaryExpr:
			if n.Op == token.AND {
				if id, ok := unwrapStateExpr(n.X).(*ast.Ident); ok {
					escaped[info.ObjectOf(id)] = true
				}
			}
		}
	}
	for _, node := range nodes {
		if id, ok := node.(*ast.Ident); ok {
			if b, ok := locals[info.ObjectOf(id)]; ok && owners[id] != b.owner {
				escaped[info.ObjectOf(id)] = true
			}
		}
	}
	// A value-copied aggregate can replace a reference-valued slot without
	// mutating its original. Later uses must not reuse the old carrier proof.
	copiedSlotRoot := func(target ast.Expr) types.Object {
		return copiedValueSlotRoot(target, info, func(object types.Object) bool { _, ok := locals[object]; return ok })
	}
	copiedSlotWrites := map[ast.Expr]bool{}
	for _, node := range nodes {
		switch x := node.(type) {
		case *ast.AssignStmt:
			for _, lhs := range x.Lhs {
				if _, id := unwrapStateExpr(lhs).(*ast.Ident); id {
					continue
				}
				if bindingResultType(info.TypeOf(lhs), 0) != "value-only" {
					if object := copiedSlotRoot(lhs); object != nil {
						assignments[object]++
						copiedSlotWrites[lhs] = true
					}
				}
			}
		case *ast.UnaryExpr:
			if x.Op == token.AND {
				if object := copiedSlotRoot(x.X); object != nil {
					escaped[object] = true
				}
			}
		case *ast.SelectorExpr:
			selection := info.Selections[x]
			if selection == nil || selection.Kind() != types.MethodVal {
				continue
			}
			method, ok := selection.Obj().(*types.Func)
			if !ok {
				continue
			}
			signature, ok := method.Type().(*types.Signature)
			if !ok || signature.Recv() == nil {
				continue
			}
			_, expectsPointer := signature.Recv().Type().Underlying().(*types.Pointer)
			actual := info.TypeOf(x.X)
			if actual == nil {
				continue
			}
			_, actualPointer := actual.Underlying().(*types.Pointer)
			if expectsPointer && !actualPointer {
				if object := copiedSlotRoot(x.X); object != nil {
					escaped[object] = true
				}
			}
		}
	}
	markOwner := func(owner, reason string) {
		for _, site := range sites {
			if site.Owner == owner {
				addUnknown(site, reason)
			}
		}
	}
	stepsAppend := func(origins []bindingResultOrigin, step bindingResultStep) []bindingResultOrigin {
		out := []bindingResultOrigin{}
		for _, o := range origins {
			if len(o.Steps) >= 8 {
				if site := siteByRange[fmt.Sprintf("%d:%d", o.StartOffset, o.EndOffset)]; site != nil {
					addUnknown(site, "result-path-budget")
				}
				continue
			}
			o.Steps = append(append([]bindingResultStep{}, o.Steps...), step)
			out = append(out, o)
		}
		return out
	}
	type originKey struct {
		expression ast.Expr
		ordinal    int
		owner      string
	}
	cache := map[originKey][]bindingResultOrigin{}
	visiting := map[originKey]bool{}
	resolveWork := 0
	var resolve func(ast.Expr, int, string, int) []bindingResultOrigin
	resolve = func(e ast.Expr, ordinal int, owner string, depth int) []bindingResultOrigin {
		if e == nil {
			return nil
		}
		key := originKey{e, ordinal, owner}
		if value, ok := cache[key]; ok {
			return value
		}
		resolveWork++
		if depth > 64 || resolveWork > 8192 {
			markOwner(owner, "result-origin-work-budget")
			for _, site := range sites {
				if site.Owner == owner && hasReference(site) {
					site.ResultUse.UseCoverage = "partial"
				}
			}
			return nil
		}
		if visiting[key] {
			markOwner(owner, "result-origin-cycle")
			return nil
		}
		visiting[key] = true
		defer delete(visiting, key)
		out := []bindingResultOrigin{}
		switch x := e.(type) {
		case *ast.ParenExpr:
			out = resolve(x.X, ordinal, owner, depth+1)
		case *ast.CallExpr:
			site := sites[x]
			if site != nil && site.Owner == owner && ordinal >= 0 && ordinal < len(site.ResultStorage) && site.ResultStorage[ordinal].Storage != "value-only" {
				out = append(out, bindingResultOrigin{owner, path, site.StartOffset, site.EndOffset, site.Target, ordinal, []bindingResultStep{}, []bindingResultLocal{}})
			}
		case *ast.Ident:
			object := info.ObjectOf(x)
			b, ok := locals[object]
			if !ok {
				return nil
			}
			if assignments[object] != 1 || escaped[object] || b.owner != owner || x.Pos() <= b.end {
				return nil
			}
			out = append([]bindingResultOrigin{}, resolve(b.rhs, b.ordinal, owner, depth+1)...)
			for i := range out {
				if len(out[i].ViaLocals) >= 64 {
					markOwner(owner, "result-local-chain-budget")
					return nil
				}
				out[i].ViaLocals = append(append([]bindingResultLocal{}, out[i].ViaLocals...), bindingResultLocal{fmt.Sprintf("%s#object:%s:%d", packageName, path, fset.PositionFor(b.id.Pos(), false).Offset), witness(b.id), witness(b.rhs)})
			}
		case *ast.StarExpr:
			out = stepsAppend(resolve(x.X, ordinal, owner, depth+1), bindingResultStep{Kind: "deref"})
		case *ast.SelectorExpr:
			selection := info.Selections[x]
			if selection == nil || selection.Kind() != types.FieldVal {
				return nil
			}
			out = resolve(x.X, ordinal, owner, depth+1)
			t := info.TypeOf(x.X)
			for _, index := range selection.Index() {
				if t == nil {
					return nil
				}
				if pointer, ok := t.Underlying().(*types.Pointer); ok {
					out = stepsAppend(out, bindingResultStep{Kind: "deref"})
					t = pointer.Elem()
				}
				structure, ok := t.Underlying().(*types.Struct)
				if !ok || index >= structure.NumFields() {
					markOwner(owner, "result-field-unmapped")
					return nil
				}
				field := structure.Field(index)
				pkg := ""
				if field.Pkg() != nil {
					pkg = field.Pkg().Path()
				}
				out = stepsAppend(out, bindingResultStep{Kind: "field", Package: pkg, OwnerType: bindingResultName(t), Name: field.Name(), Index: []int{index}})
				t = field.Type()
			}
		case *ast.IndexExpr:
			out = resolve(x.X, ordinal, owner, depth+1)
			t := info.TypeOf(x.X)
			if t == nil {
				return nil
			}
			if pointer, ok := t.Underlying().(*types.Pointer); ok {
				out = stepsAppend(out, bindingResultStep{Kind: "deref"})
				t = pointer.Elem()
			}
			kind := ""
			switch t.Underlying().(type) {
			case *types.Map:
				kind = "map"
			case *types.Slice:
				kind = "slice"
			case *types.Array:
				kind = "array"
			}
			if kind == "" {
				return nil
			}
			out = stepsAppend(out, bindingResultStep{Kind: "element", Container: kind})
		case *ast.SliceExpr:
			t := info.TypeOf(x.X)
			if t != nil {
				if _, ok := t.Underlying().(*types.Slice); ok {
					out = resolve(x.X, ordinal, owner, depth+1)
				} else {
					markOwner(owner, "result-array-slice-unmapped")
				}
			}
		}
		// Copies keep cached evidence immutable when another path appends steps.
		cache[key] = out
		return out
	}
	// Native formal inputs retain their original roots. Result origins are an
	// additional exact producing-call relation, not a substituted package root.
	orderedCalls := []*ast.CallExpr{}
	for call := range sites {
		orderedCalls = append(orderedCalls, call)
	}
	sort.Slice(orderedCalls, func(i, j int) bool { return orderedCalls[i].Pos() < orderedCalls[j].Pos() })
	for _, call := range orderedCalls {
		site := sites[call]
		total := 0
		for _, input := range bindingActualValues(site) {
			if input.ActualIndex >= len(site.Actuals) {
				continue
			}
			actual := site.Actuals[input.ActualIndex]
			e := expressions[fmt.Sprintf("%d:%d", actual.StartOffset, actual.EndOffset)]
			origins := resolve(e, 0, site.Owner, 0)
			if total+len(origins) > 64 {
				site.Unknowns = append(site.Unknowns, "result-origin-count-budget")
				markOwner(site.Owner, "result-origin-count-budget")
				continue
			}
			input.ResultOrigins = append([]bindingResultOrigin{}, origins...)
			total += len(origins)
		}
	}
	var mayResultLocal func(types.Object, map[types.Object]bool, int) bool
	mayResultLocal = func(object types.Object, visiting map[types.Object]bool, depth int) bool {
		b, ok := locals[object]
		if !ok || depth > 64 || visiting[object] {
			return false
		}
		visiting[object] = true
		defer delete(visiting, object)
		var visit func(ast.Expr, int) bool
		visit = func(e ast.Expr, d int) bool {
			if e == nil || d > 64 {
				return false
			}
			switch x := e.(type) {
			case *ast.CallExpr:
				return sites[x] != nil && hasReference(sites[x])
			case *ast.Ident:
				return mayResultLocal(info.ObjectOf(x), visiting, depth+1)
			case *ast.ParenExpr:
				return visit(x.X, d+1)
			case *ast.SelectorExpr:
				return visit(x.X, d+1)
			case *ast.IndexExpr:
				return visit(x.X, d+1)
			case *ast.SliceExpr:
				return visit(x.X, d+1)
			case *ast.StarExpr:
				return visit(x.X, d+1)
			case *ast.TypeAssertExpr:
				return visit(x.X, d+1)
			}
			return false
		}
		return visit(b.rhs, 0)
	}
	addWrite := func(target ast.Expr, mode string) {
		owner := owners[target]
		if owner == "" {
			return
		}
		if _, localSlot := unwrapStateExpr(target).(*ast.Ident); localSlot {
			return
		}
		if copiedSlotWrites[target] {
			return
		}
		origins := resolve(target, 0, owner, 0)
		if len(origins) == 0 {
			potential := false
			ast.Inspect(target, func(node ast.Node) bool {
				switch x := node.(type) {
				case *ast.Ident:
					if mayResultLocal(info.ObjectOf(x), map[types.Object]bool{}, 0) {
						potential = true
					}
				case *ast.CallExpr:
					if sites[x] != nil && hasReference(sites[x]) {
						potential = true
					}
				}
				return !potential
			})
			if potential {
				markOwner(owner, "result-write-unmapped-or-reassigned")
			}
		}
		for _, origin := range origins {
			site := siteByRange[fmt.Sprintf("%d:%d", origin.StartOffset, origin.EndOffset)]
			if site == nil {
				continue
			}
			if len(site.ResultUse.Writes) >= 256 {
				site.ResultUse.UseCoverage = "partial"
				addUnknown(site, "result-write-count-budget")
				continue
			}
			site.ResultUse.Writes = append(site.ResultUse.Writes, bindingResultWrite{origin.ResultIndex, origin.Steps, mode, witness(target), origin.ViaLocals, []string{}})
		}
	}
	for _, node := range nodes {
		switch x := node.(type) {
		case *ast.AssignStmt:
			mode := "write"
			if x.Tok != token.ASSIGN && x.Tok != token.DEFINE {
				mode = "read-write"
			}
			for _, lhs := range x.Lhs {
				addWrite(lhs, mode)
			}
		case *ast.IncDecStmt:
			addWrite(x.X, "read-write")
		}
	}
	// Every reference result use is inspected. Known local header/value-slot
	// replacements do not cross shared storage; unsupported sinks retain owner
	// uncertainty rather than turning partial absence into readonly exclusion.
	safeUse := func(e ast.Expr) bool {
		var current ast.Node = e
		for depth := 0; depth < 64; depth++ {
			parent := parents[current]
			if parent == nil {
				return false
			}
			switch x := parent.(type) {
			case *ast.ParenExpr:
				current = parent
			case *ast.SelectorExpr:
				if x.X == current {
					if selection := info.Selections[x]; selection != nil && selection.Kind() == types.FieldVal {
						current = parent
						continue
					}
				}
				return false
			case *ast.IndexExpr:
				if x.X == current {
					current = parent
					continue
				}
				return true
			case *ast.SliceExpr:
				if x.X == current {
					current = parent
					continue
				}
				return true
			case *ast.StarExpr:
				current = parent
			case *ast.TypeAssertExpr:
				return false
			case *ast.UnaryExpr:
				if x.Op == token.AND || x.Op == token.ARROW {
					return false
				}
				return true
			case *ast.BinaryExpr:
				return true
			case *ast.AssignStmt:
				for _, lhs := range x.Lhs {
					if lhs == current {
						return true
					}
				}
				for i, rhs := range x.Rhs {
					if rhs == current {
						if len(x.Lhs) == len(x.Rhs) {
							if id, ok := x.Lhs[i].(*ast.Ident); ok {
								if id.Name == "_" {
									return true
								}
								o := info.ObjectOf(id)
								b, exists := locals[o]
								return exists && b.rhs == rhs && b.owner == owners[e] && !escaped[o]
							}
						}
						if len(x.Rhs) == 1 {
							for _, lhs := range x.Lhs {
								if id, ok := lhs.(*ast.Ident); !ok || info.Defs[id] == nil {
									return false
								}
							}
							return true
						}
					}
				}
				return false
			case *ast.ValueSpec:
				for _, id := range x.Names {
					if id.Name != "_" {
						b, ok := locals[info.ObjectOf(id)]
						if !ok || escaped[info.ObjectOf(id)] || b.owner != owners[e] {
							return false
						}
					}
				}
				return true
			case *ast.IncDecStmt:
				return true
			case *ast.CallExpr:
				if x.Fun == current {
					return false
				}
				if object, ok := selectedObjectBuiltin(x.Fun, info); ok {
					return object == "len" || object == "cap"
				}
				target := sites[x]
				if target == nil {
					return false
				}
				for _, input := range bindingActualValues(target) {
					if input.ActualIndex < len(target.Actuals) {
						a := target.Actuals[input.ActualIndex]
						if a.StartOffset == fset.PositionFor(current.Pos(), false).Offset && a.EndOffset == fset.PositionFor(current.End(), false).Offset {
							return len(input.ResultOrigins) > 0
						}
					}
				}
				return false
			case *ast.ExprStmt:
				return true
			case *ast.IfStmt, *ast.ForStmt, *ast.SwitchStmt:
				return true
			case *ast.ReturnStmt, *ast.SendStmt, *ast.GoStmt, *ast.DeferStmt:
				return false
			default:
				return false
			}
		}
		return false
	}

	for _, node := range nodes {
		e, ok := node.(ast.Expr)
		if !ok {
			continue
		}
		relevant := false
		switch x := e.(type) {
		case *ast.CallExpr:
			site := sites[x]
			relevant = site != nil && hasReference(site)
		case *ast.Ident:
			relevant = mayResultLocal(info.ObjectOf(x), map[types.Object]bool{}, 0)
			if info.Defs[x] != nil {
				relevant = false
			}
		}
		if !relevant {
			continue
		}
		owner := owners[e]
		if call, ok := e.(*ast.CallExpr); ok && sites[call] != nil {
			owner = sites[call].Owner
		}
		if safeUse(e) {
			continue
		}
		origins := resolve(e, 0, owner, 0)
		if len(origins) == 0 {
			markOwner(owner, "result-use-unmapped-or-escaped")
		} else {
			for _, o := range origins {
				if s := siteByRange[fmt.Sprintf("%d:%d", o.StartOffset, o.EndOffset)]; s != nil {
					addUnknown(s, "result-use-unmapped-or-escaped")
				}
			}
		}
	}
	for _, site := range sites {
		dedupe := func(values []string) []string {
			sort.Strings(values)
			out := []string{}
			for _, v := range values {
				if len(out) == 0 || out[len(out)-1] != v {
					out = append(out, v)
				}
			}
			return out
		}
		site.ResultUse.Unknowns = dedupe(site.ResultUse.Unknowns)
		sort.Slice(site.ResultUse.Writes, func(i, j int) bool {
			a, b := site.ResultUse.Writes[i], site.ResultUse.Writes[j]
			if a.Witness.StartOffset != b.Witness.StartOffset {
				return a.Witness.StartOffset < b.Witness.StartOffset
			}
			if a.ResultIndex != b.ResultIndex {
				return a.ResultIndex < b.ResultIndex
			}
			x, _ := json.Marshal(a)
			y, _ := json.Marshal(b)
			return string(x) < string(y)
		})
	}
}
func selectedObjectBuiltin(e ast.Expr, info *types.Info) (string, bool) {
	o, _ := selectedObject(e, info)
	b, ok := o.(*types.Builtin)
	if !ok {
		return "", false
	}
	return b.Name(), true
}

func (b *callInstantiationBuilder) observe(call *ast.CallExpr, fact sourceCall, signature *types.Signature, selection *types.Selection, info *types.Info, fset *token.FileSet, path, fileDigest string) {
	identifier := callDesignatorIdentifier(call.Fun)
	functionInstance, hasInstance := info.Instances[identifier]
	if signature == nil || signature.TypeParams().Len() == 0 && signature.RecvTypeParams().Len() == 0 && !hasInstance {
		return
	}
	if len(b.instances) >= 4096 || len(b.memberships) >= 8192 {
		b.omitted++
		return
	}
	if err := b.add(call, fact, signature, selection, info, fset, path, fileDigest, functionInstance, hasInstance); err != nil {
		b.omitted++
	}
}
func (b *callInstantiationBuilder) add(call *ast.CallExpr, fact sourceCall, signature *types.Signature, selection *types.Selection, info *types.Info, fset *token.FileSet, path, fileDigest string, functionInstance types.Instance, hasInstance bool) error {
	object, _ := selectedObject(call.Fun, info)
	target, ok := object.(*types.Func)
	if !ok || functionID(target.Origin()) != fact.Target {
		return fmt.Errorf("origin target differs")
	}
	b.bindSignature(fact.Target, target.Origin().Type().(*types.Signature))
	effective := signature
	functionArguments := []types.Type{}
	receiverArguments := []types.Type{}
	if hasInstance {
		for i := 0; i < functionInstance.TypeArgs.Len(); i++ {
			functionArguments = append(functionArguments, functionInstance.TypeArgs.At(i))
		}
		checked, err := types.Instantiate(types.NewContext(), target.Origin().Type(), functionArguments, true)
		if err != nil || !types.Identical(checked, functionInstance.Type) || !types.Identical(functionInstance.Type, info.TypeOf(call.Fun)) {
			return fmt.Errorf("function instantiation differs")
		}
		effective, ok = checked.(*types.Signature)
		if !ok {
			return fmt.Errorf("instance is not callable")
		}
	}
	var receiver types.Type
	kind := "function"
	indices := []int{}
	indirect := false
	if effective.Recv() != nil {
		if selection == nil || selection.Obj() != target {
			return fmt.Errorf("receiver selection differs")
		}
		receiver = effective.Recv().Type()
		named := receiverNamed(receiver)
		if named == nil {
			return fmt.Errorf("receiver declaration unavailable")
		}
		for i := 0; i < named.TypeArgs().Len(); i++ {
			receiverArguments = append(receiverArguments, named.TypeArgs().At(i))
		}
		if named.TypeParams().Len() != len(receiverArguments) {
			return fmt.Errorf("receiver arity differs")
		}
		checked, err := types.Instantiate(types.NewContext(), named.Origin(), receiverArguments, true)
		if err != nil || !types.Identical(checked, named) {
			return fmt.Errorf("receiver instantiation differs")
		}
		if !types.Identical(selection.Type(), info.TypeOf(call.Fun)) {
			return fmt.Errorf("selected callable differs")
		}
		kind = "method-value"
		if selection.Kind() == types.MethodExpr {
			kind = "method-expression"
		} else if selection.Kind() != types.MethodVal {
			return fmt.Errorf("unsupported selection")
		}
		indices = append(indices, selection.Index()...)
		indirect = selection.Indirect()
	}
	symbolic := false
	encode := func(t types.Type) (string, error) {
		id, s, err := b.encode(t, fset, 0, map[types.Type]bool{})
		symbolic = symbolic || s
		return id, err
	}
	list := func(values []types.Type) ([]string, error) {
		out := []string{}
		for _, t := range values {
			id, err := encode(t)
			if err != nil {
				return nil, err
			}
			out = append(out, id)
		}
		return out, nil
	}
	fargs, err := list(functionArguments)
	if err != nil {
		return err
	}
	rargs, err := list(receiverArguments)
	if err != nil {
		return err
	}
	var receiverKey any = nil
	if receiver != nil {
		receiverKey, err = encode(receiver)
		if err != nil {
			return err
		}
	}
	params := []types.Type{}
	results := []types.Type{}
	for i := 0; i < effective.Params().Len(); i++ {
		params = append(params, effective.Params().At(i).Type())
	}
	for i := 0; i < effective.Results().Len(); i++ {
		results = append(results, effective.Results().At(i).Type())
	}
	pkeys, err := list(params)
	if err != nil {
		return err
	}
	rkeys, err := list(results)
	if err != nil {
		return err
	}
	bindings := []map[string]any{}
	originSignature := target.Origin().Type().(*types.Signature)
	bind := func(parameters *types.TypeParamList, arguments []types.Type) error {
		if parameters.Len() != len(arguments) {
			return fmt.Errorf("instance environment arity differs")
		}
		for i := 0; i < parameters.Len(); i++ {
			parameter, _, err := b.encode(parameters.At(i), fset, 0, map[types.Type]bool{})
			if err != nil {
				return err
			}
			argument, err := encode(arguments[i])
			if err != nil {
				return err
			}
			bindings = append(bindings, map[string]any{"parameter": parameter, "argument": argument})
		}
		return nil
	}
	if err := bind(originSignature.TypeParams(), functionArguments); err != nil {
		return err
	}
	if err := bind(originSignature.RecvTypeParams(), receiverArguments); err != nil {
		return err
	}
	instance := map[string]any{"origin": fact.Target, "bindings": bindings, "functionTypeArguments": fargs, "receiverTypeArguments": rargs, "signature": map[string]any{"receiver": receiverKey, "parameters": pkeys, "results": rkeys, "variadic": effective.Variadic()}, "symbolic": symbolic}
	key := instantiationKey(instance)
	b.instances[key] = instance
	b.memberships = append(b.memberships, map[string]any{"owner": fact.Owner, "path": path, "fileDigest": fileDigest, "startOffset": fset.PositionFor(call.Pos(), false).Offset, "endOffset": fset.PositionFor(call.End(), false).Offset, "designatorStartOffset": fset.PositionFor(call.Fun.Pos(), false).Offset, "designatorEndOffset": fset.PositionFor(call.Fun.End(), false).Offset, "instance": key, "dispatchKind": kind, "selectionIndex": indices, "receiverIndirect": indirect})
	return nil
}

func receiverFieldDeclaration(root string, owner types.Type, index int, field *types.Var, fset *token.FileSet, result *facts) (map[string]any, error) {
	if field.Pkg() == nil || !field.Embedded() {
		return nil, fmt.Errorf("receiver field identity unavailable")
	}
	position := fset.PositionFor(field.Pos(), false)
	filename := filepath.Clean(position.Filename)
	if result.receiverSelectedFiles[filename] != field.Pkg().Path() {
		return nil, fmt.Errorf("receiver field source not selected")
	}
	cached := result.receiverFieldFiles[filename]
	if cached == nil {
		body, err := os.ReadFile(filename)
		if err != nil || len(body) > 4*1024*1024 {
			return nil, fmt.Errorf("receiver field source unavailable or bounded")
		}
		parserSet := token.NewFileSet()
		parsed, err := parser.ParseFile(parserSet, filename, body, parser.SkipObjectResolution)
		if err != nil {
			return nil, err
		}
		relative, err := filepath.Rel(root, filename)
		if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
			return nil, fmt.Errorf("receiver field outside source grant")
		}
		cached = &receiverFieldSourceFile{parsed, parserSet, filepath.ToSlash(relative), evaluationDigest(body)}
		result.receiverFieldFiles[filename] = cached
	}
	if existing, ok := result.SourceDigests[cached.path]; ok && existing != cached.digest {
		return nil, fmt.Errorf("receiver field source changed")
	}
	return evaluationReceiverFieldDeclaration(owner, index, field, fset, cached)
}
func buildReceiverAdjustment(root string, expression ast.Expr, selection *types.Selection, signature *types.Signature, info *types.Info, fset *token.FileSet, result *facts) (*evaluationReceiverAdjustment, error) {
	return evaluationBuildReceiverAdjustment(expression, selection, signature, info, func(typ types.Type) (string, error) {
		key, _, err := result.instantiations.encode(typ, fset, 0, map[types.Type]bool{})
		return key, err
	}, func(owner types.Type, index int, field *types.Var) (map[string]any, error) {
		return receiverFieldDeclaration(root, owner, index, field, fset, result)
	})
}
