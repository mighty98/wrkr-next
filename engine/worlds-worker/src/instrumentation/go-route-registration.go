// Source-attested Go HTTP registration candidates. This collector never grants
// route completeness or causal authority; dynamic routing and middleware stay
// explicit until a runtime observation verifies them.
package main

import (
	"context"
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
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

type sourceFile struct {
	path   string
	file   *ast.File
	digest string
}

type location struct {
	Path   string `json:"path"`
	Line   int    `json:"line"`
	Column int    `json:"column"`
	Digest string `json:"sourceDigest"`
}

type handler struct {
	Kind     string    `json:"kind"`
	Location *location `json:"location,omitempty"`
	Factory  *location `json:"factory,omitempty"`
	Type     string    `json:"checkedType,omitempty"`
	Reason   string    `json:"reason,omitempty"`
}

type receiverBinding struct {
	Type          string `json:"type"`
	MethodPackage string `json:"methodPackage"`
	Method        string `json:"method"`
}

type middlewareCandidate struct {
	Method   string           `json:"method"`
	Site     location         `json:"site"`
	Receiver *receiverBinding `json:"checkedReceiver,omitempty"`
	Handler  handler          `json:"handler"`
}

type registration struct {
	Method      string                `json:"method"`
	Pattern     string                `json:"pattern"`
	PatternKind string                `json:"patternKind"`
	Site        location              `json:"site"`
	Receiver    *receiverBinding      `json:"checkedReceiver,omitempty"`
	Handler     handler               `json:"handler"`
	Middleware  []middlewareCandidate `json:"chainedMiddlewareCandidates,omitempty"`
	Unknowns    []string              `json:"unknowns"`
}

func git(repo string, args ...string) []byte {
	command := exec.Command("git", append([]string{"-C", repo}, args...)...)
	output, err := command.Output()
	if err != nil {
		panic(fmt.Errorf("pinned Git source unavailable: %w", err))
	}
	return output
}

func hash(bytes []byte) string {
	sum := sha256.Sum256(bytes)
	return "sha256:" + hex.EncodeToString(sum[:])
}

func name(expr ast.Expr) string {
	switch value := expr.(type) {
	case *ast.Ident:
		return value.Name
	case *ast.SelectorExpr:
		return value.Sel.Name
	}
	return ""
}

func position(fset *token.FileSet, file sourceFile, pos token.Pos) location {
	point := fset.PositionFor(pos, false)
	return location{file.path, point.Line, point.Column, file.digest}
}

func closureFactory(fset *token.FileSet, files []sourceFile, pkg, symbol string) handler {
	var matches []struct {
		file sourceFile
		decl *ast.FuncDecl
	}
	for _, file := range files {
		if file.file.Name.Name != pkg {
			continue
		}
		for _, declaration := range file.file.Decls {
			fn, ok := declaration.(*ast.FuncDecl)
			if ok && fn.Recv == nil && fn.Name.Name == symbol && fn.Body != nil {
				matches = append(matches, struct {
					file sourceFile
					decl *ast.FuncDecl
				}{file, fn})
			}
		}
	}
	if len(matches) != 1 {
		return handler{Kind: "unresolved", Reason: "factory-declaration-not-unique"}
	}
	factory := position(fset, matches[0].file, matches[0].decl.Pos())
	var literals []*ast.FuncLit
	returnCount := 0
	ast.Inspect(matches[0].decl.Body, func(node ast.Node) bool {
		if _, nested := node.(*ast.FuncLit); nested {
			return false
		}
		if result, ok := node.(*ast.ReturnStmt); ok {
			returnCount++
			if len(result.Results) == 1 {
				if literal, ok := result.Results[0].(*ast.FuncLit); ok {
					literals = append(literals, literal)
				}
			}
		}
		return true
	})
	if returnCount != 1 || len(literals) != 1 {
		return handler{Kind: "unresolved", Factory: &factory, Reason: "factory-return-closure-not-unique"}
	}
	closure := position(fset, matches[0].file, literals[0].Pos())
	return handler{Kind: "closure-candidate", Location: &closure, Factory: &factory}
}

func classifyHandler(fset *token.FileSet, files []sourceFile, file sourceFile, expr ast.Expr) handler {
	switch value := expr.(type) {
	case *ast.Ident:
		return handler{Kind: "named-candidate", Reason: value.Name}
	case *ast.FuncLit:
		location := position(fset, file, value.Pos())
		return handler{Kind: "closure-candidate", Location: &location}
	case *ast.CallExpr:
		if id, ok := value.Fun.(*ast.Ident); ok {
			return closureFactory(fset, files, file.file.Name.Name, id.Name)
		}
	}
	return handler{Kind: "unresolved", Reason: "computed-handler-expression"}
}

type listedPackage struct {
	Dir, ImportPath, Export string
	GoFiles                 []string
	Module                  *struct{ GoVersion string }
}

// Type evidence is optional. It is accepted only when the checked-out tree is
// exactly the requested commit and clean, so go list cannot silently typecheck
// a different application revision. Dependencies may still be unavailable;
// that leaves the source candidate rather than inventing a typed binding.
func checkedTypes(repo, commit, dir string, files []sourceFile, fset *token.FileSet) (*types.Info, string) {
	if strings.TrimSpace(string(git(repo, "rev-parse", "HEAD"))) != commit || len(strings.TrimSpace(string(git(repo, "status", "--porcelain", "--untracked-files=all")))) != 0 {
		return nil, "checked-out-tree-differs-from-pinned-commit"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "go", "list", "-deps", "-export", "-json", "."+string(filepath.Separator)+dir)
	if dir == "" {
		command.Args[len(command.Args)-1] = "."
	}
	command.Dir = repo
	command.Env = append(os.Environ(), "GOPROXY=off", "GOTOOLCHAIN=local")
	output, err := command.Output()
	if err != nil {
		return nil, "compiler-export-unavailable"
	}
	decoder := json.NewDecoder(strings.NewReader(string(output)))
	exports := map[string]string{}
	var selected listedPackage
	for {
		var item listedPackage
		if err := decoder.Decode(&item); err == io.EOF {
			break
		} else if err != nil {
			return nil, "compiler-export-invalid"
		}
		if item.Export != "" {
			exports[item.ImportPath] = item.Export
		}
		if filepath.Clean(item.Dir) == filepath.Clean(filepath.Join(repo, dir)) {
			selected = item
		}
	}
	if selected.ImportPath == "" {
		return nil, "selected-package-unavailable"
	}
	byName := map[string]sourceFile{}
	for _, file := range files {
		byName[path.Base(file.path)] = file
	}
	parsed := []*ast.File{}
	for _, name := range selected.GoFiles {
		file, ok := byName[name]
		if !ok {
			return nil, "selected-source-not-pinned"
		}
		body, err := os.ReadFile(filepath.Join(repo, dir, name))
		if err != nil || hash(body) != file.digest {
			return nil, "selected-source-digest-mismatch"
		}
		parsed = append(parsed, file.file)
	}
	info := &types.Info{Types: map[ast.Expr]types.TypeAndValue{}, Defs: map[*ast.Ident]types.Object{}, Uses: map[*ast.Ident]types.Object{}, Selections: map[*ast.SelectorExpr]*types.Selection{}, Instances: map[*ast.Ident]types.Instance{}}
	reader := importer.ForCompiler(fset, "gc", func(importPath string) (io.ReadCloser, error) {
		file := exports[importPath]
		if file == "" {
			return nil, fmt.Errorf("export missing for %s", importPath)
		}
		return os.Open(file)
	})
	config := types.Config{Importer: reader}
	if selected.Module != nil && selected.Module.GoVersion != "" {
		config.GoVersion = "go" + selected.Module.GoVersion
	}
	if _, err := config.Check(selected.ImportPath, fset, parsed, info); err != nil {
		return nil, "selected-package-typecheck-failed"
	}
	return info, "checked-selected-package"
}

func checkedType(info *types.Info, expression ast.Expr) string {
	if info == nil || info.TypeOf(expression) == nil {
		return ""
	}
	value := types.TypeString(info.TypeOf(expression), func(pkg *types.Package) string { return pkg.Path() })
	if len(value) > 512 {
		return ""
	}
	return value
}

func checkedReceiver(info *types.Info, expression ast.Expr) *receiverBinding {
	if info == nil {
		return nil
	}
	selector, ok := expression.(*ast.SelectorExpr)
	if !ok {
		return nil
	}
	method, ok := info.Uses[selector.Sel].(*types.Func)
	if !ok || method.Pkg() == nil {
		return nil
	}
	typ := checkedType(info, selector.X)
	if typ == "" {
		return nil
	}
	return &receiverBinding{Type: typ, MethodPackage: method.Pkg().Path(), Method: method.Name()}
}

func main() {
	if len(os.Args) != 4 {
		panic("expected REPOSITORY COMMIT DIRECTORY")
	}
	repo, revision, dir := os.Args[1], os.Args[2], os.Args[3]
	if dir == "." {
		dir = ""
	}
	if strings.HasPrefix(dir, "/") || path.Clean(dir) != dir || dir == ".." || strings.HasPrefix(dir, "../") {
		panic("unsafe source directory")
	}
	commit := strings.TrimSpace(string(git(repo, "rev-parse", "--verify", revision+"^{commit}")))
	if commit != revision || len(commit) != 40 && len(commit) != 64 {
		panic("exact immutable commit required")
	}
	tree := strings.TrimSpace(string(git(repo, "rev-parse", commit+"^{tree}")))
	fset := token.NewFileSet()
	files := []sourceFile{}
	for _, filename := range strings.Split(string(git(repo, "ls-tree", "-r", "--name-only", commit, "--", dir)), "\n") {
		if filename == "" || path.Dir(filename) != dir && !(dir == "" && !strings.Contains(filename, "/")) || !strings.HasSuffix(filename, ".go") || strings.HasSuffix(filename, "_test.go") {
			continue
		}
		if len(files) >= 128 {
			panic("Go package source count exceeds bound")
		}
		body := git(repo, "show", commit+":"+filename)
		if len(body) > 1<<20 {
			panic("Go source file exceeds bound")
		}
		parsed, err := parser.ParseFile(fset, filename, body, parser.SkipObjectResolution)
		if err != nil {
			panic(err)
		}
		files = append(files, sourceFile{filename, parsed, hash(body)})
	}
	if len(files) == 0 {
		panic("no pinned Go package sources")
	}
	info, typecheckStatus := checkedTypes(repo, commit, dir, files, fset)
	registrations := []registration{}
	for _, file := range files {
		parents := map[ast.Node]ast.Node{}
		stack := []ast.Node{}
		ast.Inspect(file.file, func(node ast.Node) bool {
			if node == nil {
				stack = stack[:len(stack)-1]
				return true
			}
			if len(stack) > 0 {
				parents[node] = stack[len(stack)-1]
			}
			stack = append(stack, node)
			return true
		})
		ast.Inspect(file.file, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok || len(call.Args) < 2 {
				return true
			}
			method := name(call.Fun)
			if method != "GET" && method != "POST" && method != "PUT" && method != "PATCH" && method != "DELETE" && method != "Get" && method != "Post" && method != "Put" && method != "Patch" && method != "Delete" && method != "Handle" && method != "HandleFunc" {
				return true
			}
			literal, ok := call.Args[0].(*ast.BasicLit)
			if !ok || literal.Kind != token.STRING {
				return true
			}
			pattern, err := strconv.Unquote(literal.Value)
			if err != nil || !strings.HasPrefix(pattern, "/") || len(pattern) > 512 {
				return true
			}
			kind := "literal"
			if strings.ContainsAny(pattern, "*{}:") {
				kind = "wildcard-or-parameterized"
			}
			entry := registration{Method: method, Pattern: pattern, PatternKind: kind, Site: position(fset, file, call.Pos()), Receiver: checkedReceiver(info, call.Fun), Handler: classifyHandler(fset, files, file, call.Args[1]), Unknowns: []string{"route-prefix-unverified", "route-precedence-unverified", "middleware-chain-unverified", "runtime-reachability-unverified"}}
			if entry.Receiver == nil {
				entry.Unknowns = append(entry.Unknowns, "receiver-type-unverified")
			}
			entry.Handler.Type = checkedType(info, call.Args[1])
			for current := ast.Node(call); current != nil; {
				selector, ok := parents[current].(*ast.SelectorExpr)
				if !ok || selector.X != current {
					break
				}
				chained, ok := parents[selector].(*ast.CallExpr)
				if !ok || chained.Fun != selector {
					break
				}
				if selector.Sel.Name == "Bind" || selector.Sel.Name == "BindFunc" {
					for _, argument := range chained.Args {
						candidate := classifyHandler(fset, files, file, argument)
						candidate.Type = checkedType(info, argument)
						entry.Middleware = append(entry.Middleware, middlewareCandidate{selector.Sel.Name, position(fset, file, chained.Pos()), checkedReceiver(info, selector), candidate})
					}
				}
				current = chained
			}
			if kind != "literal" {
				entry.Unknowns = append(entry.Unknowns, "wildcard-matching-unverified")
			}
			if entry.Handler.Kind == "unresolved" || entry.Handler.Kind == "named-candidate" {
				entry.Unknowns = append(entry.Unknowns, "handler-body-unverified")
			}
			registrations = append(registrations, entry)
			return true
		})
	}
	sort.Slice(registrations, func(i, j int) bool {
		a, b := registrations[i], registrations[j]
		if a.Site.Path != b.Site.Path {
			return a.Site.Path < b.Site.Path
		}
		if a.Site.Line != b.Site.Line {
			return a.Site.Line < b.Site.Line
		}
		return a.Site.Column < b.Site.Column
	})
	if len(registrations) > 4096 {
		panic("Go route registration count exceeds bound")
	}
	output := struct {
		Kind          string         `json:"kind"`
		Version       int            `json:"version"`
		Commit        string         `json:"commit"`
		Tree          string         `json:"tree"`
		Directory     string         `json:"directory"`
		GoCompiler    string         `json:"goCompiler"`
		Typecheck     string         `json:"typecheck"`
		Completeness  string         `json:"completeness"`
		Registrations []registration `json:"registrations"`
	}{"GoRouteRegistrationWitness", 2, commit, tree, dir, runtime.Version(), typecheckStatus, "source-candidates-only", registrations}
	if err := json.NewEncoder(os.Stdout).Encode(output); err != nil {
		panic(err)
	}
}
