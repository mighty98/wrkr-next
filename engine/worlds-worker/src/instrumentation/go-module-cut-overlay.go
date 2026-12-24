// Command go-module-cut-overlay installs the module cuts of a Worlds
// module world into a Go program through `go build -overlay`, without
// touching the repository's files.
//
// For every admitted cut it type-checks the importer's package and finds the
// calls on the cut's anchored lines: a call of the package-level function
// specifier.exportName, or a call of one of the cut's operations on a value
// whose static type is the named type specifier.exportName. Each such call is
// rewritten, in an overlay copy of the importer, to a generated wrapper added
// to the target package, which answers from the world's control port through
// the guest control runtime (package worlds_module_controls, added to the
// main module). The wrapper has the target's exact signature, spelled in the
// target package, so no type is guessed. Any other call of a cut symbol in
// the same importer is rewritten to an escape wrapper that counts the call
// and then calls the real code. A cut whose anchored line holds no such call,
// whose package does not type-check, or whose symbol is generic, is refused
// with the reason; it is never installed approximately. Line numbers of
// rewritten files are unchanged.
//
// Usage (in the module directory):
//
//	go-module-cut-overlay <repository root> <cuts.json> <controls.go> <entry file> <output dir> [<overlay.json to merge>]
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/build"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

const controlsPackage = "worlds_module_controls"

type anchor struct {
	Path      string `json:"path"`
	StartLine int    `json:"startLine"`
	EndLine   int    `json:"endLine"`
}

type cut struct {
	CandidateID string   `json:"candidateId"`
	ControlID   string   `json:"controlId"`
	Operations  []string `json:"operations"`
	Coordinate  struct {
		Importer   string `json:"importer"`
		Specifier  string `json:"specifier"`
		ExportName string `json:"exportName"`
	} `json:"coordinate"`
	Anchors []anchor `json:"anchors"`
}

type edit struct {
	start, end int
	text       string
}

type wrapper struct {
	name, source string
}

type target struct {
	pkg      *types.Package
	dir      string
	wrappers map[string]wrapper
	imports  map[string]string // path -> alias
}

var (
	fset       = token.NewFileSet()
	modulePath string
	targets    = map[string]*target{}
	installed  = map[string]int{}
	refused    = map[string]string{}
)

func main() {
	if len(os.Args) != 6 && len(os.Args) != 7 {
		fail(fmt.Errorf("usage: go-module-cut-overlay <repository root> <cuts.json> <controls.go> <entry file> <output dir> [<overlay.json>]"))
	}
	root, cutsFile, controlsFile, entryFile, output := os.Args[1], os.Args[2], os.Args[3], os.Args[4], os.Args[5]
	// Type-checking reads every imported package from source. The standard
	// library's cgo files need a C toolchain the build image may not have; the
	// pure Go files declare the same API, so the checker reads those.
	build.Default.CgoEnabled = false
	var cuts []cut
	data, err := os.ReadFile(cutsFile)
	fail(err)
	fail(json.Unmarshal(data, &cuts))
	moduleDir, err := os.Getwd()
	fail(err)
	// The go command reads overlay keys as real paths.
	moduleDir, err = filepath.EvalSymlinks(moduleDir)
	fail(err)
	root, err = filepath.EvalSymlinks(root)
	fail(err)
	modulePath = goModulePath(moduleDir)
	fail(os.MkdirAll(output, 0o755))
	replace := map[string]string{}
	if len(os.Args) == 7 {
		merged, err := os.ReadFile(os.Args[6])
		fail(err)
		var other struct{ Replace map[string]string }
		fail(json.Unmarshal(merged, &other))
		for from, to := range other.Replace {
			replace[from] = to
		}
	}

	byImporter := map[string][]cut{}
	for _, item := range cuts {
		byImporter[item.Coordinate.Importer] = append(byImporter[item.Coordinate.Importer], item)
	}
	importers := make([]string, 0, len(byImporter))
	for importer := range byImporter {
		importers = append(importers, importer)
	}
	sort.Strings(importers)
	rewritten := map[string][]byte{}
	for _, importer := range importers {
		file := filepath.Join(root, filepath.FromSlash(importer))
		source, edits, err := install(file, byImporter[importer])
		if err != nil {
			for _, item := range byImporter[importer] {
				refuse(item.CandidateID, err.Error())
			}
			continue
		}
		rewritten[file] = apply(source, edits)
	}

	// The controls package is always linked, so the guest reports every cut even when none was compiled.
	entry := filepath.Join(root, filepath.FromSlash(entryFile))
	entrySource, ok := rewritten[entry]
	if !ok {
		entrySource, err = os.ReadFile(entry)
		fail(err)
	}
	parsed, err := parser.ParseFile(token.NewFileSet(), entry, entrySource, parser.PackageClauseOnly)
	fail(err)
	entryEdit := edit{start: int(parsed.Name.End()) - 1, end: int(parsed.Name.End()) - 1, text: fmt.Sprintf("; import _ %q", modulePath+"/"+controlsPackage)}
	rewritten[entry] = apply(entrySource, []edit{entryEdit})

	index := 0
	paths := make([]string, 0, len(rewritten))
	for file := range rewritten {
		paths = append(paths, file)
	}
	sort.Strings(paths)
	for _, file := range paths {
		copied := filepath.Join(output, fmt.Sprintf("importer-%d-%s", index, filepath.Base(file)))
		index++
		fail(os.WriteFile(copied, rewritten[file], 0o644))
		replace[file] = copied
	}
	keys := make([]string, 0, len(targets))
	for key := range targets {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for number, key := range keys {
		item := targets[key]
		generated := filepath.Join(output, fmt.Sprintf("target-%d.go", number))
		fail(os.WriteFile(generated, []byte(item.render()), 0o644))
		replace[filepath.Join(item.dir, "zz_worlds_module_cuts.go")] = generated
	}
	controls, err := os.ReadFile(controlsFile)
	fail(err)
	controlsDir := filepath.Join(moduleDir, controlsPackage)
	fail(os.WriteFile(filepath.Join(output, "controls.go"), controls, 0o644))
	replace[filepath.Join(controlsDir, "controls.go")] = filepath.Join(output, "controls.go")
	fail(os.WriteFile(filepath.Join(output, "install.go"), []byte(installSource(cuts)), 0o644))
	replace[filepath.Join(controlsDir, "zz_install.go")] = filepath.Join(output, "install.go")

	overlay, err := json.Marshal(struct{ Replace map[string]string }{replace})
	fail(err)
	fail(os.WriteFile(filepath.Join(output, "overlay.json"), overlay, 0o644))
	manifest, err := json.MarshalIndent(struct {
		Kind      string            `json:"kind"`
		Installed map[string]int    `json:"installed"`
		Refused   map[string]string `json:"refused"`
	}{"WorldsGoModuleCutOverlay", installed, refused}, "", "  ")
	fail(err)
	fail(os.WriteFile(filepath.Join(output, "manifest.json"), manifest, 0o644))
	os.Stdout.Write(append(manifest, '\n'))
}

// install type-checks the importer's package and returns its source and the call-site edits for its cuts.
func install(file string, cuts []cut) ([]byte, []edit, error) {
	dir := filepath.Dir(file)
	context := build.Default
	listed, err := context.ImportDir(dir, 0)
	if err != nil {
		return nil, nil, fmt.Errorf("the importer's package cannot be loaded: %v", err)
	}
	if !contains(listed.GoFiles, filepath.Base(file)) {
		return nil, nil, fmt.Errorf("the importer is not compiled into its package for this build")
	}
	var files []*ast.File
	var importerFile *ast.File
	for _, name := range append(append([]string{}, listed.GoFiles...), listed.CgoFiles...) {
		parsed, err := parser.ParseFile(fset, filepath.Join(dir, name), nil, parser.ParseComments)
		if err != nil {
			return nil, nil, fmt.Errorf("the importer's package does not parse: %v", err)
		}
		if name == filepath.Base(file) {
			importerFile = parsed
		}
		files = append(files, parsed)
	}
	info := &types.Info{Uses: map[*ast.Ident]types.Object{}, Selections: map[*ast.SelectorExpr]*types.Selection{}, Types: map[ast.Expr]types.TypeAndValue{}, Implicits: map[ast.Node]types.Object{}}
	config := types.Config{Importer: importer.ForCompiler(fset, "source", nil), FakeImportC: true}
	if _, err := config.Check(listed.ImportPath, fset, files, info); err != nil {
		return nil, nil, fmt.Errorf("the importer's package does not type-check: %v", err)
	}
	source, err := os.ReadFile(file)
	if err != nil {
		return nil, nil, err
	}
	tokenFile := fset.File(importerFile.Pos())
	offset := func(pos token.Pos) int { return tokenFile.Offset(pos) }
	aliases := map[string]string{}
	for _, spec := range importerFile.Imports {
		path, _ := strconv.Unquote(spec.Path.Value)
		if spec.Name != nil && (spec.Name.Name == "_" || spec.Name.Name == ".") {
			continue
		}
		if spec.Name != nil {
			aliases[path] = spec.Name.Name
		} else if object, ok := info.Implicits[spec]; ok {
			aliases[path] = object.Name()
		}
	}
	var edits []edit
	added := map[string]string{}
	alias := func(path string) string {
		if name, ok := aliases[path]; ok {
			return name
		}
		if name, ok := added[path]; ok {
			return name
		}
		name := fmt.Sprintf("pwcut%d", len(added))
		added[path] = name
		return name
	}
	sites := map[string][]site{}
	matches := map[string]map[int]bool{}
	ast.Inspect(importerFile, func(node ast.Node) bool {
		call, ok := node.(*ast.CallExpr)
		if !ok {
			return true
		}
		selector, ok := ast.Unparen(call.Fun).(*ast.SelectorExpr)
		if !ok {
			return true
		}
		for _, item := range cuts {
			if selection, ok := info.Selections[selector]; ok {
				method, isFunc := selection.Obj().(*types.Func)
				if selection.Kind() != types.MethodVal || !isFunc || len(selection.Index()) != 1 || !contains(item.Operations, method.Name()) {
					continue
				}
				if named := namedOf(selection.Recv()); named == nil || named.Obj().Pkg() == nil || named.Obj().Pkg().Path() != item.Coordinate.Specifier || named.Obj().Name() != item.Coordinate.ExportName {
					continue
				}
				sites[item.CandidateID] = append(sites[item.CandidateID], site{call: call, receiver: selector.X, recvType: selection.Recv(), method: method})
			} else if function, ok := info.Uses[selector.Sel].(*types.Func); ok {
				signature := function.Type().(*types.Signature)
				if function.Pkg() == nil || function.Pkg().Path() != item.Coordinate.Specifier || function.Name() != item.Coordinate.ExportName || signature.Recv() != nil {
					continue
				}
				sites[item.CandidateID] = append(sites[item.CandidateID], site{call: call, function: function})
			}
		}
		return true
	})
	for _, item := range cuts {
		lines := map[int]bool{}
		for _, at := range item.Anchors {
			lines[at.StartLine] = true
		}
		matches[item.CandidateID] = map[int]bool{}
		reason := ""
		var accepted []site
		for _, found := range sites[item.CandidateID] {
			line := fset.Position(found.call.Pos()).Line
			signature := signatureOf(found)
			if signature.TypeParams().Len() > 0 || (found.method != nil && signature.RecvTypeParams().Len() > 0) {
				reason = fmt.Sprintf("the call on line %d is generic; generic calls are not rewritten", line)
				break
			}
			if lines[line] {
				matches[item.CandidateID][line] = true
			}
			accepted = append(accepted, found)
		}
		for line := range lines {
			if reason == "" && !matches[item.CandidateID][line] {
				reason = fmt.Sprintf("line %d of %s has no call of %s.%s that the type checker confirms", line, item.Coordinate.Importer, item.Coordinate.Specifier, item.Coordinate.ExportName)
			}
		}
		if reason != "" {
			refuse(item.CandidateID, reason)
			continue
		}
		count := 0
		for _, found := range accepted {
			line := fset.Position(found.call.Pos()).Line
			controlled := lines[line]
			pkg := found.functionPackage()
			owner := targetFor(pkg)
			name := owner.wrapperFor(item, found.function, found.method, found.recvType, controlled)
			prefix := alias(pkg.Path()) + "." + name
			if found.function != nil {
				fun := ast.Unparen(found.call.Fun)
				edits = append(edits, edit{start: offset(fun.Pos()), end: offset(fun.End()), text: prefix})
			} else {
				receiver := string(source[offset(found.receiver.Pos()):offset(found.receiver.End())])
				separator := ""
				if len(found.call.Args) > 0 {
					separator = ", "
				}
				edits = append(edits, edit{start: offset(found.call.Fun.Pos()), end: offset(found.call.Lparen) + 1, text: prefix + "(" + receiver + separator})
			}
			if controlled {
				count++
			}
		}
		installed[item.CandidateID] = count
	}
	if len(added) > 0 {
		paths := make([]string, 0, len(added))
		for path := range added {
			paths = append(paths, path)
		}
		sort.Strings(paths)
		text := ""
		for _, path := range paths {
			text += fmt.Sprintf("; import %s %q", added[path], path)
		}
		at := offset(importerFile.Name.End())
		edits = append(edits, edit{start: at, end: at, text: text})
	}
	return source, edits, nil
}

// site is one call of a cut symbol in an importer.
type site struct {
	call     *ast.CallExpr
	receiver ast.Expr
	recvType types.Type
	method   *types.Func
	function *types.Func
}

func (found site) functionPackage() *types.Package {
	if found.function != nil {
		return found.function.Pkg()
	}
	return found.method.Pkg()
}

func signatureOf(found site) *types.Signature {
	if found.function != nil {
		return found.function.Type().(*types.Signature)
	}
	return found.method.Type().(*types.Signature)
}

func targetFor(pkg *types.Package) *target {
	if existing, ok := targets[pkg.Path()]; ok {
		return existing
	}
	output, err := exec.Command("go", "list", "-f", "{{.Dir}}", pkg.Path()).Output()
	fail(err)
	created := &target{pkg: pkg, dir: strings.TrimSpace(string(output)), wrappers: map[string]wrapper{}, imports: map[string]string{}}
	targets[pkg.Path()] = created
	return created
}

// wrapperFor returns the name of the wrapper (controlled or escape) for one call shape, generating it once.
func (t *target) wrapperFor(item cut, function, method *types.Func, recvType types.Type, controlled bool) string {
	var signature *types.Signature
	member := item.Coordinate.ExportName
	if function != nil {
		signature = function.Type().(*types.Signature)
	} else {
		signature = method.Type().(*types.Signature)
		member = method.Name()
	}
	recv := ""
	if method != nil {
		recv = types.TypeString(recvType, t.qualifier)
	}
	kind := "Escape"
	if controlled {
		kind = "Cut"
	}
	hash := sha256.Sum256([]byte(item.CandidateID + "\x00" + member + "\x00" + recv))
	name := fmt.Sprintf("Worlds%s_%s_%s", kind, member, hex.EncodeToString(hash[:6]))
	if _, ok := t.wrappers[name]; ok {
		return name
	}
	var params, args, forward []string
	if method != nil {
		params = append(params, "recv "+recv)
	}
	for index := 0; index < signature.Params().Len(); index++ {
		param := signature.Params().At(index)
		typeText := types.TypeString(param.Type(), t.qualifier)
		if signature.Variadic() && index == signature.Params().Len()-1 {
			typeText = "..." + types.TypeString(param.Type().(*types.Slice).Elem(), t.qualifier)
			forward = append(forward, fmt.Sprintf("p%d...", index))
		} else {
			forward = append(forward, fmt.Sprintf("p%d", index))
		}
		params = append(params, fmt.Sprintf("p%d %s", index, typeText))
		args = append(args, fmt.Sprintf("p%d", index))
	}
	var results, targetsText []string
	errorLast := false
	for index := 0; index < signature.Results().Len(); index++ {
		result := signature.Results().At(index)
		results = append(results, fmt.Sprintf("r%d %s", index, types.TypeString(result.Type(), t.qualifier)))
		if index == signature.Results().Len()-1 && types.Identical(result.Type(), types.Universe.Lookup("error").Type()) {
			errorLast = true
			continue
		}
		targetsText = append(targetsText, fmt.Sprintf("&r%d", index))
	}
	var body strings.Builder
	if controlled {
		destination := "nil"
		if len(targetsText) == 1 {
			destination = targetsText[0]
		} else if len(targetsText) > 1 {
			destination = "[]any{" + strings.Join(targetsText, ", ") + "}"
		}
		if method != nil {
			body.WriteString("\t_ = recv\n")
		}
		fmt.Fprintf(&body, "\tif err := pwcontrols.CallInto(%q, %q, []any{%s}, %s); err != nil {\n", item.ControlID, member, strings.Join(args, ", "), destination)
		if errorLast {
			fmt.Fprintf(&body, "\t\tr%d = err\n", signature.Results().Len()-1)
		} else {
			body.WriteString("\t\tpanic(err)\n")
		}
		body.WriteString("\t}\n\treturn\n")
	} else {
		fmt.Fprintf(&body, "\tpwcontrols.Escaped(%q)\n", item.CandidateID)
		call := ""
		if method != nil {
			call = fmt.Sprintf("recv.%s(%s)", method.Name(), strings.Join(forward, ", "))
		} else {
			call = fmt.Sprintf("%s(%s)", function.Name(), strings.Join(forward, ", "))
		}
		if len(results) > 0 {
			body.WriteString("\treturn " + call + "\n")
		} else {
			body.WriteString("\t" + call + "\n\treturn\n")
		}
	}
	resultText := ""
	if len(results) > 0 {
		resultText = " (" + strings.Join(results, ", ") + ")"
	}
	t.wrappers[name] = wrapper{name: name, source: fmt.Sprintf("// %s %s.%s\nfunc %s(%s)%s {\n%s}\n", kind, item.Coordinate.ExportName, member, name, strings.Join(params, ", "), resultText, body.String())}
	return name
}

func (t *target) qualifier(pkg *types.Package) string {
	if pkg.Path() == t.pkg.Path() {
		return ""
	}
	if alias, ok := t.imports[pkg.Path()]; ok {
		return alias
	}
	alias := fmt.Sprintf("pwimport%d", len(t.imports))
	t.imports[pkg.Path()] = alias
	return alias
}

func (t *target) render() string {
	names := make([]string, 0, len(t.wrappers))
	for name := range t.wrappers {
		names = append(names, name)
	}
	sort.Strings(names)
	var functions strings.Builder
	for _, name := range names {
		functions.WriteString("\n" + t.wrappers[name].source)
	}
	var imports strings.Builder
	fmt.Fprintf(&imports, "import pwcontrols %q\n", modulePath+"/"+controlsPackage)
	paths := make([]string, 0, len(t.imports))
	for path := range t.imports {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	for _, path := range paths {
		fmt.Fprintf(&imports, "import %s %q\n", t.imports[path], path)
	}
	return fmt.Sprintf("// Code generated by Worlds for a module world. DO NOT EDIT.\n\npackage %s\n\n%s%s", t.pkg.Name(), imports.String(), functions.String())
}

func installSource(cuts []cut) string {
	var body strings.Builder
	ids := make([]string, 0, len(cuts))
	for _, item := range cuts {
		ids = append(ids, item.CandidateID)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if reason, ok := refused[id]; ok {
			fmt.Fprintf(&body, "\tRefused(%q, %q)\n", id, reason)
		} else if count := installed[id]; count > 0 {
			fmt.Fprintf(&body, "\tInstalled(%q, %d, %q)\n", id, count, "call-site-rewrite")
		} else {
			fmt.Fprintf(&body, "\tRefused(%q, %q)\n", id, "no anchored call site was compiled")
		}
	}
	return "// Code generated by Worlds for a module world. DO NOT EDIT.\n\npackage worldscontrols\n\nfunc init() {\n" + body.String() + "}\n"
}

func refuse(id, reason string) {
	if _, ok := refused[id]; !ok {
		refused[id] = reason
	}
	delete(installed, id)
}

func namedOf(value types.Type) *types.Named {
	if pointer, ok := value.(*types.Pointer); ok {
		value = pointer.Elem()
	}
	named, _ := value.(*types.Named)
	return named
}

func apply(source []byte, edits []edit) []byte {
	sort.SliceStable(edits, func(i, j int) bool { return edits[i].start > edits[j].start })
	out := append([]byte{}, source...)
	for _, item := range edits {
		if bytes.Count([]byte(item.text), []byte("\n")) != bytes.Count(out[item.start:item.end], []byte("\n")) {
			fail(fmt.Errorf("an edit would move line numbers"))
		}
		out = append(append(append([]byte{}, out[:item.start]...), item.text...), out[item.end:]...)
	}
	return out
}

func goModulePath(dir string) string {
	data, err := os.ReadFile(filepath.Join(dir, "go.mod"))
	fail(err)
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && fields[0] == "module" {
			return strings.Trim(fields[1], `"`)
		}
	}
	fail(fmt.Errorf("go.mod declares no module path"))
	return ""
}

func contains(values []string, value string) bool {
	for _, item := range values {
		if item == value {
			return true
		}
	}
	return false
}

func fail(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "go-module-cut-overlay:", err)
		os.Exit(1)
	}
}
