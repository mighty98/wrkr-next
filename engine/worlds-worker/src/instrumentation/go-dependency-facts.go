// Bind the selected Go dependency sources to the compiler/build configuration.
// Optional restricted function effects preserve all remaining causal uncertainty.
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"unicode"
)

type listedModule struct {
	Path, Version, Sum, GoMod, GoVersion string
	Replace                              *listedModule
}
type listedPackage struct {
	ImportMap                                                                                                                    map[string]string
	Dir, ImportPath, Export, BuildID                                                                                             string
	Standard                                                                                                                     bool
	GoFiles, CgoFiles, SFiles, CFiles, CXXFiles, MFiles, HFiles, FFiles, SysoFiles, SwigFiles, SwigCXXFiles, EmbedFiles, Imports []string
	Module                                                                                                                       *listedModule
}
type moduleBinding struct {
	Path        string         `json:"path,omitempty"`
	Version     string         `json:"version,omitempty"`
	Sum         string         `json:"sum,omitempty"`
	GoModDigest string         `json:"goModDigest,omitempty"`
	Replacement *moduleBinding `json:"replacement,omitempty"`
	Local       *bool          `json:"local,omitempty"`
}
type sourceFile struct {
	Path   string `json:"path"`
	Digest string `json:"digest"`
	Kind   string `json:"kind"`
}
type packageBinding struct {
	ImportPath    string         `json:"importPath"`
	Origin        string         `json:"origin"`
	Module        *moduleBinding `json:"module,omitempty"`
	SourceDigest  string         `json:"sourceDigest"`
	Files         []sourceFile   `json:"files"`
	Imports       []string       `json:"imports"`
	Uncertainties []string       `json:"uncertainties"`
}

type selectedPackageArchive struct {
	ImportPath   string  `json:"importPath"`
	BuildID      string  `json:"buildId"`
	ExportDigest *string `json:"exportDigest"`
	Special      string  `json:"special,omitempty"`
}

// Native export archives bind the compiler's effective module language version,
// embedded data, assembly and other selected inputs, including repository-owned
// packages. Source-file inventories alone cannot establish this equivalence.
func bindSelectedArchive(p listedPackage) (selectedPackageArchive, string) {
	entry := selectedPackageArchive{ImportPath: p.ImportPath, BuildID: p.BuildID}
	if p.ImportPath == "unsafe" && p.Export == "" {
		entry.Special = "unsafe"
		return entry, ""
	}
	if p.Export == "" || p.BuildID == "" {
		return entry, "package-archive-unavailable:" + p.ImportPath
	}
	file, err := os.Open(p.Export)
	if err != nil {
		return entry, "package-archive-unreadable:" + p.ImportPath
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return entry, "package-archive-unreadable:" + p.ImportPath
	}
	value := "sha256:" + hex.EncodeToString(hash.Sum(nil))
	entry.ExportDigest = &value
	return entry, ""
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}
func digest(body []byte) string {
	sum := sha256.Sum256(body)
	return "sha256:" + hex.EncodeToString(sum[:])
}
func fileDigest(file string) string { body, err := os.ReadFile(file); must(err); return digest(body) }
func within(root, file string) bool {
	rel, err := filepath.Rel(root, file)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}
func bindModule(m *listedModule, replacement bool) *moduleBinding {
	if m == nil {
		return nil
	}
	result := &moduleBinding{Version: m.Version, Sum: m.Sum}
	// Local replacement paths can identify host directories. Source bytes and
	// go.mod identity, rather than host paths, provide the portable binding.
	if replacement {
		local := m.Version == ""
		result.Local = &local
	}
	if !replacement || m.Version != "" {
		result.Path = m.Path
	}
	if m.GoMod != "" {
		result.GoModDigest = fileDigest(m.GoMod)
	}
	if m.Replace != nil {
		result.Replacement = bindModule(m.Replace, true)
	}
	return result
}
func callbackParameters(fields *ast.FieldList) bool {
	if fields == nil {
		return false
	}
	for _, field := range fields.List {
		if _, ok := field.Type.(*ast.FuncType); ok {
			return true
		}
	}
	return false
}

type linkerStringTarget struct {
	Package  string `json:"package"`
	Variable string `json:"variable"`
}
type linkerStringAssignments struct {
	Kind        string               `json:"kind"`
	Version     int                  `json:"version"`
	FlagsDigest string               `json:"flagsDigest"`
	Targets     []linkerStringTarget `json:"targets"`
}

// Same whole-field quoting as Go's cmd/internal/quoted. No shell expansion.
func goQuotedFields(raw string) ([]string, bool) {
	if len(raw) > 65536 || strings.IndexByte(raw, 0) >= 0 {
		return nil, false
	}
	out := []string{}
	space := func(c byte) bool { return c == ' ' || c == '\t' || c == '\n' || c == '\r' }
	for len(raw) > 0 {
		for len(raw) > 0 && space(raw[0]) {
			raw = raw[1:]
		}
		if raw == "" {
			break
		}
		var field string
		if raw[0] == '\'' || raw[0] == '"' {
			quote := raw[0]
			raw = raw[1:]
			end := strings.IndexByte(raw, quote)
			if end < 0 {
				return nil, false
			}
			field, raw = raw[:end], raw[end+1:]
			if len(raw) > 0 && !space(raw[0]) {
				return nil, false
			}
		} else {
			end := 0
			for end < len(raw) && !space(raw[end]) {
				end++
			}
			field, raw = raw[:end], raw[end:]
		}
		out = append(out, field)
		if len(out) > 4096 {
			return nil, false
		}
	}
	return out, true
}

// String replacement changes linked startup state but not the selected source
// or archives. Export destinations, never raw replacement values; initialization
// authority must independently retain the affected-package frontier.
func classifiedGoFlags(raw string) ([]string, *linkerStringAssignments, bool) {
	flags := []string{}
	fields, ok := goQuotedFields(raw)
	if !ok {
		return flags, nil, false
	}
	targets := map[string]linkerStringTarget{}
	assignments := 0
	for _, field := range fields {
		if field == "-mod=readonly" || field == "--mod=readonly" {
			flags = append(flags, field)
			continue
		}
		// -p schedules concurrent compiler commands; it cannot change source,
		// archives, or the linked program. The owned build recipe uses this
		// bounded flag to fit small workers, so refusing it would incorrectly
		// discard an otherwise complete original-source build identity.
		if strings.HasPrefix(field, "-p=") {
			count, err := strconv.Atoi(strings.TrimPrefix(field, "-p="))
			if err != nil || count < 1 || count > 64 || field != "-p="+strconv.Itoa(count) {
				return flags, nil, false
			}
			flags = append(flags, field)
			continue
		}
		if !strings.HasPrefix(field, "-ldflags=") {
			return flags, nil, false
		}
		options, valid := goQuotedFields(strings.TrimPrefix(field, "-ldflags="))
		if !valid || len(options) == 0 {
			return flags, nil, false
		}
		for i := 0; i < len(options); i++ {
			option := options[i]
			var assignment string
			if option == "-X" {
				i++
				if i >= len(options) {
					return flags, nil, false
				}
				assignment = options[i]
			} else if strings.HasPrefix(option, "-X=") {
				assignment = strings.TrimPrefix(option, "-X=")
			} else {
				return flags, nil, false
			}
			eq := strings.IndexByte(assignment, '=')
			if eq < 1 || len(assignment) > 8192 {
				return flags, nil, false
			}
			target := assignment[:eq]
			dot := strings.LastIndexByte(target, '.')
			if dot < 1 || dot == len(target)-1 {
				return flags, nil, false
			}
			pkg, name := target[:dot], target[dot+1:]
			if len(pkg) > 2048 || len(name) > 256 || name == "_" || !token.IsIdentifier(name) || strings.IndexFunc(pkg, func(r rune) bool { return r <= 32 || r == 127 || unicode.IsSpace(r) || r == '=' }) >= 0 {
				return flags, nil, false
			}
			assignments++
			if assignments > 128 {
				return flags, nil, false
			}
			targets[pkg+"\x00"+name] = linkerStringTarget{pkg, name}
		}
	}
	if len(targets) == 0 {
		return flags, nil, true
	}
	ordered := make([]linkerStringTarget, 0, len(targets))
	for _, target := range targets {
		ordered = append(ordered, target)
	}
	sort.Slice(ordered, func(i, j int) bool {
		if ordered[i].Package != ordered[j].Package {
			return ordered[i].Package < ordered[j].Package
		}
		return ordered[i].Variable < ordered[j].Variable
	})
	return flags, &linkerStringAssignments{Kind: "GoLinkerStringAssignments", Version: 1, FlagsDigest: digest([]byte(raw)), Targets: ordered}, true
}

// Bind effective module/workspace manifests as well as selected exports. No
// absolute host path enters the receipt; absence of optional sum files is bound.
func moduleManifests(environment map[string]string) map[string]string {
	result := map[string]string{}
	for _, key := range []string{"GOMOD", "GOWORK"} {
		file := environment[key]
		if file == "" || file == "off" || file == os.DevNull {
			continue
		}
		result[key] = fileDigest(file)
		sumFile := file + ".sum"
		if key == "GOMOD" {
			sumFile = strings.TrimSuffix(file, ".mod") + ".sum"
		}
		body, err := os.ReadFile(sumFile)
		if os.IsNotExist(err) {
			result[key+"_SUM"] = "absent"
			continue
		}
		must(err)
		result[key+"_SUM"] = digest(body)
	}
	return result
}

// Match the compiler producer's original-source map before publishing any
// complete build authority. Selected archives bind excluded probes and cgo
// inputs, but those inputs must not be invented as compiler source mappings.
func requireSelectedRepositorySources(root string, listed []listedPackage, expected map[string]string) {
	selected := map[string]string{}
	for _, p := range listed {
		if !within(root, p.Dir) || len(p.CgoFiles) > 0 {
			continue
		}
		for _, name := range p.GoFiles {
			file := filepath.Join(p.Dir, name)
			if filepath.IsAbs(name) || !within(p.Dir, file) || !within(root, file) {
				panic("repository selected source escapes root")
			}
			if name == "zz_worlds_coverage.go" || name == "zz_worlds_trace.go" {
				continue
			}
			relative, err := filepath.Rel(root, file)
			must(err)
			selected[filepath.ToSlash(relative)] = fileDigest(file)
		}
	}
	if len(selected) != len(expected) {
		panic("selected repository source map differs from compiler facts")
	}
	for path, value := range selected {
		if expected[path] != value {
			panic("selected repository source differs from compiler facts")
		}
	}
}

// Optional adapter registration keeps legacy collector build modes usable.
var initializationCollector func([]listedPackage, []packageBinding, string, []byte, string, string, string, string, string, string)

func main() {
	if len(os.Args) != 5 && len(os.Args) != 7 && len(os.Args) != 10 && len(os.Args) != 12 && len(os.Args) != 13 && len(os.Args) != 14 {
		panic("expected repository root, main target, output file, recipe flags JSON, optional compiler facts and effects source")
	}
	if len(os.Args) >= 13 {
		raw, err := os.ReadFile(os.Args[12])
		must(err)
		evaluationPolicyDigest = evaluationDigest(raw)
	}
	if len(os.Args) == 14 {
		initializationDemand = readInitializationDemand(os.Args[13], os.Args[2])
	}
	root, err := filepath.Abs(os.Args[1])
	must(err)
	var recipeFlags []string
	must(json.Unmarshal([]byte(os.Args[4]), &recipeFlags))
	envCmd := exec.Command("go", "env", "-json", "GOOS", "GOARCH", "CGO_ENABLED", "GOEXPERIMENT", "GOFLAGS", "GOMOD", "GOWORK", "GOTOOLDIR", "GOAMD64", "GOARM", "GOARM64", "GOMIPS", "GOMIPS64", "GOPPC64", "GORISCV64", "CGO_CFLAGS", "CGO_CPPFLAGS", "CGO_CXXFLAGS", "CGO_FFLAGS", "CGO_LDFLAGS", "CC", "CXX", "PKG_CONFIG")
	envRaw, err := envCmd.Output()
	must(err)
	var environment map[string]string
	must(json.Unmarshal(envRaw, &environment))
	manifests := moduleManifests(environment)
	manifestRaw, err := json.Marshal(manifests)
	must(err)
	goBinary, err := exec.LookPath("go")
	must(err)
	toolchain := map[string]string{"go": fileDigest(goBinary), "compile": fileDigest(filepath.Join(environment["GOTOOLDIR"], "compile")), "link": fileDigest(filepath.Join(environment["GOTOOLDIR"], "link"))}
	command := exec.Command("go", "list", "-deps", "-export", "-json", os.Args[2])
	command.Stderr = os.Stderr
	pipe, err := command.StdoutPipe()
	must(err)
	must(command.Start())
	decoder := json.NewDecoder(pipe)
	configuration := map[string]string{}
	for key, value := range environment {
		if key != "GOTOOLDIR" && key != "GOMOD" && key != "GOWORK" {
			configuration[key] = value
		}
	}
	configurationRaw, err := json.Marshal(configuration)
	must(err)
	packages := []packageBinding{}
	listed := []listedPackage{}
	archives := []selectedPackageArchive{}
	unresolvedBuildInputs := []string{}
	// The known recipe transforms are Worlds-owned observation machinery.
	// These archives describe the original source build before that transform;
	// the execution receipt separately binds the resulting instrumented image.
	knownObservationFlags := []string{"-overlay=/tmp/pw-go-trace/overlay.json", "-cover", "-covermode=atomic"}
	if len(recipeFlags) != 0 && strings.Join(recipeFlags, "\x00") != strings.Join(knownObservationFlags, "\x00") {
		unresolvedBuildInputs = append(unresolvedBuildInputs, "unclassified-recipe-flags")
	}
	// Arbitrary flags (notably -overlay/-modfile) can change compiled input while
	// the source AST collector still reads the original paths. Do not upgrade it.
	goFlags, linkerAssignments, classified := classifiedGoFlags(environment["GOFLAGS"])
	if !classified {
		unresolvedBuildInputs = append(unresolvedBuildInputs, "unclassified-go-flags")
	}
	// Enabling cgo does not mean this selected build uses it. Bind the setting
	// above, but require native-link evidence only for actual selected cgo input.
	selectedCgo := false
	repositoryPackages := []string{}
	for {
		var p listedPackage
		err := decoder.Decode(&p)
		if err == io.EOF {
			break
		}
		must(err)
		if len(listed) >= 4096 {
			panic("selected compiler package inventory exceeds 4096 packages")
		}
		if len(p.CgoFiles) > 0 {
			selectedCgo = true
		}
		for _, imported := range p.Imports {
			if imported == "C" {
				selectedCgo = true
			}
		}
		listed = append(listed, p)
		archive, unresolved := bindSelectedArchive(p)
		archives = append(archives, archive)
		if unresolved != "" {
			unresolvedBuildInputs = append(unresolvedBuildInputs, unresolved)
		}
		if within(root, p.Dir) {
			repositoryPackages = append(repositoryPackages, p.ImportPath)
			continue
		}
		entry := packageBinding{ImportPath: p.ImportPath, Origin: "unversioned-external", Files: []sourceFile{}, Imports: append([]string{}, p.Imports...), Uncertainties: []string{"effects-not-analyzed"}}
		if p.Standard {
			entry.Origin = "standard-library"
		} else if p.Module != nil {
			entry.Origin = "module"
			entry.Module = bindModule(p.Module, false)
		}
		flags := map[string]bool{"effects-not-analyzed": true}
		for _, imp := range p.Imports {
			if imp == "reflect" {
				flags["reflection"] = true
			}
			if imp == "unsafe" {
				flags["unsafe"] = true
			}
			if imp == "C" {
				flags["native-code"] = true
			}
		}
		groups := []struct {
			kind  string
			names []string
		}{
			{"go", p.GoFiles}, {"cgo", p.CgoFiles}, {"assembly", p.SFiles},
			{"native", p.CFiles}, {"native", p.CXXFiles}, {"native", p.MFiles}, {"native", p.HFiles}, {"native", p.FFiles}, {"native", p.SysoFiles}, {"native", p.SwigFiles}, {"native", p.SwigCXXFiles}, {"embed", p.EmbedFiles},
		}
		seen := map[string]bool{}
		for _, group := range groups {
			for _, name := range group.names {
				file := filepath.Join(p.Dir, name)
				if filepath.IsAbs(name) || !within(p.Dir, file) {
					panic("dependency source escapes package directory")
				}
				if seen[name] {
					continue
				}
				seen[name] = true
				body, err := os.ReadFile(file)
				must(err)
				entry.Files = append(entry.Files, sourceFile{Path: filepath.ToSlash(name), Digest: digest(body), Kind: group.kind})
				if group.kind == "assembly" || group.kind == "native" || group.kind == "cgo" {
					flags["native-code"] = true
				}
				if group.kind == "go" || group.kind == "cgo" {
					parsed, err := parser.ParseFile(token.NewFileSet(), name, body, 0)
					must(err)
					ast.Inspect(parsed, func(node ast.Node) bool {
						switch declaration := node.(type) {
						case *ast.FuncDecl:
							if declaration.Body == nil {
								flags["native-code"] = true
							}
						case *ast.FuncType:
							if callbackParameters(declaration.Params) {
								flags["callback-parameters"] = true
							}
						}
						return true
					})
				}
			}
		}
		sort.Slice(entry.Files, func(i, j int) bool { return entry.Files[i].Path < entry.Files[j].Path })
		sort.Strings(entry.Imports)
		entry.Uncertainties = []string{}
		for reason := range flags {
			entry.Uncertainties = append(entry.Uncertainties, reason)
		}
		sort.Strings(entry.Uncertainties)
		var sourceBytes strings.Builder
		for _, file := range entry.Files {
			sourceBytes.WriteString(file.Kind + "\x00" + file.Path + "\x00" + file.Digest + "\n")
		}
		entry.SourceDigest = digest([]byte(sourceBytes.String()))
		packages = append(packages, entry)
	}
	must(command.Wait())
	if selectedCgo {
		unresolvedBuildInputs = append(unresolvedBuildInputs, "external-native-link-inputs")
	}
	manifestAfter, err := json.Marshal(moduleManifests(environment))
	must(err)
	if string(manifestRaw) != string(manifestAfter) {
		panic("selected module manifests changed during dependency capture")
	}
	sort.Slice(packages, func(i, j int) bool { return packages[i].ImportPath < packages[j].ImportPath })
	sort.Strings(repositoryPackages)
	sort.Slice(archives, func(i, j int) bool { return archives[i].ImportPath < archives[j].ImportPath })
	if linkerAssignments != nil {
		selected := map[string]bool{}
		for _, p := range listed {
			selected[p.ImportPath] = true
		}
		for _, target := range linkerAssignments.Targets {
			if !selected[target.Package] {
				unresolvedBuildInputs = append(unresolvedBuildInputs, "linker-string-target-package-unavailable:"+target.Package)
			}
		}
	}
	sort.Strings(unresolvedBuildInputs)
	selectedArchives := map[string]interface{}{
		"kind": "GoSelectedPackageArchives", "version": 1, "scope": "original-source-selected-package-archives-v1",
		"complete": len(unresolvedBuildInputs) == 0, "packages": archives, "unresolvedInputs": unresolvedBuildInputs,
	}
	result := map[string]interface{}{
		"kind": "GoDependencyInventory", "version": 1, "scope": "selected-build-dependencies", "causalCompleteness": false,
		"compiler": runtime.Version(), "target": os.Args[2],
		"build":    map[string]interface{}{"goos": environment["GOOS"], "goarch": environment["GOARCH"], "cgoEnabled": environment["CGO_ENABLED"], "goexperiment": environment["GOEXPERIMENT"], "goFlagsDigest": digest([]byte(environment["GOFLAGS"])), "classifiedGoFlags": goFlags, "moduleManifests": manifests, "recipeFlags": recipeFlags, "toolchain": toolchain, "configurationDigest": digest(configurationRaw)},
		"packages": packages, "repositoryPackages": repositoryPackages,
		"selectedPackageArchives": selectedArchives,
	}
	if linkerAssignments != nil {
		result["build"].(map[string]interface{})["linkerStringAssignments"] = linkerAssignments
	}
	buildInputs := map[string]interface{}{"compiler": result["compiler"], "target": result["target"], "build": result["build"], "repositoryPackages": repositoryPackages, "packages": packages, "selectedPackageArchives": selectedArchives}
	if len(os.Args) >= 7 {
		factsRaw, err := os.ReadFile(os.Args[5])
		must(err)
		var sourceFacts struct {
			Kind, Compiler, Target string
			SourceDigests          map[string]string
		}
		must(json.Unmarshal(factsRaw, &sourceFacts))
		if sourceFacts.Kind != "GoCompilerSourceFacts" || sourceFacts.Compiler != runtime.Version() || sourceFacts.Target != os.Args[2] || sourceFacts.SourceDigests == nil {
			panic("dependency build identity requires selected compiler repository source facts")
		}
		requireSelectedRepositorySources(root, listed, sourceFacts.SourceDigests)
		// The full repository source map binds private aliases and globals in
		// files outside an individual projected call path. Collector policy
		// and call classifications are intentionally excluded from this key.
		buildInputs["repositorySourceDigests"] = sourceFacts.SourceDigests
	}
	buildIdentity, err := json.Marshal(buildInputs)
	must(err)
	result["buildDigest"] = digest(buildIdentity)
	if len(unresolvedBuildInputs) == 0 && len(os.Args) >= 7 {
		result["buildIdentityScope"] = "complete-original-source-build-v2"
	}
	if os.Getenv("PW_GO_EVALUATION_DEMAND") != "" {
		sourceMap, _ := buildInputs["repositorySourceDigests"].(map[string]string)
		verifyGoEvaluationSummaryDemandBuild(runtime.Version(), os.Args[2], result["buildDigest"].(string), result["buildIdentityScope"] == "complete-original-source-build-v2", sourceMap)
	}
	var baselineAnalyzer *effectAnalyzer
	if len(os.Args) >= 7 {
		result["effects"], baselineAnalyzer = dependencyEffectsWithAnalyzer(listed, packages, os.Args[5], os.Args[6], environment["GOARCH"])
	}
	// Optional read forests consume only bytes left by the complete immutable
	// baseline inventory, never bytes reserved for package/build/effect receipts.
	if effects, ok := result["effects"].(map[string]interface{}); ok {
		if capability, ok := effects["evaluationProvenance"].(*evaluationFunctionCapability); ok {
			delete(effects, "evaluationProvenance")
			baseline, err := json.Marshal(result)
			must(err)
			if fitted := evaluationFitFunctions(capability, len(baseline)); fitted != nil {
				effects["evaluationProvenance"] = fitted
			}
		}
	}
	if baselineAnalyzer != nil && baselineAnalyzer.summaryDemand != nil {
		effects := result["effects"].(map[string]interface{})
		cap, _ := effects["evaluationProvenance"].(*evaluationFunctionCapability)
		baselineAnalyzer.summaryDemand.finish(cap)
	}
	body, err := json.Marshal(result)
	must(err)
	if len(body) > 8*1024*1024 {
		panic("dependency inventory exceeds 8 MiB")
	}
	must(os.WriteFile(os.Args[3], body, 0600))
	if len(os.Args) == 10 || len(os.Args) >= 12 {
		repositoryEffects(root, listed, packages, os.Args[5], body, baselineAnalyzer, os.Args[6], os.Args[8], os.Args[9], os.Args[7])
	}
	if len(os.Args) >= 12 {
		if initializationCollector == nil {
			panic("initialization adapter not compiled")
		}
		initializationCollector(listed, packages, os.Args[5], body, os.Args[7], os.Args[6], os.Args[9], os.Args[11], os.Args[10], environment["GOARCH"])
	}
	fmt.Fprintf(os.Stderr, "bound %d dependency packages (%d bytes)\n", len(packages), len(body))
}
