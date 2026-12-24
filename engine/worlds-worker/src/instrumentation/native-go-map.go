// Operator-owned compiler artifact reader. This program never executes target bytes.
package main

import (
	"bytes"
	"crypto/sha256"
	"debug/elf"
	"debug/gosym"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"os"
	"sort"
	"strings"
)

type sourceInput struct {
	Path         string `json:"path"`
	File         string `json:"file"`
	CompiledPath string `json:"compiledPath"`
	Package      string `json:"package"`
	Digest       string `json:"digest"`
}
type mappingInput struct {
	Executable string        `json:"executable"`
	Sources    []sourceInput `json:"sources"`
}
type functionMap struct {
	Symbol       string `json:"symbol"`
	Path         string `json:"path"`
	SourceDigest string `json:"sourceDigest"`
	StartLine    int    `json:"startLine"`
	EndLine      int    `json:"endLine"`
	ByteStart    int    `json:"byteStart"`
	ByteEnd      int    `json:"byteEnd"`
	EntryPC      string `json:"entryPC"`
	FileOffset   string `json:"fileOffset"`
}
type declaration struct {
	source                                 sourceInput
	symbol                                 string
	startLine, endLine, byteStart, byteEnd int
}

func fail(message string)    { fmt.Fprintln(os.Stderr, message); os.Exit(1) }
func digest(b []byte) string { h := sha256.Sum256(b); return "sha256:" + hex.EncodeToString(h[:]) }
func boundedRead(path string, maximum int64) ([]byte, error) {
	if path == "-" {
		b, e := io.ReadAll(io.LimitReader(os.Stdin, maximum+1))
		if e != nil || int64(len(b)) > maximum {
			return nil, fmt.Errorf("bounded stdin exceeded")
		}
		return b, nil
	}
	f, e := os.Open(path)
	if e != nil {
		return nil, e
	}
	defer f.Close()
	b, e := io.ReadAll(io.LimitReader(f, maximum+1))
	if e != nil || int64(len(b)) > maximum {
		return nil, fmt.Errorf("bounded input exceeded")
	}
	return b, nil
}
func strictJSON(raw []byte, value any) error {
	scan := json.NewDecoder(bytes.NewReader(raw))
	depth := 0
	var walk func() error
	walk = func() error {
		depth++
		defer func() { depth-- }()
		if depth > 32 {
			return fmt.Errorf("JSON nesting exceeded")
		}
		token, e := scan.Token()
		if e != nil {
			return e
		}
		d, ok := token.(json.Delim)
		if !ok {
			return nil
		}
		switch d {
		case '{':
			seen := map[string]bool{}
			for scan.More() {
				k, e := scan.Token()
				if e != nil {
					return e
				}
				key, ok := k.(string)
				if !ok || seen[key] {
					return fmt.Errorf("duplicate JSON key")
				}
				seen[key] = true
				if e = walk(); e != nil {
					return e
				}
			}
		case '[':
			for scan.More() {
				if e = walk(); e != nil {
					return e
				}
			}
		default:
			return fmt.Errorf("invalid JSON structure")
		}
		_, e = scan.Token()
		return e
	}
	if e := walk(); e != nil {
		return e
	}
	if _, e := scan.Token(); e != io.EOF {
		return fmt.Errorf("trailing JSON value")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	return decoder.Decode(value)
}
func main() {
	if len(os.Args) != 2 {
		fail("exact compiler mapping manifest required")
	}
	raw, err := boundedRead(os.Args[1], 1024*1024)
	if err != nil || len(raw) > 1024*1024 {
		fail("mapping manifest unavailable or excessive")
	}
	var input mappingInput
	if strictJSON(raw, &input) != nil || len(input.Sources) == 0 || len(input.Sources) > 256 {
		fail("invalid source mapping manifest")
	}
	executableBytes, err := boundedRead(input.Executable, 128*1024*1024)
	if err != nil || len(executableBytes) > 128*1024*1024 {
		fail("executable unavailable or excessive")
	}
	executable, err := elf.NewFile(bytes.NewReader(executableBytes))
	if err != nil {
		fail("ELF required")
	}
	defer executable.Close()
	if executable.Type != elf.ET_EXEC || (executable.Machine != elf.EM_AARCH64 && executable.Machine != elf.EM_X86_64) || executable.Class != elf.ELFCLASS64 {
		fail("static native 64-bit ET_EXEC required")
	}
	for _, p := range executable.Progs {
		if p.Type == elf.PT_INTERP || p.Flags&elf.PF_X != 0 && p.Flags&elf.PF_W != 0 {
			fail("dynamic or writable executable mapping refused")
		}
	}
	for _, s := range executable.Sections {
		if s.Flags&elf.SHF_EXECINSTR != 0 && s.Flags&elf.SHF_WRITE != 0 {
			fail("writable executable section refused")
		}
	}
	table := executable.Section(".gopclntab")
	text := executable.Section(".text")
	if table == nil || text == nil || table.Size > 64*1024*1024 {
		fail("Go compiler PC table required")
	}
	pcln, err := table.Data()
	if err != nil || len(pcln) > 64*1024*1024 {
		fail("Go PC table unavailable")
	}
	symbols, err := gosym.NewTable(nil, gosym.NewLineTable(pcln, text.Addr))
	if err != nil {
		fail("Go PC table invalid")
	}
	declarations := map[string]declaration{}
	seenFiles := map[string]bool{}
	sourceBytes := 0
	for _, s := range input.Sources {
		if s.CompiledPath == "" || s.Package == "" || s.Path == "" || strings.HasPrefix(s.Path, "/") || strings.Contains(s.Path, "\\") || seenFiles[s.CompiledPath] {
			fail("ambiguous source coordinate")
		}
		for _, part := range strings.Split(s.Path, "/") {
			if part == "" || part == "." || part == ".." {
				fail("unsafe source coordinate")
			}
		}
		seenFiles[s.CompiledPath] = true
		b, e := boundedRead(s.File, 1024*1024)
		sourceBytes += len(b)
		if e != nil || len(b) > 1024*1024 || sourceBytes > 16*1024*1024 || digest(b) != s.Digest {
			fail("compiler source bytes differ")
		}
		files := token.NewFileSet()
		tree, e := parser.ParseFile(files, s.CompiledPath, b, parser.AllErrors|parser.ParseComments)
		if e != nil {
			fail("source declaration parsing failed")
		}
		for _, group := range tree.Comments {
			for _, comment := range group.List {
				text := comment.Text
				for _, prefix := range []string{"//line ", "//line\t", "/*line ", "/*line\t", "//go:linkname ", "//go:linkname\t"} {
					if strings.HasPrefix(text, prefix) {
						fail("logical source remapping and linker aliases require separate authority")
					}
				}
			}
		}
		for _, node := range tree.Decls {
			fn, ok := node.(*ast.FuncDecl)
			if !ok || fn.Body == nil {
				continue
			}
			name := s.Package + "."
			if fn.Recv != nil {
				if len(fn.Recv.List) != 1 {
					continue
				}
				switch receiver := fn.Recv.List[0].Type.(type) {
				case *ast.Ident:
					name += receiver.Name + "."
				case *ast.StarExpr:
					ident, ok := receiver.X.(*ast.Ident)
					if !ok {
						continue
					}
					name += "(*" + ident.Name + ")."
				default:
					continue
				}
			}
			name += fn.Name.Name
			key := s.CompiledPath + "\x00" + name
			if _, exists := declarations[key]; exists {
				fail("duplicate callable identity")
			}
			start, end := files.PositionFor(fn.Pos(), false), files.PositionFor(fn.End(), false)
			declarations[key] = declaration{s, name, start.Line, end.Line, start.Offset, end.Offset}
		}
	}
	rows := []functionMap{}
	for _, fn := range symbols.Funcs {
		file, line, _ := symbols.PCToLine(fn.Entry)
		decl, ok := declarations[file+"\x00"+fn.Name]
		if !ok || line < decl.startLine || line > decl.endLine {
			continue
		}
		var offset uint64
		matched := 0
		for _, p := range executable.Progs {
			if p.Type == elf.PT_LOAD && p.Flags&elf.PF_X != 0 && fn.Entry >= p.Vaddr && fn.Entry-p.Vaddr < p.Filesz {
				offset = p.Off + fn.Entry - p.Vaddr
				matched++
			}
		}
		if matched != 1 || offset >= uint64(len(executableBytes)) {
			fail("entry PC has no unique executable file mapping")
		}
		rows = append(rows, functionMap{decl.symbol, decl.source.Path, decl.source.Digest, decl.startLine, decl.endLine, decl.byteStart, decl.byteEnd, fmt.Sprintf("0x%x", fn.Entry), fmt.Sprintf("0x%x", offset)})
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].Symbol < rows[j].Symbol })
	if len(rows) == 0 || len(rows) > 256 {
		fail("no bounded named native callable entries")
	}
	arch := "arm64"
	if executable.Machine == elf.EM_X86_64 {
		arch = "amd64"
	}
	json.NewEncoder(os.Stdout).Encode(map[string]any{"kind": "WorldsGoNativeEntryMap", "version": 1, "architecture": arch, "executableDigest": digest(executableBytes), "executableBytes": len(executableBytes), "functions": rows, "declaredFunctions": len(declarations), "mappedFunctions": len(rows), "scope": "named-function-entry-only", "limitations": []string{"inlined-or-eliminated-functions-unobserved", "not-line-or-branch-coverage", "compiler-map-requires-operator-build-provenance"}})
}
