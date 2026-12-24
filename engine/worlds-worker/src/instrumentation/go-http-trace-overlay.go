// This build-time helper uses the selected toolchain's parser and package list.
// It changes only the disposable build copy, never the admitted repository.
// Standard-library instrumentation stays in a toolchain-bound overlay.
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
)

type edit struct {
	offset int
	text   string
}
type coordinate struct {
	Path         string            `json:"path"`
	Symbol       string            `json:"symbol"`
	Line         int               `json:"line"`
	SourceDigest string            `json:"sourceDigest"`
	Logical      logicalCoordinate `json:"logical"`
}
type logicalCoordinate struct {
	Path string `json:"path"`
	Line int    `json:"line"`
}
type sourceSegment struct {
	PhysicalStartLine int    `json:"physicalStartLine"`
	PhysicalEndLine   int    `json:"physicalEndLine"`
	LogicalPath       string `json:"logicalPath"`
	LogicalStartLine  int    `json:"logicalStartLine"`
}
type mappedSource struct {
	Path           string           `json:"path"`
	SourceDigest   string           `json:"sourceDigest"`
	RuntimePackage string           `json:"runtimePackage"`
	Segments       []sourceSegment  `json:"segments"`
	Functions      []mappedFunction `json:"functions"`
}
type mappedFunction struct {
	Name      string `json:"name"`
	StartLine int    `json:"startLine"`
	EndLine   int    `json:"endLine"`
}
type listedPackage struct {
	Dir        string
	ImportPath string
	Name       string
	GoFiles    []string
	CgoFiles   []string
}

var replacements = map[string]string{}
var catalog = map[string]coordinate{}
var sourceMappings = []mappedSource{}

// Runtime symbol package prefixes use the selected compiler's Go linker
// spelling. Directive filenames remain opaque metadata, never read paths.
func runtimePackagePrefix(path string) string {
	slash := strings.LastIndex(path, "/")
	var result strings.Builder
	for i := 0; i < len(path); i++ {
		c := path[i]
		if c <= ' ' || c == '.' && i > slash || c == '%' || c == '"' || c >= 0x7f {
			fmt.Fprintf(&result, "%%%02x", c)
		} else {
			result.WriteByte(c)
		}
	}
	return result.String()
}

type directiveFilename struct {
	Offset int
	Name   string
}

// go/parser resolves relative directive filenames against the source directory
// for historical compatibility; cmd/compile retains the literal directive
// spelling. Read that spelling from this parsed source, never from a basename
// heuristic. Empty filename with an explicit column inherits the prior name.
func runtimeDirectiveFilenames(fset *token.FileSet, f *ast.File) []directiveFilename {
	file := fset.File(f.Pos())
	result := []directiveFilename{{0, file.Name()}}
	for _, group := range f.Comments {
		for _, comment := range group.List {
			text := comment.Text
			next := file.Offset(comment.End())
			if strings.HasPrefix(text, "//line ") {
				position := fset.PositionFor(comment.Pos(), false)
				if position.Column != 1 || position.Line >= file.LineCount() {
					continue
				}
				next = file.Offset(file.LineStart(position.Line + 1))
				text = strings.TrimSuffix(text[7:], "\r")
			} else if strings.HasPrefix(text, "/*line ") {
				text = strings.TrimSuffix(text[7:], "*/")
			} else {
				continue
			}
			last := strings.LastIndex(text, ":")
			if last < 0 {
				continue
			}
			if _, err := strconv.ParseUint(text[last+1:], 10, 32); err != nil {
				continue
			}
			name := text[:last]
			column := false
			prior := strings.LastIndex(name, ":")
			if prior >= 0 {
				if _, err := strconv.ParseUint(name[prior+1:], 10, 32); err == nil {
					name = name[:prior]
					column = true
				}
			}
			if name == "" && column {
				name = result[len(result)-1].Name
			}
			result = append(result, directiveFilename{next, name})
		}
	}
	return result
}

func runtimeFilename(directives []directiveFilename, offset int) string {
	index := sort.Search(len(directives), func(i int) bool { return directives[i].Offset > offset })
	return directives[index-1].Name
}

func mapSource(fset *token.FileSet, f *ast.File, path, digest, runtimePackage string, directives []directiveFilename) mappedSource {
	file := fset.File(f.Pos())
	points := map[int]bool{}
	for line := 1; line <= file.LineCount(); line++ {
		points[file.Offset(file.LineStart(line))] = true
	}
	// Block directives can switch logical files/lines in the middle of a
	// physical line. Keep each possible mapping; a PC without columns cannot
	// distinguish multiple physical candidates and must remain ambiguous.
	for _, group := range f.Comments {
		for _, comment := range group.List {
			if strings.HasPrefix(comment.Text, "/*line ") {
				offset := file.Offset(comment.End())
				if offset < file.Size() {
					points[offset] = true
				}
			}
		}
	}
	ordered := make([]int, 0, len(points))
	for offset := range points {
		ordered = append(ordered, offset)
	}
	sort.Ints(ordered)
	result := mappedSource{Path: path, SourceDigest: digest, RuntimePackage: runtimePackage, Segments: []sourceSegment{}, Functions: []mappedFunction{}}
	for _, declaration := range f.Decls {
		fn, ok := declaration.(*ast.FuncDecl)
		if !ok || fn.Body == nil || fn.Name.Name == "init" {
			continue
		}
		name := fn.Name.Name
		if fn.Recv != nil {
			if len(fn.Recv.List) != 1 {
				continue
			}
			receiver := fn.Recv.List[0].Type
			pointer := false
			if star, ok := receiver.(*ast.StarExpr); ok {
				pointer = true
				receiver = star.X
			}
			// Instantiations share this declaration's physical body. Keep the
			// receiver and method identity while omitting only type arguments.
			switch indexed := receiver.(type) {
			case *ast.IndexExpr:
				receiver = indexed.X
			case *ast.IndexListExpr:
				receiver = indexed.X
			}
			id, ok := receiver.(*ast.Ident)
			if !ok {
				continue
			}
			if pointer {
				name = "(*" + id.Name + ")." + name
			} else {
				name = id.Name + "." + name
			}
		}
		result.Functions = append(result.Functions, mappedFunction{runtimePackage + "." + name, fset.PositionFor(fn.Body.Lbrace, false).Line, fset.PositionFor(fn.Body.Rbrace, false).Line})
	}
	for _, offset := range ordered {
		pos := file.Pos(offset)
		physical, logical := fset.PositionFor(pos, false), fset.PositionFor(pos, true)
		logical.Filename = runtimeFilename(directives, offset)
		if len(result.Segments) > 0 {
			prior := &result.Segments[len(result.Segments)-1]
			if prior.LogicalPath == logical.Filename && prior.LogicalStartLine+physical.Line-prior.PhysicalStartLine == logical.Line {
				if physical.Line == prior.PhysicalEndLine {
					continue
				}
				if physical.Line == prior.PhysicalEndLine+1 {
					prior.PhysicalEndLine = physical.Line
					continue
				}
			}
		}
		result.Segments = append(result.Segments, sourceSegment{physical.Line, physical.Line, logical.Filename, logical.Line})
	}
	return result
}

func fail(err error) {
	if err != nil {
		panic(err)
	}
}

// Always use a fresh name, even when the package is already imported: an
// existing import can be shadowed by a function parameter or receiver.
func alias(f *ast.File, fallback string) string {
	names := map[string]bool{}
	ast.Inspect(f, func(n ast.Node) bool {
		if id, ok := n.(*ast.Ident); ok {
			names[id.Name] = true
		}
		return true
	})
	name := fallback
	for i := 1; names[name]; i++ {
		name = fallback + strconv.Itoa(i)
	}
	return name
}

func instrument(root, file, output string, server bool, runtimePackage string) {
	body, err := os.ReadFile(file)
	fail(err)
	rel, err := filepath.Rel(root, file)
	fail(err)
	sourceHash := sha256.Sum256(body)
	sourceDigest := "sha256:" + hex.EncodeToString(sourceHash[:])
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, file, body, parser.ParseComments)
	fail(err)
	directives := runtimeDirectiveFilenames(fset, f)
	if !server {
		sourceMappings = append(sourceMappings, mapSource(fset, f, filepath.ToSlash(rel), sourceDigest, runtimePackage, directives))
	}
	traceName := alias(f, "pwTraceInstrumentation")
	contextName := alias(f, "pwContextInstrumentation")
	osName := alias(f, "pwOSInstrumentation")
	edits := []edit{}
	matched := 0
	insert := func(block *ast.BlockStmt, symbol string) {
		rel, err := filepath.Rel(root, file)
		fail(err)
		position := fset.PositionFor(block.Lbrace, false)
		logical := fset.PositionFor(block.Lbrace, true)
		logical.Filename = runtimeFilename(directives, position.Offset)
		coord := coordinate{filepath.ToSlash(rel), symbol, position.Line, sourceDigest, logicalCoordinate{logical.Filename, logical.Line}}
		hash := sha256.Sum256([]byte(coord.Path + ":" + strconv.Itoa(position.Offset)))
		id := hex.EncodeToString(hash[:])
		catalog[id] = coord
		edits = append(edits, edit{position.Offset + 1, traceName + ".Log(" + contextName + ".Background(), \"pw.source\", " + strconv.Quote(id) + ");"})
	}
	ast.Inspect(f, func(n ast.Node) bool {
		switch fn := n.(type) {
		case *ast.FuncDecl:
			if fn.Body == nil {
				return true
			}
			if server {
				if fn.Name.Name != "ServeHTTP" || fn.Recv == nil || len(fn.Recv.List) != 1 {
					return false
				}
				receiver, ok := fn.Recv.List[0].Type.(*ast.Ident)
				if !ok || receiver.Name != "serverHandler" {
					return false
				}
				if len(fn.Type.Params.List) != 2 || len(fn.Type.Params.List[1].Names) != 1 {
					panic("unsupported HTTP dispatcher signature")
				}
				pointer, ok := fn.Type.Params.List[1].Type.(*ast.StarExpr)
				if !ok {
					panic("unsupported HTTP request type")
				}
				typeName, ok := pointer.X.(*ast.Ident)
				if !ok || typeName.Name != "Request" {
					panic("unsupported HTTP request type")
				}
				request := fn.Type.Params.List[1].Names[0].Name
				args := request + ".Context(), %s, " + request + ".Header.Get(\"Traceparent\")"
				// Publish the inflight marker before application code can flush its
				// response. Remove it only after the dispatcher end event is logged.
				// The snapshot client waits for these markers; client EOF alone is
				// not evidence that the handler and its deferred work completed.
				marker := alias(f, "pwRequestMarker")
				text := traceName + ".Log(" + fmt.Sprintf(args, "\"pw.request.begin\"") + ");"
				text += marker + ":=func() string {if !" + traceName + ".IsEnabled() || len(" + request + ".Header.Get(\"Traceparent\"))!=55{return \"\"};f,e:=" + osName + ".CreateTemp(\"/tmp/pw-go-coverage\",\"active-\");if e!=nil{" + traceName + ".Log(" + fmt.Sprintf(args, "\"pw.request.error\"") + ");return \"\"};if e=f.Close();e!=nil{" + traceName + ".Log(" + fmt.Sprintf(args, "\"pw.request.error\"") + ")};return f.Name()}();"
				text += "defer func(){" + traceName + ".Log(" + fmt.Sprintf(args, "\"pw.request.end\"") + ");if " + marker + "!=\"\"{if e:=" + osName + ".Remove(" + marker + ");e!=nil{" + traceName + ".Log(" + fmt.Sprintf(args, "\"pw.request.error\"") + ")}}}();"
				edits = append(edits, edit{fset.Position(fn.Body.Lbrace).Offset + 1, text})
				matched++
				return false
			}
			name := fn.Name.Name
			if fn.Recv != nil {
				start := fset.Position(fn.Recv.List[0].Type.Pos()).Offset
				end := fset.Position(fn.Recv.List[0].Type.End()).Offset
				name = string(body[start:end]) + "." + name
			}
			insert(fn.Body, name)
		case *ast.FuncLit:
			if !server {
				position := fset.PositionFor(fn.Pos(), false)
				insert(fn.Body, fmt.Sprintf("func@%d:%d", position.Line, position.Column))
			}
		}
		return true
	})
	if server && matched != 1 {
		panic("HTTP dispatcher was not resolved uniquely")
	}
	if len(edits) == 0 {
		return
	}
	imports := ""
	{
		imports += ";import " + traceName + " \"runtime/trace\""
	}
	if server {
		imports += ";import " + osName + " \"os\""
	}
	if !server {
		imports += ";import " + contextName + " \"context\""
	}
	if imports != "" {
		edits = append(edits, edit{fset.Position(f.Name.End()).Offset, imports})
	}
	sort.Slice(edits, func(i, j int) bool { return edits[i].offset > edits[j].offset })
	for _, e := range edits {
		body = append(append(append([]byte{}, body[:e.offset]...), []byte(e.text)...), body[e.offset:]...)
	}
	hash := sha256.Sum256([]byte(file))
	dest := filepath.Join(output, hex.EncodeToString(hash[:])+".go")
	fail(os.WriteFile(dest, body, 0600))
	if server {
		replacements[file] = dest
	} else {
		// Go toolchains with the coverage/overlay bug (golang/go#73802)
		// read original paths in the coverage pass. Instrument the isolated
		// build copy explicitly, preserving original paths and line numbers.
		actual, err := filepath.EvalSymlinks(file)
		fail(err)
		if actual != file || !strings.HasPrefix(actual, root+string(filepath.Separator)) {
			panic("instrumentation source escapes the disposable build root")
		}
		fail(os.WriteFile(file, body, 0600))
	}
}

func main() {
	if len(os.Args) != 4 {
		panic("expected repository root, main package, output directory")
	}
	root, err := filepath.Abs(os.Args[1])
	fail(err)
	output, err := filepath.Abs(os.Args[3])
	fail(err)
	fail(os.MkdirAll(output, 0700))
	command := exec.Command("go", "list", "-deps", "-json", os.Args[2])
	command.Stderr = os.Stderr
	pipe, err := command.StdoutPipe()
	fail(err)
	fail(command.Start())
	decoder := json.NewDecoder(pipe)
	files := map[string]string{}
	for {
		var p listedPackage
		err := decoder.Decode(&p)
		if err == io.EOF {
			break
		}
		fail(err)
		rel, err := filepath.Rel(root, p.Dir)
		fail(err)
		if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			continue
		}
		for _, name := range append(p.GoFiles, p.CgoFiles...) {
			if name == "zz_worlds_coverage.go" || name == "zz_worlds_trace.go" {
				continue
			}
			prefix := p.ImportPath
			if p.Name == "main" {
				prefix = "main"
			}
			files[filepath.Join(p.Dir, name)] = runtimePackagePrefix(prefix)
		}
	}
	fail(command.Wait())
	ordered := []string{}
	for file := range files {
		ordered = append(ordered, file)
	}
	sort.Strings(ordered)
	for _, file := range ordered {
		instrument(root, file, output, false, files[file])
	}
	instrument(root, filepath.Join(runtime.GOROOT(), "src", "net", "http", "server.go"), output, true, "net/http")
	data, err := json.Marshal(struct{ Replace map[string]string }{replacements})
	fail(err)
	fail(os.WriteFile(filepath.Join(output, "overlay.json"), data, 0600))
	data, err = json.Marshal(struct {
		Kind              string                 `json:"kind"`
		Version           int                    `json:"version"`
		SourceCoordinates map[string]interface{} `json:"sourceCoordinates"`
		Entries           map[string]coordinate  `json:"entries"`
		Files             []mappedSource         `json:"files"`
	}{"GoTraceSourceCatalog", 2, map[string]interface{}{"kind": "GoSourceCoordinates", "version": 1, "scope": "physical-file-utf8-v1"}, catalog, sourceMappings})
	fail(err)
	if len(data) > 8*1024*1024 {
		panic("Go source mapping catalog exceeds 8 MiB")
	}
	fail(os.WriteFile(filepath.Join(output, "catalog.json"), data, 0600))
}
