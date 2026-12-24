// Worlds process control guest for Go (a `go build -overlay`).
//
// Go reads the clock through the vDSO and randomness through raw syscalls,
// so the preloaded guest never sees them. This build-time helper writes a
// toolchain-bound overlay that installs the same cuts inside the standard
// library instead: time.Now, crypto/rand.Reader, the internal system
// randomness that Go 1.24+ key generation reads around it, and the
// auto-seeded sources of math/rand and math/rand/v2 answer from the world's
// shared state file, with the semantics of
// packages/contracts/src/process-controls.mjs. Without the world's
// environment every hook passes through to the real source, so the overlay
// changes nothing outside a world.
//
// It also carries the runtime randomness cut. The runtime seeds map hashes,
// map iteration order, select choices and hash/maphash seeds from per-thread
// generators, so which thread a goroutine runs on decides what it draws.
// When the world cuts runtime randomness, the runtime's own seed comes from
// the world seed and every goroutine draws from a stream of its own, keyed by
// its lineage: the main goroutine is the root, and the n-th goroutine a
// lineaged goroutine starts is its n-th child. A goroutine's draws then depend
// only on its own path, not on threads or scheduling. Goroutines without a
// lineage (started by the runtime, a timer or a finalizer) keep the real
// generator, and their draws are counted as unanswered.
//
// It edits only overlay copies of the selected toolchain's own sources and
// fails when a hook point is missing, so a toolchain it does not understand
// is refused rather than silently left uncontrolled.
//
// Usage: go run go-process-control-overlay.go <output directory>
package main

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
)

// The shared state lives in package syscall, which every hooked package can
// import without a cycle. Counters and offsets are PROCESS_CONTROL_STATE.
const syscallGuest = `package syscall

import (
	"sync"
	"sync/atomic"
	"unsafe"
)

const (
	worldsWallSequence      = 24
	worldsWallReads         = 40
	worldsRandomCalls       = 56
	worldsRandomOffset      = 64
	worldsRandomBytes       = 72
	worldsRuntimeLoads      = 96
	worldsWallShift         = 128
)

var (
	worldsOnce   sync.Once
	worldsState  []byte
	worldsWall   bool
	worldsStart  int64
	worldsStep   int64
	worldsRandom bool
	worldsSeed   uint64
)

func worldsNumber(name string) (uint64, bool) {
	text, found := Getenv(name)
	if !found || text == "" || len(text) > 20 {
		return 0, false
	}
	var value uint64
	for i := 0; i < len(text); i++ {
		if text[i] < '0' || text[i] > '9' {
			return 0, false
		}
		value = value*10 + uint64(text[i]-'0')
	}
	return value, true
}

func worldsInstall() {
	path, found := Getenv("WORLDS_PROCESS_STATE")
	if !found || path == "" {
		return
	}
	fd, err := Open(path, O_RDWR|O_CLOEXEC, 0)
	if err != nil {
		return
	}
	state, err := Mmap(fd, 0, 136, PROT_READ|PROT_WRITE, MAP_SHARED)
	Close(fd)
	if err != nil || string(state[0:8]) != "PWPROC01" || *(*uint64)(unsafe.Pointer(&state[8])) != 1 {
		return
	}
	if start, ok := worldsNumber("WORLDS_CLOCK_WALL"); ok && start <= 1<<62 {
		worldsWall, worldsStart = true, int64(start)
	}
	if step, ok := worldsNumber("WORLDS_CLOCK_STEP"); ok && step <= 1<<47 {
		worldsStep = int64(step)
	}
	if seed, ok := worldsNumber("WORLDS_RANDOM_SEED"); ok && seed <= 4294967295 {
		worldsRandom, worldsSeed = true, seed
	}
	worldsState = state
	atomic.AddUint64(worldsField(worldsRuntimeLoads), 1)
}

// Installing eagerly records the guest as loaded even when the program never reads a cut.
func init() { worldsOnce.Do(worldsInstall) }

func worldsField(offset int) *uint64 { return (*uint64)(unsafe.Pointer(&worldsState[offset])) }

// WorldsWallClock counts one wall-clock read of a process world and,
// when the world cuts the wall clock, returns its next controlled reading
// in nanoseconds since the epoch.
func WorldsWallClock() (int64, bool) {
	worldsOnce.Do(worldsInstall)
	if worldsState == nil {
		return 0, false
	}
	atomic.AddUint64(worldsField(worldsWallReads), 1)
	if !worldsWall {
		return 0, false
	}
	n := atomic.AddUint64(worldsField(worldsWallSequence), 1) - 1
	// The host may shift the wall clock while the world runs (a service between requests).
	shift := int64(atomic.LoadUint64(worldsField(worldsWallShift)))
	return worldsStart + int64(n)*worldsStep + shift, true
}

// WorldsRandomSeeded reports whether the world seeds randomness.
func WorldsRandomSeeded() bool {
	worldsOnce.Do(worldsInstall)
	return worldsState != nil && worldsRandom
}

// WorldsRandom counts one randomness request of a process world and,
// when the world seeds randomness, fills b with the next bytes of its stream.
func WorldsRandom(b []byte) bool {
	worldsOnce.Do(worldsInstall)
	if worldsState == nil {
		return false
	}
	atomic.AddUint64(worldsField(worldsRandomCalls), 1)
	if !worldsRandom {
		return false
	}
	offset := atomic.AddUint64(worldsField(worldsRandomOffset), uint64(len(b))) - uint64(len(b))
	for i := range b {
		at := offset + uint64(i)
		z := worldsSeed + (at/8+1)*0x9e3779b97f4a7c15
		z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
		z = (z ^ (z >> 27)) * 0x94d049bb133111eb
		z ^= z >> 31
		b[i] = byte(z >> ((at % 8) * 8))
	}
	atomic.AddUint64(worldsField(worldsRandomBytes), uint64(len(b)))
	return true
}
`

const timeGuest = `package time

import "syscall"

func worldsNow() (Time, bool) {
	ns, ok := syscall.WorldsWallClock()
	if !ok {
		return Time{}, false
	}
	// A wall-only reading: Since, Until and Sub then read the controlled clock too.
	return Unix(0, ns), true
}
`

// Sorted after the toolchain's own files, so this init runs after the one that sets Reader.
const cryptoRandGuest = `package rand

import (
	"io"
	"syscall"
)

type worldsReader struct{ next io.Reader }

func (r worldsReader) Read(b []byte) (int, error) {
	if syscall.WorldsRandom(b) {
		return len(b), nil
	}
	return r.next.Read(b)
}

func init() { Reader = worldsReader{next: Reader} }
`

const mathRandGuest = `package rand

import "syscall"

func worldsUint64() (uint64, bool) {
	var b [8]byte
	if !syscall.WorldsRandom(b[:]) {
		return 0, false
	}
	return uint64(b[0]) | uint64(b[1])<<8 | uint64(b[2])<<16 | uint64(b[3])<<24 | uint64(b[4])<<32 | uint64(b[5])<<40 | uint64(b[6])<<48 | uint64(b[7])<<56, true
}
`

// Go 1.24+ draws system randomness for key generation, ML-KEM and GCM
// nonces from crypto/internal/sysrand without crypto/rand.Reader.
const sysrandGuest = `package sysrand

import "syscall"

func worldsRead(b []byte) bool { return syscall.WorldsRandom(b) }
`

// MaybeReadByte reads one extra byte from the reader, or not, by a select
// between two ready channels; in a seeded world it never does.
const randutilGuest = `package randutil

import "syscall"

func worldsSeeded() bool { return syscall.WorldsRandomSeeded() }
`

// The runtime randomness guest. Offsets are PROCESS_CONTROL_STATE. It runs
// before the environment is parsed, so it reads the process environment
// block itself, as getGodebugEarly does.
const runtimeGuest = `package runtime

import (
	"internal/abi"
	"ATOMIC"
	"unsafe"
)

const (
	worldsRuntimeRandomLoads   = 104
	worldsRuntimeRandomDraws   = 112
	worldsRuntimeRandomAnswers = 120
	worldsGolden               = 0x9e3779b97f4a7c15
)

var (
	worldsRuntimeState  *[128]byte
	worldsRuntimeSeeded bool
	worldsRuntimeRoot   uint64
)

//go:nosplit
func worldsMix(z uint64) uint64 {
	z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
	z = (z ^ (z >> 27)) * 0x94d049bb133111eb
	return z ^ (z >> 31)
}

// worldsEnv returns the NUL-terminated value of an environment variable, or nil.
func worldsEnv(name string) *byte {
	n := int32(0)
	for argv_index(argv, argc+1+n) != nil {
		n++
	}
	for i := int32(0); i < n; i++ {
		p := unsafe.Pointer(argv_index(argv, argc+1+i))
		j := 0
		for j < len(name) && *(*byte)(add(p, uintptr(j))) == name[j] {
			j++
		}
		if j == len(name) && *(*byte)(add(p, uintptr(j))) == '=' {
			return (*byte)(add(p, uintptr(j+1)))
		}
	}
	return nil
}

func worldsNumber(p *byte) (uint64, bool) {
	if p == nil || *p == 0 {
		return 0, false
	}
	value := uint64(0)
	for i := uintptr(0); ; i++ {
		c := *(*byte)(add(unsafe.Pointer(p), i))
		if c == 0 {
			return value, true
		}
		if c < '0' || c > '9' || i >= 20 {
			return 0, false
		}
		value = value*10 + uint64(c-'0')
	}
}

//go:nosplit
func worldsCounter(state *[128]byte, offset uintptr) *uint64 {
	return (*uint64)(add(unsafe.Pointer(state), offset))
}

// worldsRuntimeInstall runs in randinit before the runtime's seed is used:
// it maps the world's state file and, when the world cuts runtime
// randomness, replaces the seed with one derived from the world seed and
// records itself.
func worldsRuntimeInstall(seed *[32]byte) {
	path := worldsEnv("WORLDS_PROCESS_STATE")
	if path == nil || *path == 0 {
		return
	}
	fd := open(path, 2|0x80000, 0) // O_RDWR|O_CLOEXEC
	if fd < 0 {
		return
	}
	mem, failed := mmap(nil, 128, 3, 1, fd, 0) // PROT_READ|PROT_WRITE, MAP_SHARED
	closefd(fd)
	if failed != 0 {
		return
	}
	state := (*[128]byte)(mem)
	magic := "PWPROC01"
	for i := 0; i < len(magic); i++ {
		if state[i] != magic[i] {
			return
		}
	}
	if *worldsCounter(state, 8) != 1 {
		return
	}
	worldsRuntimeState = state
	flag := worldsEnv("WORLDS_RANDOM_RUNTIME")
	if flag == nil || *flag != '1' || *(*byte)(add(unsafe.Pointer(flag), 1)) != 0 {
		return
	}
	value, ok := worldsNumber(worldsEnv("WORLDS_RANDOM_SEED"))
	if !ok || value > 4294967295 {
		return
	}
	for i := range seed {
		seed[i] = byte(worldsMix(value+uint64(i/8+1)*worldsGolden^0x72756e74696d65) >> (uint(i%8) * 8))
	}
	worldsRuntimeRoot = worldsMix(value ^ 0x676f726f7574696e)
	worldsRuntimeSeeded = true
	atomic.Xadd64(worldsCounter(state, worldsRuntimeRandomLoads), 1)
}

// worldsRand counts one draw of a user goroutine and, when the world
// cuts runtime randomness and the goroutine has a lineage, answers it from
// the goroutine's own stream.
//
//go:nosplit
func worldsRand() (uint64, bool) {
	state := worldsRuntimeState
	if state == nil {
		return 0, false
	}
	gp := getg()
	if gp.m.curg != gp {
		return 0, false // the runtime's own draws on a system stack
	}
	atomic.Xadd64(worldsCounter(state, worldsRuntimeRandomDraws), 1)
	if !worldsRuntimeSeeded || !gp.worldsLineaged {
		return 0, false
	}
	atomic.Xadd64(worldsCounter(state, worldsRuntimeRandomAnswers), 1)
	gp.worldsDraws++
	return worldsMix(gp.worldsLineage + gp.worldsDraws*worldsGolden), true
}

// worldsCheaprandn is select's choice among ready cases.
//
//go:nosplit
func worldsCheaprandn(n uint32) uint32 {
	if v, ok := worldsRand(); ok {
		return uint32((uint64(uint32(v)) * uint64(n)) >> 32)
	}
	return cheaprandn(n)
}

// worldsInherit gives a new goroutine its lineage: the main goroutine is
// the root, a user goroutine started by a lineaged goroutine is its parent's
// next child, and every other goroutine has none.
func worldsInherit(newg, parent *g) {
	newg.worldsLineage, newg.worldsDraws, newg.worldsChildren, newg.worldsLineaged = 0, 0, 0, false
	if !worldsRuntimeSeeded {
		return
	}
	if f := findfunc(newg.startpc); f.valid() && f.funcID == abi.FuncID_runtime_main {
		newg.worldsLineage, newg.worldsLineaged = worldsRuntimeRoot, true
		return
	}
	if parent == nil || !parent.worldsLineaged || isSystemGoroutine(newg, false) {
		return
	}
	parent.worldsChildren++
	newg.worldsLineage = worldsMix(parent.worldsLineage ^ worldsMix(parent.worldsChildren*worldsGolden))
	newg.worldsLineaged = true
}
`

const runtimeFields = "worldsLineage  uint64\n\tworldsDraws    uint64\n\tworldsChildren uint64\n\tworldsLineaged bool"

// One edit of a toolchain function: a statement inserted at the start of its
// body (statement), or before one of its top-level statements (before), or
// a call renamed inside it (rename); or fields appended to a struct type.
type hook struct {
	pkg, receiver, function, statement, before string
	rename                                     [2]string
	structType, fields                         string
	optional                                   bool // absent in toolchains that predate the package
}

var hooks = []hook{
	{pkg: "time", function: "Now", statement: "if t, ok := worldsNow(); ok { return t }"},
	{pkg: "math/rand", receiver: "runtimeSource", function: "Int63", statement: "if v, ok := worldsUint64(); ok { return int64(v & rngMask) }"},
	{pkg: "math/rand", receiver: "runtimeSource", function: "Uint64", statement: "if v, ok := worldsUint64(); ok { return v }"},
	{pkg: "math/rand/v2", receiver: "runtimeSource", function: "Uint64", statement: "if v, ok := worldsUint64(); ok { return v }", optional: true},
	{pkg: "crypto/internal/sysrand", function: "Read", statement: "if worldsRead(b) { return }", optional: true},
	{pkg: "crypto/internal/randutil", function: "MaybeReadByte", statement: "if worldsSeeded() { return }"},
	{pkg: "runtime", function: "randinit", before: "globalRand.state.Init(*seed)", statement: "worldsRuntimeInstall(seed)"},
	{pkg: "runtime", function: "rand", statement: "if v, ok := worldsRand(); ok { return v }"},
	{pkg: "runtime", function: "selectgo", rename: [2]string{"cheaprandn", "worldsCheaprandn"}},
	{pkg: "runtime", function: "newproc1", before: "return newg", statement: "worldsInherit(newg, callergp)"},
	{pkg: "runtime", structType: "g", fields: runtimeFields},
}

var added = map[string]string{"syscall": syscallGuest, "time": timeGuest, "crypto/rand": cryptoRandGuest, "math/rand": mathRandGuest, "math/rand/v2": mathRandGuest,
	"crypto/internal/sysrand": sysrandGuest, "crypto/internal/randutil": randutilGuest, "runtime": runtimeGuest}

type edit struct {
	offset, remove int
	text           string
}

func main() {
	if len(os.Args) != 2 {
		fail(fmt.Errorf("usage: go-process-control-overlay <output>"))
	}
	output := os.Args[1]
	root, err := exec.Command("go", "env", "GOROOT").Output()
	fail(err)
	goroot := strings.TrimSpace(string(root))
	// The runtime's atomics moved in Go 1.23.
	atomics := "internal/runtime/atomic"
	if _, err := os.Stat(filepath.Join(goroot, "src", atomics)); err != nil {
		atomics = "runtime/internal/atomic"
	}
	added["runtime"] = strings.Replace(added["runtime"], "ATOMIC", atomics, 1)
	replace := map[string]string{}
	applied := []string{}
	edits := map[string][]edit{}
	for _, item := range hooks {
		directory := filepath.Join(goroot, "src", filepath.FromSlash(item.pkg))
		if _, err := os.Stat(directory); err != nil {
			if item.optional {
				delete(added, item.pkg)
				continue
			}
			fail(fmt.Errorf("toolchain lacks package %s", item.pkg))
		}
		file, list := locate(directory, item)
		if file == "" {
			fail(fmt.Errorf("toolchain lacks the %s hook point %s", item.pkg, item.name()))
		}
		edits[file] = append(edits[file], list...)
		applied = append(applied, item.pkg+"."+item.name())
	}
	for file, list := range edits {
		bytes, err := os.ReadFile(file)
		fail(err)
		sort.SliceStable(list, func(i, j int) bool { return list[i].offset > list[j].offset })
		edited := string(bytes)
		for _, item := range list {
			edited = edited[:item.offset] + item.text + edited[item.offset+item.remove:]
		}
		relative, err := filepath.Rel(filepath.Join(goroot, "src"), file)
		fail(err)
		target := filepath.Join(output, "src", strings.ReplaceAll(filepath.ToSlash(relative), "/", "_"))
		fail(os.MkdirAll(filepath.Dir(target), 0o755))
		fail(os.WriteFile(target, []byte(edited), 0o644))
		replace[file] = target
	}
	for pkg, content := range added {
		fail(os.MkdirAll(filepath.Join(output, "src"), 0o755))
		target := filepath.Join(output, "src", strings.ReplaceAll(pkg, "/", "_")+"_zz_worlds_control.go")
		fail(os.WriteFile(target, []byte(content), 0o644))
		replace[filepath.Join(goroot, "src", filepath.FromSlash(pkg), "zz_worlds_control.go")] = target
	}
	applied = append(applied, "crypto/rand.Reader")
	sort.Strings(applied)
	data, err := json.Marshal(struct{ Replace map[string]string }{replace})
	fail(err)
	fail(os.WriteFile(filepath.Join(output, "overlay.json"), data, 0o644))
	manifest, err := json.Marshal(struct {
		Kind  string   `json:"kind"`
		Hooks []string `json:"hooks"`
	}{"WorldsGoProcessControlOverlay", applied})
	fail(err)
	fail(os.WriteFile(filepath.Join(output, "manifest.json"), manifest, 0o644))
}

func (item hook) name() string {
	if item.structType != "" {
		return item.structType
	}
	return strings.TrimPrefix(item.receiver+"."+item.function, ".")
}

// locate returns the file that declares the hook point and its edits there,
// or "" when the hook point or one of its anchors is missing.
func locate(directory string, item hook) (string, []edit) {
	entries, err := os.ReadDir(directory)
	fail(err)
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		path := filepath.Join(directory, name)
		source, err := os.ReadFile(path)
		fail(err)
		files := token.NewFileSet()
		parsed, err := parser.ParseFile(files, path, source, parser.SkipObjectResolution)
		if err != nil {
			continue
		}
		offset := func(position token.Pos) int { return files.Position(position).Offset }
		for _, declaration := range parsed.Decls {
			if item.structType != "" {
				general, ok := declaration.(*ast.GenDecl)
				if !ok || general.Tok != token.TYPE {
					continue
				}
				for _, spec := range general.Specs {
					kind, ok := spec.(*ast.TypeSpec)
					if structure, isStruct := kind.Type.(*ast.StructType); ok && isStruct && kind.Name.Name == item.structType {
						return path, []edit{{offset: offset(structure.Fields.Closing), text: "\n\t" + item.fields + "\n"}}
					}
				}
				continue
			}
			function, ok := declaration.(*ast.FuncDecl)
			if !ok || function.Body == nil || function.Name.Name != item.function || receiver(function) != item.receiver {
				continue
			}
			switch {
			case item.rename[0] != "":
				list := []edit{}
				ast.Inspect(function.Body, func(node ast.Node) bool {
					if call, ok := node.(*ast.CallExpr); ok {
						if callee, ok := call.Fun.(*ast.Ident); ok && callee.Name == item.rename[0] {
							list = append(list, edit{offset: offset(callee.Pos()), remove: len(callee.Name), text: item.rename[1]})
						}
					}
					return true
				})
				if len(list) == 0 {
					return "", nil
				}
				return path, list
			case item.before != "":
				for _, statement := range function.Body.List {
					if string(source[offset(statement.Pos()):offset(statement.End())]) == item.before {
						return path, []edit{{offset: offset(statement.Pos()), text: item.statement + "\n\t"}}
					}
				}
				return "", nil
			default:
				return path, []edit{{offset: offset(function.Body.Lbrace) + 1, text: "\n\t" + item.statement + "\n"}}
			}
		}
	}
	return "", nil
}

func receiver(function *ast.FuncDecl) string {
	if function.Recv == nil || len(function.Recv.List) != 1 {
		return ""
	}
	kind := function.Recv.List[0].Type
	if star, ok := kind.(*ast.StarExpr); ok {
		kind = star.X
	}
	if name, ok := kind.(*ast.Ident); ok {
		return name.Name
	}
	return "?"
}

func fail(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "go-process-control-overlay:", err)
		os.Exit(1)
	}
}
