// Record every repository input the selected Go build read or could read, so a
// later source tree can prove it presents the same compiler inputs. Anything
// this collector cannot bound is named as unresolved; it never guesses absence.
// usage: go run go-build-inputs.go <root> <target> <out>
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strings"
)

type listedPackage struct {
	Dir, ImportPath                                                                              string
	Standard                                                                                     bool
	GoFiles, CgoFiles, CFiles, CXXFiles, MFiles, HFiles, FFiles, SFiles, SwigFiles, SwigCXXFiles []string
	SysoFiles, EmbedFiles, EmbedPatterns, IgnoredGoFiles, IgnoredOtherFiles, Imports             []string
	Error                                                                                        *struct{ Err string }
	DepsErrors                                                                                   []struct{ Err string }
}
type fileInput struct {
	Path   string `json:"path"`
	Digest string `json:"digest"`
}
type selection struct {
	Directory string   `json:"directory"`
	Selector  string   `json:"selector"`
	Recursive bool     `json:"recursive"`
	Entries   []string `json:"entries"`
}
type tree struct {
	Directory string      `json:"directory"`
	Entries   []fileInput `json:"entries"`
}

const maxInputs = 65536

var root string
var files = map[string]string{}
var unresolved = map[string]bool{}
var selections = map[string]selection{}
var trees = map[string]tree{}

func must(err error) {
	if err != nil {
		panic(err)
	}
}
func digest(body []byte) string {
	sum := sha256.Sum256(body)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// Worlds writes these fixed names into the build context itself; an owner
// file with the same name fails the selected build before any facts exist.
func reserved(name string) bool {
	return name == ".git" || strings.HasPrefix(name, "zz_worlds_") || strings.HasPrefix(name, ".worlds")
}
func relative(file string) (string, bool) {
	rel, err := filepath.Rel(root, file)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", false
	}
	return filepath.ToSlash(rel), true
}

// Go's own file selection by name. Leading "_"/"." names, test files and
// constraint-excluded files stay included: a later edit can make them build.
var goSourceExtensions = map[string]bool{".go": true, ".c": true, ".cc": true, ".cxx": true, ".cpp": true, ".m": true, ".h": true, ".hh": true, ".hpp": true, ".hxx": true, ".f": true, ".F": true, ".for": true, ".f90": true, ".s": true, ".S": true, ".sx": true, ".swig": true, ".swigcxx": true, ".syso": true}
var goBoundaryNames = map[string]bool{"go.mod": true, "go.sum": true, "go.work": true, "go.work.sum": true, "vendor": true, ".gitattributes": true}

func goBuildSelected(name string) bool {
	return goBoundaryNames[name] || goSourceExtensions[path.Ext(name)]
}
func containerRecipe(name string) bool {
	return name == "Dockerfile" || name == "Containerfile" || name == ".dockerignore" || strings.HasPrefix(name, "Dockerfile.") || strings.HasPrefix(name, "Containerfile.") || strings.HasSuffix(name, ".Dockerfile") || strings.HasSuffix(name, ".dockerfile")
}

func addFile(file string) {
	rel, ok := relative(file)
	if !ok {
		unresolved["input-outside-repository"] = true
		return
	}
	info, err := os.Lstat(file)
	if os.IsNotExist(err) {
		return
	}
	must(err)
	if !info.Mode().IsRegular() {
		unresolved["non-regular-input:"+rel] = true
		return
	}
	body, err := os.ReadFile(file)
	must(err)
	files[rel] = digest(body)
}

func selectDirectory(directory, selector string, recursive bool, selected func(string) bool) {
	rel, ok := relative(directory)
	if !ok {
		unresolved["selection-outside-repository"] = true
		return
	}
	entries, visited := []string{}, 0
	var walk func(string, string)
	walk = func(dir, prefix string) {
		items, err := os.ReadDir(dir)
		must(err)
		if visited += len(items); visited > 4*maxInputs {
			panic("build input selection exceeds its bound")
		}
		for _, item := range items {
			if reserved(item.Name()) {
				continue
			}
			name := prefix + item.Name()
			if item.Type()&os.ModeSymlink != 0 {
				unresolved["symlink:"+path.Join(rel, name)] = true
				continue
			}
			if selected(item.Name()) {
				entries = append(entries, name)
			}
			if recursive && item.IsDir() {
				walk(filepath.Join(dir, item.Name()), name+"/")
			}
		}
	}
	walk(directory, "")
	sort.Strings(entries)
	selections[selector+"\x00"+rel] = selection{Directory: rel, Selector: selector, Recursive: recursive, Entries: entries}
}

// A complete recursive content listing: any added, removed or changed file
// below it is a changed input, whatever pattern selected the directory.
func addTree(directory string) {
	rel, ok := relative(directory)
	if !ok {
		unresolved["tree-outside-repository"] = true
		return
	}
	entries := []fileInput{}
	must(filepath.WalkDir(directory, func(file string, item os.DirEntry, err error) error {
		must(err)
		if file != directory && reserved(item.Name()) {
			if item.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		name, _ := relative(file)
		if item.Type()&os.ModeSymlink != 0 {
			unresolved["symlink:"+name] = true
			return nil
		}
		if item.IsDir() {
			return nil
		}
		if !item.Type().IsRegular() {
			unresolved["non-regular-input:"+name] = true
			return nil
		}
		below, _ := filepath.Rel(directory, file)
		body, err := os.ReadFile(file)
		must(err)
		entries = append(entries, fileInput{Path: filepath.ToSlash(below), Digest: digest(body)})
		if len(entries) > maxInputs {
			panic("build input tree exceeds its bound")
		}
		return nil
	}))
	sort.Slice(entries, func(i, j int) bool { return entries[i].Path < entries[j].Path })
	trees[rel] = tree{Directory: rel, Entries: entries}
}

// The static directory part of an embed pattern bounds every file it can
// match. A pattern whose first element is a wildcard roots at its package.
func embedRoot(dir, pattern string) string {
	pattern = strings.TrimPrefix(pattern, "all:")
	parts := []string{}
	for _, part := range strings.Split(pattern, "/") {
		if strings.ContainsAny(part, "*?[\\") {
			break
		}
		parts = append(parts, part)
	}
	return filepath.Join(append([]string{dir}, parts...)...)
}

// The record is optional evidence. A collector failure leaves a record that
// nothing can inherit; it never fails the build that carries it.
func main() {
	defer func() {
		if failure := recover(); failure != nil {
			raw, _ := json.Marshal(map[string]interface{}{"kind": "GoBuildInputCollection", "version": 1, "target": os.Args[2], "files": []fileInput{}, "selections": []selection{}, "trees": []tree{}, "unresolved": []string{"collector-failure"}})
			must(os.WriteFile(os.Args[3], raw, 0o444))
		}
	}()
	collect()
}

func collect() {
	var err error
	root, err = filepath.Abs(os.Args[1])
	must(err)
	command := exec.Command("go", "list", "-e", "-deps", "-json", "--", os.Args[2])
	command.Dir = root
	command.Stderr = os.Stderr
	pipe, err := command.StdoutPipe()
	must(err)
	must(command.Start())
	decoder := json.NewDecoder(pipe)
	directories := map[string]bool{root: true}
	for decoder.More() {
		var p listedPackage
		must(decoder.Decode(&p))
		if p.Error != nil || len(p.DepsErrors) > 0 {
			unresolved["package-list-error"] = true
		}
		if p.Standard || p.Dir == "" {
			continue
		}
		if _, ok := relative(p.Dir); !ok {
			continue // Module and toolchain packages are bound by the dependency inventory.
		}
		// cgo directives can name headers and libraries anywhere on the host.
		if len(p.CgoFiles) > 0 {
			unresolved["cgo:"+p.ImportPath] = true
		}
		for _, imported := range p.Imports {
			if imported == "C" {
				unresolved["cgo:"+p.ImportPath] = true
			}
		}
		for _, group := range [][]string{p.GoFiles, p.CgoFiles, p.CFiles, p.CXXFiles, p.MFiles, p.HFiles, p.FFiles, p.SFiles, p.SwigFiles, p.SwigCXXFiles, p.SysoFiles, p.EmbedFiles, p.IgnoredGoFiles, p.IgnoredOtherFiles} {
			for _, name := range group {
				if reserved(filepath.Base(name)) {
					continue
				}
				addFile(filepath.Join(p.Dir, name))
			}
		}
		for _, pattern := range p.EmbedPatterns {
			target := embedRoot(p.Dir, pattern)
			info, err := os.Lstat(target)
			switch {
			case err == nil && info.Mode().IsRegular():
				addFile(target)
			case err == nil && info.IsDir():
				addTree(target)
			default:
				unresolved["embed-pattern:"+p.ImportPath] = true
			}
		}
		for dir := p.Dir; ; dir = filepath.Dir(dir) {
			directories[dir] = true
			if dir == root || filepath.Dir(dir) == dir {
				break
			}
		}
	}
	must(command.Wait())
	for dir := range directories {
		selectDirectory(dir, "go-build-v1", false, goBuildSelected)
		for name := range goBoundaryNames {
			if name == "vendor" {
				if info, err := os.Lstat(filepath.Join(dir, name)); err == nil && info.IsDir() {
					addTree(filepath.Join(dir, name))
				}
				continue
			}
			addFile(filepath.Join(dir, name))
		}
	}
	// A recipe selects the toolchain image and how sources enter the build.
	selectDirectory(root, "container-recipe-v1", true, containerRecipe)
	for _, name := range selections["container-recipe-v1\x00."].Entries {
		addFile(filepath.Join(root, filepath.FromSlash(name)))
	}
	if len(files) > maxInputs {
		panic("build input files exceed their bound")
	}
	result := map[string]interface{}{"kind": "GoBuildInputCollection", "version": 1, "target": os.Args[2]}
	fileList := []fileInput{}
	for rel, value := range files {
		fileList = append(fileList, fileInput{Path: rel, Digest: value})
	}
	sort.Slice(fileList, func(i, j int) bool { return fileList[i].Path < fileList[j].Path })
	selectionList := []selection{}
	for _, value := range selections {
		selectionList = append(selectionList, value)
	}
	sort.Slice(selectionList, func(i, j int) bool {
		if selectionList[i].Directory != selectionList[j].Directory {
			return selectionList[i].Directory < selectionList[j].Directory
		}
		return selectionList[i].Selector < selectionList[j].Selector
	})
	treeList := []tree{}
	for _, value := range trees {
		treeList = append(treeList, value)
	}
	sort.Slice(treeList, func(i, j int) bool { return treeList[i].Directory < treeList[j].Directory })
	reasons := []string{}
	for reason := range unresolved {
		reasons = append(reasons, reason)
	}
	sort.Strings(reasons)
	result["files"], result["selections"], result["trees"], result["unresolved"] = fileList, selectionList, treeList, reasons
	raw, err := json.Marshal(result)
	must(err)
	must(os.WriteFile(os.Args[3], raw, 0o444))
}
