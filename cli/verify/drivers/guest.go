// The Go guest of the call protocol (guests.js says what it is asked and what it answers).
//
// It is compiled into the package it calls, as a test file that exists only in the build's overlay (guest-go.js):
// nothing is written into the project. Every name here begins with wrkr, every import with w, so that they meet none of
// the package's own.
//
// Go knows the type of every argument, so there is nothing to watch: a shape is read from the types. A function type
// gets a recorded function; an interface gets a recorded implementation, whose source this program writes itself (it is
// built a second time with it). Clock, files, network and programs are held in the standard library's own source, also
// by the overlay (guest-go.js); chance is seeded here.
package guest

import (
	wbufio "bufio"
	wbytes "bytes"
	wcontext "context"
	wcrand "crypto/rand"
	wsha1 "crypto/sha1"
	wbase64 "encoding/base64"
	wjson "encoding/json"
	werrors "errors"
	wfmt "fmt"
	wio "io"
	wlog "log"
	wmath "math"
	wrand "math/rand"
	wnet "net"
	wos "os"
	wfilepath "path/filepath"
	wreflect "reflect"
	wruntime "runtime"
	wsort "sort"
	wstrconv "strconv"
	wstrings "strings"
	wsync "sync"
	wsyscall "syscall"
	wtesting "testing"
	wtime "time"
	wutf8 "unicode/utf8"
)

type wrkrMap = map[string]interface{}

// What the package gives, filled in by the table that is written beside this file, and by what it finds it needs.
var (
	wrkrFuncs    = map[string]interface{}{}
	wrkrTypes    = map[string]wreflect.Type{}
	wrkrStubs    = map[wreflect.Type]func(*wrkrGiven) interface{}{}
	wrkrExamples = map[wreflect.Type]func(x interface{}) interface{}{}
	wrkrShapes   = map[wreflect.Type]wrkrMap{}
)

type wrkrHere struct{}

const wrkrMostAsked = 5000

var (
	wrkrOwn     = wreflect.TypeOf(wrkrHere{}).PkgPath()
	wrkrError   = wreflect.TypeOf((*error)(nil)).Elem()
	wrkrOut     = wos.Stdout
	wrkrKey     string // what an answer begins with, on a line of its own: the code that is called does not get it
	wrkrSaid    *wos.File
	wrkrRoot    string
	wrkrWork    string
	wrkrTemp    string
	wrkrMu      wsync.Mutex
	wrkrAsked   []interface{}
	wrkrLacking []string            // what the next answer cannot have here, in words
	wrkrWithout []string            // the same, for every answer: what was refused while the packages were set up
	wrkrTold    = map[string]bool{} // where requests go that are noted whole
	wrkrHanded  = map[string]wreflect.Value{}
	wrkrNeed    = map[wreflect.Type]bool{}
	wrkrClock   = wtime.Date(2025, 1, 15, 12, 0, 0, 0, wtime.UTC)
)

func wrkrWrite(row wrkrMap) {
	wrkrPast()
	ran := wos.WrkrPassed()
	if len(ran) > 0 && (row["input"] != nil || row["loaded"] != nil) {
		row["ran"] = ran
	}
	wrkrMu.Lock()
	if row["input"] != nil && len(wrkrWithout)+len(wrkrLacking) > 0 {
		lacks := []interface{}{}
		for _, x := range append(wrkrWithout[:len(wrkrWithout):len(wrkrWithout)], wrkrLacking...) {
			lacks = append(lacks, wrkrCut(x))
		}
		row["lacks"], wrkrLacking = lacks, nil
	}
	wrkrMu.Unlock()
	wrkrTell(row)
}

func wrkrTell(row wrkrMap) {
	b, err := wjson.Marshal(row)
	if err != nil {
		b, _ = wjson.Marshal(wrkrMap{"call": row["call"], "input": row["input"], "ok": false, "error": wrkrMap{"name": "unreadable", "message": err.Error()}})
	}
	wrkrOut.Write([]byte("\n" + wrkrKey + " " + string(b) + "\n"))
}

func wrkrNote(name string, with ...interface{}) {
	list := []interface{}{}
	for _, x := range with {
		list = append(list, wrkrSer(wreflect.ValueOf(x)))
	}
	wrkrMu.Lock()
	defer wrkrMu.Unlock()
	if n := len(wrkrAsked); n < wrkrMostAsked {
		wrkrAsked = append(wrkrAsked, wrkrMap{"call": name, "with": list})
	} else if n == wrkrMostAsked {
		wrkrAsked = append(wrkrAsked, wrkrCut(wfmt.Sprintf("what it asked after the first %d questions", n)))
	}
}

// Something is refused: what comes after that, no answer can have (in words). Said where it happens among what was asked.
func wrkrKept(from string) {
	wrkrMu.Lock()
	wrkrAsked = append(wrkrAsked, wrkrMap{"refused": from})
	wrkrMu.Unlock()
	if wrkrLacks(from) {
		wrkrTell(wrkrMap{"refused": from})
	}
}

// What the system itself was asked for, and nobody lets through.
func wrkrPast() {
	_, calls := wsyscall.WrkrRefused()
	for _, name := range calls {
		wrkrKept("what comes after the system call " + name + ", which is refused here")
	}
}

var wrkrSeed int64
var wrkrBegins, wrkrStep int64 // the clock of a call, in nanoseconds: when it begins, and by how much it moves on when it is read

type wrkrDice struct{ r *wrand.Rand }

func (d wrkrDice) Read(b []byte) (int, error) { return d.r.Read(b) }

func wrkrSameAgain() {
	wrand.Seed(wrkrSeed)
	wcrand.Reader = wrkrDice{wrand.New(wrand.NewSource(wrkrSeed))}
	wtime.WrkrSet(wrkrBegins, wrkrStep)
	wrkrMu.Lock()
	wrkrAsked = nil
	wrkrTold = map[string]bool{}
	wrkrMu.Unlock()
	wrkrNumbers.Lock()
	wrkrNumbered = map[uintptr]uintptr{}
	wrkrNumbers.Unlock()
}

// Where in memory a thing is differs from run to run: what is printed of it is its number, in the order they are printed
// (fmt asks here, guest-go.js puts the question there).
var (
	wrkrNumbers  wsync.Mutex
	wrkrNumbered = map[uintptr]uintptr{}
)

func wrkrNumber(at uintptr) uintptr {
	if at == 0 {
		return 0
	}
	wrkrNumbers.Lock()
	defer wrkrNumbers.Unlock()
	if wrkrNumbered[at] == 0 {
		wrkrNumbered[at] = 0xc000000000 + 16*uintptr(len(wrkrNumbered)+1)
	}
	return wrkrNumbered[at]
}

// ---- what came back
//
// A value is written whole, as a list of its parts, each once (value.js says how it reads).

// How much of one value is written down.
var wrkrMostParts, wrkrMostLetters float64

// What takes the place of something that is not told whole: never the same as anything.
func wrkrCut(why string) wrkrMap { return wrkrMap{"$": "more", "why": why, "unread": true} }

type wrkrTooLarge struct{}

// Where a thing is that several others may point at.
type wrkrPlace struct {
	t  wreflect.Type
	at uintptr
	n  int
}

type wrkrParts struct {
	things  []wreflect.Value
	at      map[wrkrPlace]int
	letters int
	now     int        // the one that is written
	whole   bool       // private fields are told among the others
	kept    []wrkrHeld // else they stand aside: what is not the same there is no difference, and is not the same
}

type wrkrHeld struct {
	of   int
	name string
	v    wreflect.Value
}

// A value that is too large is told as that. (Deferred.)
func wrkrFits(told *interface{}) {
	if e := recover(); e != nil {
		if _, ok := e.(wrkrTooLarge); !ok {
			panic(e)
		}
		*told = wrkrMap{"$all": []interface{}{wrkrCut("a value too large to be written down")}}
	}
}

func wrkrSer(v wreflect.Value) (told interface{}) {
	p := &wrkrParts{at: map[wrkrPlace]int{}}
	first := p.part(v)
	m, ok := first.(wrkrMap)
	if !ok {
		return first
	}
	if _, ok := m["$n"]; !ok {
		return wrkrMap{"$all": []interface{}{m}}
	}
	defer wrkrFits(&told)
	all := wrkrMap{"$all": p.rest(nil)}
	if len(p.kept) > 0 {
		all["aside"] = wrkrMap{"private": wrkrAside(p.kept)}
	}
	return all
}

func wrkrAside(kept []wrkrHeld) (told interface{}) {
	defer wrkrFits(&told)
	// (The first thing is the list itself.)
	p, list := &wrkrParts{at: map[wrkrPlace]int{}, whole: true, things: []wreflect.Value{{}}}, []interface{}{}
	for _, h := range kept {
		list = append(list, []interface{}{h.of, h.name, p.part(h.v)})
	}
	return wrkrMap{"$all": p.rest([]interface{}{list})}
}

// All parts after those that are written already, each of which may bring others.
func (p *wrkrParts) rest(out []interface{}) []interface{} {
	for p.now = len(out); p.now < len(p.things); p.now++ {
		if p.full(len(p.things)); float64(p.letters) > wrkrMostLetters {
			panic(wrkrTooLarge{})
		}
		out = append(out, p.safely(p.things[p.now]))
	}
	return out
}

func (p *wrkrParts) full(n int) {
	if float64(n) > wrkrMostParts {
		panic(wrkrTooLarge{})
	}
}

// One part; what fails when it is asked what it is cannot be read.
func (p *wrkrParts) safely(v wreflect.Value) (x interface{}) {
	defer func() {
		if e := recover(); e != nil {
			if _, ok := e.(wrkrTooLarge); ok {
				panic(e)
			}
			x = wrkrMap{"$": v.Type().String(), "unread": true}
		}
	}()
	return p.written(v)
}

func (p *wrkrParts) text(s string) interface{} {
	p.letters += len(s)
	if !wutf8.ValidString(s) {
		return wrkrMap{"$": "bytes", "v": wbase64.StdEncoding.EncodeToString([]byte(s))}
	}
	return s
}

func (p *wrkrParts) part(v wreflect.Value) interface{} {
	for v.IsValid() && v.Kind() == wreflect.Interface {
		v = v.Elem()
	}
	if !v.IsValid() {
		return nil
	}
	if !v.Type().Implements(wrkrError) {
		switch v.Kind() {
		case wreflect.Bool:
			return v.Bool()
		case wreflect.Int, wreflect.Int8, wreflect.Int16, wreflect.Int32, wreflect.Int64:
			if n := v.Int(); n > 1<<53 || n < -1<<53 {
				return wrkrMap{"$": "bigint", "v": wfmt.Sprint(n)}
			}
			return v.Int()
		case wreflect.Uint, wreflect.Uint8, wreflect.Uint16, wreflect.Uint32, wreflect.Uint64, wreflect.Uintptr:
			if n := v.Uint(); n > 1<<53 {
				return wrkrMap{"$": "bigint", "v": wfmt.Sprint(n)}
			}
			return v.Uint()
		case wreflect.Float32, wreflect.Float64:
			f := v.Float()
			if wmath.IsNaN(f) || wmath.IsInf(f, 0) {
				return wrkrMap{"$": wfmt.Sprint(f)}
			}
			if f == 0 && wmath.Signbit(f) {
				return wrkrMap{"$": "-0.0"}
			}
			// (2.0 is not 2, and JSON does not tell them apart.)
			if f == wmath.Trunc(f) && wmath.Abs(f) <= 1<<53 {
				return wrkrMap{"$": "float", "v": f}
			}
			return f
		case wreflect.String:
			return p.text(v.String())
		}
	}
	place := wrkrPlace{t: v.Type()}
	switch v.Kind() {
	case wreflect.Ptr, wreflect.Map, wreflect.Func, wreflect.Chan, wreflect.Slice:
		if v.IsNil() {
			return nil
		}
		place.at = v.Pointer()
		if v.Kind() == wreflect.Slice {
			place.n = v.Len()
		}
	}
	// (Two empty slices may share a place, and a struct has none of its own.)
	known := place.at != 0 && (v.Kind() != wreflect.Slice || place.n > 0)
	if n, ok := p.at[place]; ok && known {
		return wrkrMap{"$n": n}
	}
	p.things = append(p.things, v)
	if known {
		p.at[place] = len(p.things) - 1
	}
	return wrkrMap{"$n": len(p.things) - 1}
}

func (p *wrkrParts) list(v wreflect.Value) []interface{} {
	p.full(v.Len())
	out := []interface{}{}
	for i := 0; i < v.Len(); i++ {
		out = append(out, p.part(v.Index(i)))
	}
	return out
}

func (p *wrkrParts) table(v wreflect.Value) interface{} {
	p.full(v.Len())
	// (A map has no order: its entries are told in the order of what their keys are.)
	type entry struct {
		by  string
		key wreflect.Value
	}
	entries, plain := []entry{}, true
	for _, k := range v.MapKeys() {
		by, _ := wjson.Marshal(wrkrSer(k))
		entries = append(entries, entry{string(by), k})
		plain = plain && k.Kind() == wreflect.String && wutf8.ValidString(k.String()) && !wstrings.HasPrefix(k.String(), "$")
	}
	wsort.Slice(entries, func(i, j int) bool { return entries[i].by < entries[j].by })
	fields, pairs := wrkrMap{}, []interface{}{}
	for _, e := range entries {
		if x := v.MapIndex(e.key); plain {
			fields[e.key.String()] = p.part(x)
		} else {
			pairs = append(pairs, []interface{}{p.part(e.key), p.part(x)})
		}
	}
	if plain {
		return fields
	}
	return wrkrMap{"$": "Map", "v": pairs}
}

// The fields a struct shows, and whether it has others.
func (p *wrkrParts) fields(v wreflect.Value) (out wrkrMap, hides bool) {
	out = wrkrMap{}
	for i := 0; i < v.NumField(); i++ {
		if f := v.Type().Field(i); f.PkgPath == "" || p.whole {
			out[f.Name] = p.part(v.Field(i))
		} else {
			hides = true
			p.kept = append(p.kept, wrkrHeld{p.now, f.Name, v.Field(i)})
		}
	}
	return out, hides
}

func (p *wrkrParts) written(v wreflect.Value) interface{} {
	if t := v.Type(); t.PkgPath() == wrkrOwn && wstrings.HasPrefix(t.Name(), "wrkrStub") {
		return wrkrMap{"$": "given"}
	}
	if v.CanInterface() {
		switch x := v.Interface().(type) {
		case wtime.Time:
			return wrkrMap{"$": "Date", "v": x.Format(wtime.RFC3339Nano)}
		case wreflect.Type:
			return wrkrMap{"$": "class", "name": x.String()}
		case error:
			told := wrkrMap{"$": "Error", "name": wrkrNameOf(x), "message": p.text(x.Error())}
			if with := p.carried(x); len(with) > 0 {
				told["with"] = with
			}
			return told
		case []byte:
			if s, ok := p.text(string(x)).(string); ok && wstrings.IndexByte(s, 0) < 0 {
				return wrkrMap{"$": "bytes", "text": s}
			}
			return wrkrMap{"$": "bytes", "v": wbase64.StdEncoding.EncodeToString(x)}
		case *wbytes.Buffer:
			return wrkrMap{"$": "Buffer", "v": p.text(x.String())}
		}
	}
	name := v.Type().Name()
	switch v.Kind() {
	case wreflect.Ptr:
		if v.Elem().Kind() == wreflect.Ptr {
			return p.part(v.Elem())
		}
		return p.written(v.Elem())
	case wreflect.Slice, wreflect.Array:
		return p.list(v)
	case wreflect.Map:
		return p.table(v)
	case wreflect.Func:
		// (Every function that reflection makes is one the code was given.)
		if v.Pointer() == wrkrMadeFunc {
			return wrkrMap{"$": "function", "name": ""}
		}
		return wrkrMap{"$": "function", "name": "", "unread": true}
	case wreflect.Struct:
		out, hides := p.fields(v)
		if len(out) == 0 && hides {
			// (One that shows no field says what it is as text.)
			q := v
			if v.CanAddr() {
				q = v.Addr()
			}
			if q.CanInterface() {
				if s, ok := q.Interface().(wfmt.Stringer); ok {
					return wrkrMap{"$": name, "v": p.text(s.String())}
				}
			}
		}
		if name == "" {
			return out
		}
		return wrkrMap{"$": name, "v": out}
	}
	return p.scalar(v)
}

// A pointer to something that stands for itself is told as that; a channel cannot be read.
func (p *wrkrParts) scalar(v wreflect.Value) interface{} {
	switch v.Kind() {
	case wreflect.Complex64, wreflect.Complex128:
		return wrkrMap{"$": "complex", "v": wfmt.Sprint(v.Complex())}
	case wreflect.Chan, wreflect.UnsafePointer, wreflect.Invalid:
		return wrkrMap{"$": v.Kind().String(), "unread": true}
	}
	return p.part(v)
}

var wrkrMadeFunc = wreflect.MakeFunc(wreflect.TypeOf(func() {}), func([]wreflect.Value) []wreflect.Value { return nil }).Pointer()

func wrkrNameOf(err error) string { return wstrings.TrimPrefix(wreflect.TypeOf(err).String(), "*") }

// What an error carries beside its message: the fields it shows, and what it says was the cause.
func (p *wrkrParts) carried(err error) wrkrMap {
	v, out := wreflect.ValueOf(err), wrkrMap{}
	for v.Kind() == wreflect.Ptr && !v.IsNil() {
		v = v.Elem()
	}
	if v.Kind() == wreflect.Struct {
		out, _ = p.fields(v)
	}
	if cause := werrors.Unwrap(err); cause != nil {
		out["cause"] = p.part(wreflect.ValueOf(cause))
	}
	return out
}

func wrkrFault(err error) wrkrMap {
	told := wrkrMap{"name": wrkrNameOf(err), "message": err.Error()}
	if m, ok := wrkrSer(wreflect.ValueOf(err)).(wrkrMap); ok {
		if parts, ok := m["$all"].([]interface{}); ok {
			if first, ok := parts[0].(wrkrMap); ok && first["with"] != nil {
				told["with"] = wrkrMap{"$all": append([]interface{}{first["with"]}, parts[1:]...)}
			} else if m["aside"] != nil {
				told["with"] = wrkrMap{"$all": []interface{}{wrkrMap{}}}
			}
			if m["aside"] != nil {
				told["with"].(wrkrMap)["aside"] = m["aside"]
			}
		}
	}
	return told
}

type wrkrGiven struct {
	fields wrkrMap
	used   map[string]int
}

func wrkrAnswer(name string, spec interface{}, used *int, outs []wreflect.Type) []wreflect.Value {
	res := make([]wreflect.Value, len(outs))
	for i, t := range outs {
		res[i] = wreflect.New(t).Elem()
	}
	fails := -1
	if n := len(outs); n > 0 && outs[n-1] == wrkrError {
		fails = n - 1
	}
	var x interface{} = true
	if s, ok := spec.(wrkrMap); ok {
		if answers, _ := s["a"].([]interface{}); len(answers) > 0 {
			i := *used
			if i >= len(answers) {
				i = len(answers) - 1
			}
			x = answers[i]
		}
	}
	*used++
	if *used > 1000 {
		panic(name + " was called more than 1000 times")
	}
	if m, ok := x.(wrkrMap); ok {
		if later, ok := m["$later"]; ok {
			x = later
		}
	}
	if m, ok := x.(wrkrMap); ok && m["$throw"] != nil {
		if fails < 0 {
			panic(name + " failed")
		}
		res[fails].Set(wreflect.ValueOf(werrors.New(name + " failed")))
		return res
	}
	for i, t := range outs {
		if i == fails {
			continue
		}
		if i > 0 && t.Kind() == wreflect.Bool {
			res[i].SetBool(x != nil && x != false)
		} else if i == 0 && x != nil {
			if v, err := wrkrMake(t, x); err == nil {
				res[i].Set(v)
			}
		}
	}
	return res
}

func wrkrHand(name string, i int, v wreflect.Value) {
	if v.Kind() == wreflect.Interface {
		v = v.Elem()
	}
	if v.Kind() != wreflect.Func || v.IsNil() {
		return
	}
	wrkrMu.Lock()
	defer wrkrMu.Unlock()
	key := wfmt.Sprintf("%s#%d", name, i+1)
	for n := 2; wrkrHanded[key].IsValid(); n++ {
		key = wfmt.Sprintf("%s#%d.%d", name, i+1, n)
	}
	wrkrHanded[key] = v
}

// Called by the implementations it writes.
func wrkrAsk(g *wrkrGiven, name string, args []interface{}, outs ...wreflect.Type) []wreflect.Value {
	wrkrNote(name, args...)
	for i, a := range args {
		wrkrHand(name, i, wreflect.ValueOf(a))
	}
	wrkrMu.Lock()
	n := g.used[name]
	wrkrMu.Unlock()
	res := wrkrAnswer(name, g.fields[name], &n, outs)
	wrkrMu.Lock()
	g.used[name] = n
	wrkrMu.Unlock()
	return res
}

func wrkrFields(x interface{}) (wrkrMap, bool) {
	m, ok := x.(wrkrMap)
	if !ok {
		return nil, false
	}
	if o, ok := m["$o"].(wrkrMap); ok {
		return o, true
	}
	return m, true
}

// A value of a type from what JSON says of it.
func wrkrMake(t wreflect.Type, x interface{}) (wreflect.Value, error) {
	v := wreflect.New(t).Elem()
	if m, ok := x.(wrkrMap); ok && m["$u"] != nil || x == nil {
		return v, nil
	}
	if make, ok := wrkrExamples[t]; ok {
		if made := make(x); made != nil {
			v.Set(wreflect.ValueOf(made))
		}
		return v, nil
	}
	if m, ok := x.(wrkrMap); ok {
		if b, ok := m["$b"].(string); ok {
			x = b
		}
		if l, ok := m["$t"].([]interface{}); ok {
			x = l
		}
	}
	bad := wfmt.Errorf("cannot give %v as %v", x, t)
	switch t.Kind() {
	case wreflect.Ptr:
		inner, err := wrkrMake(t.Elem(), x)
		if err != nil {
			return v, err
		}
		v.Set(wreflect.New(t.Elem()))
		v.Elem().Set(inner)
	case wreflect.String:
		v.SetString(wfmt.Sprint(x))
	case wreflect.Bool:
		v.SetBool(x != false && x != 0.0 && x != "")
	case wreflect.Int, wreflect.Int8, wreflect.Int16, wreflect.Int32, wreflect.Int64:
		f, ok := x.(float64)
		if !ok || f != wmath.Trunc(f) || v.OverflowInt(int64(f)) {
			return v, bad
		}
		v.SetInt(int64(f))
	case wreflect.Uint, wreflect.Uint8, wreflect.Uint16, wreflect.Uint32, wreflect.Uint64, wreflect.Uintptr:
		f, ok := x.(float64)
		if !ok || f < 0 || f != wmath.Trunc(f) || v.OverflowUint(uint64(f)) {
			return v, bad
		}
		v.SetUint(uint64(f))
	case wreflect.Float32, wreflect.Float64:
		f, ok := x.(float64)
		if !ok {
			return v, bad
		}
		v.SetFloat(f)
	case wreflect.Slice, wreflect.Array:
		if s, ok := x.(string); ok && t.Elem().Kind() == wreflect.Uint8 && t.Kind() == wreflect.Slice {
			v.Set(wreflect.ValueOf([]byte(s)).Convert(t))
			return v, nil
		}
		l, ok := x.([]interface{})
		if !ok {
			return v, bad
		}
		if t.Kind() == wreflect.Slice {
			v.Set(wreflect.MakeSlice(t, len(l), len(l)))
		}
		for i := 0; i < len(l) && i < v.Len(); i++ {
			e, err := wrkrMake(t.Elem(), l[i])
			if err != nil {
				return v, err
			}
			v.Index(i).Set(e)
		}
	case wreflect.Map:
		m, ok := wrkrFields(x)
		if !ok {
			return v, bad
		}
		v.Set(wreflect.MakeMap(t))
		pairs := [][2]interface{}{}
		for k, e := range m {
			if k != "$m" {
				pairs = append(pairs, [2]interface{}{k, e})
			}
		}
		if l, ok := m["$m"].([]interface{}); ok {
			for _, p := range l {
				if q, ok := p.([]interface{}); ok && len(q) == 2 {
					pairs = append(pairs, [2]interface{}{q[0], q[1]})
				}
			}
		}
		for _, p := range pairs {
			k, err := wrkrMake(t.Key(), p[0])
			if err != nil {
				return v, err
			}
			e, err := wrkrMake(t.Elem(), p[1])
			if err != nil {
				return v, err
			}
			v.SetMapIndex(k, e)
		}
	case wreflect.Struct:
		m, ok := wrkrFields(x)
		if !ok {
			return v, bad
		}
		for i := 0; i < t.NumField(); i++ {
			f := t.Field(i)
			if y, has := m[f.Name]; has && f.PkgPath == "" {
				e, err := wrkrMake(f.Type, y)
				if err != nil {
					return v, err
				}
				v.Field(i).Set(e)
			}
		}
	case wreflect.Func:
		m, ok := x.(wrkrMap)
		if !ok {
			return v, nil
		}
		name, _ := m["$f"].(string)
		outs := []wreflect.Type{}
		for i := 0; i < t.NumOut(); i++ {
			outs = append(outs, t.Out(i))
		}
		used := 0
		v.Set(wreflect.MakeFunc(t, func(in []wreflect.Value) []wreflect.Value {
			args := []interface{}{}
			for i, a := range in {
				wrkrHand(name, i, a)
				args = append(args, a.Interface())
			}
			wrkrNote(name, args...)
			return wrkrAnswer(name, m, &used, outs)
		}))
	case wreflect.Interface:
		if stub, ok := wrkrStubs[t]; ok {
			m, _ := wrkrFields(x)
			v.Set(wreflect.ValueOf(stub(&wrkrGiven{m, map[string]int{}})))
		} else if t.NumMethod() == 0 {
			v.Set(wreflect.ValueOf(x))
		}
	case wreflect.Chan:
		v.Set(wreflect.MakeChan(wreflect.ChanOf(wreflect.BothDir, t.Elem()), 1).Convert(t))
	}
	return v, nil
}

func init() {
	is := func(p interface{}, make func(x interface{}) interface{}) { wrkrExamples[wreflect.TypeOf(p).Elem()] = make }
	is((*error)(nil), func(x interface{}) interface{} { return werrors.New(wfmt.Sprint(x)) })
	is((*wcontext.Context)(nil), func(interface{}) interface{} { return wcontext.Background() })
	is((*wio.Reader)(nil), func(x interface{}) interface{} { return wstrings.NewReader(wfmt.Sprint(x)) })
	is((*wio.ReadCloser)(nil), func(x interface{}) interface{} { return wio.NopCloser(wstrings.NewReader(wfmt.Sprint(x))) })
	is((*wio.Writer)(nil), func(interface{}) interface{} { return &wbytes.Buffer{} })
	is((*wtime.Time)(nil), func(x interface{}) interface{} {
		if n, ok := x.(float64); ok && n != 0 {
			return wrkrClock.Add(wtime.Duration(n-1) * wtime.Hour)
		}
		return wtime.Time{}
	})
	is((*wtime.Location)(nil), func(interface{}) interface{} { return *wtime.UTC })
}

// ---- what a type says about an argument

func wrkrShape(t wreflect.Type, d int) wrkrMap {
	one := func(kinds ...string) wrkrMap {
		marks := wrkrMap{}
		for _, k := range kinds {
			marks[k] = 1
		}
		return wrkrMap{"t": marks}
	}
	switch t {
	case wrkrError:
		return one("string")
	case wreflect.TypeOf((*wcontext.Context)(nil)).Elem():
		return one("boolean", "sure")
	case wreflect.TypeOf(wtime.Time{}):
		return one("number", "sure")
	}
	if s, ok := wrkrShapes[t]; ok {
		return s
	}
	if _, ok := wrkrExamples[t]; ok {
		return one("string", "sure")
	}
	if d > 4 {
		s := one("none")
		s["c"] = []interface{}{[]interface{}{"none", nil, true}}
		return s
	}
	switch t.Kind() {
	case wreflect.String:
		return one("string", "sure")
	case wreflect.Bool:
		return one("boolean", "sure")
	case wreflect.Int, wreflect.Int8, wreflect.Int16, wreflect.Int32, wreflect.Int64, wreflect.Uint, wreflect.Uint8, wreflect.Uint16, wreflect.Uint32, wreflect.Uint64, wreflect.Uintptr, wreflect.Float32, wreflect.Float64:
		return one("number", "sure")
	case wreflect.Ptr:
		s, marks := wrkrMap{}, wrkrMap{}
		for k, v := range wrkrShape(t.Elem(), d+1) {
			s[k] = v
		}
		for k, v := range s["t"].(wrkrMap) {
			if k != "sure" {
				marks[k] = v
			}
		}
		s["t"] = marks
		return s
	case wreflect.Slice, wreflect.Array:
		if t.Elem().Kind() == wreflect.Uint8 {
			return one("string")
		}
		s := one("array")
		s["e"] = wrkrShape(t.Elem(), d+1)
		return s
	case wreflect.Map:
		return one("object")
	case wreflect.Struct:
		s, k := one("fields", "sure"), wrkrMap{}
		for i := 0; i < t.NumField(); i++ {
			if f := t.Field(i); f.PkgPath == "" {
				k[f.Name] = wrkrShape(f.Type, d+1)
			}
		}
		s["k"] = k
		return s
	case wreflect.Func:
		s := one("function")
		s["r"] = wrkrResult(t, d)
		return s
	case wreflect.Interface:
		if t.NumMethod() == 0 {
			return one("any")
		}
		wrkrNeed[t] = true
		s, k := one("fields", "sure"), wrkrMap{}
		for i := 0; i < t.NumMethod(); i++ {
			m := one("function")
			m["r"] = wrkrResult(t.Method(i).Type, d)
			k[t.Method(i).Name] = m
		}
		s["k"] = k
		return s
	}
	return one("any")
}

func wrkrResult(t wreflect.Type, d int) wrkrMap {
	if t.NumOut() == 0 || t.Out(0) == wrkrError {
		return wrkrMap{}
	}
	return wrkrShape(t.Out(0), d+1)
}

// The source of an implementation for every interface the arguments ask for.
func wrkrStubSource() string {
	for _, f := range wrkrFuncs {
		for _, p := range wrkrTargetOf(wreflect.ValueOf(f)).in {
			wrkrShape(p, 0)
		}
	}
	for _, t := range wrkrTypes {
		wrkrShape(t, 0)
		for i, p := 0, wreflect.PtrTo(t); t.Kind() != wreflect.Interface && i < p.NumMethod(); i++ {
			for _, in := range wrkrTargetOf(p.Method(i).Func).in[1:] {
				wrkrShape(in, 0)
			}
		}
	}
	imports, body := map[string]string{}, &wstrings.Builder{}
	done := map[wreflect.Type]bool{}
	for more := true; more; {
		more = false
		list := []wreflect.Type{}
		for t := range wrkrNeed {
			if !done[t] {
				list = append(list, t)
			}
		}
		wsort.Slice(list, func(i, j int) bool { return list[i].String() < list[j].String() })
		for _, t := range list {
			done[t], more = true, true
			if src, ok := wrkrStub(t, len(done), imports); ok {
				body.WriteString(src)
			}
		}
	}
	head := "package guest\n\nimport (\n\twreflect \"reflect\"\n"
	paths := []string{}
	for p := range imports {
		paths = append(paths, p)
	}
	wsort.Strings(paths)
	for _, p := range paths {
		head += wfmt.Sprintf("\t%s %q\n", imports[p], p)
	}
	return head + ")\n\nvar _ wreflect.Type\n" + body.String()
}

func wrkrStub(t wreflect.Type, n int, imports map[string]string) (string, bool) {
	// (Only what this one needs is imported, and only when all of it can be named.)
	mine := map[string]string{}
	for p, a := range imports {
		mine[p] = a
	}
	face, ok := wrkrTypeName(t, mine)
	if !ok {
		return "", false
	}
	b := &wstrings.Builder{}
	wfmt.Fprintf(b, "\ntype wrkrStub%d struct{ g *wrkrGiven }\n\nfunc init() { wrkrStubs[wreflect.TypeOf((*%s)(nil)).Elem()] = func(g *wrkrGiven) interface{} { return wrkrStub%d{g} } }\n", n, face, n)
	for i := 0; i < t.NumMethod(); i++ {
		m := t.Method(i)
		if m.PkgPath != "" && m.PkgPath != wrkrOwn {
			return "", false
		}
		in, args, outs, types, back := []string{}, []string{}, []string{}, "", ""
		for j := 0; j < m.Type.NumIn(); j++ {
			p, dots := m.Type.In(j), ""
			if m.Type.IsVariadic() && j == m.Type.NumIn()-1 {
				p, dots = p.Elem(), "..."
			}
			s, ok := wrkrTypeName(p, mine)
			if !ok {
				return "", false
			}
			in = append(in, wfmt.Sprintf("a%d %s%s", j, dots, s))
			args = append(args, wfmt.Sprintf("a%d", j))
		}
		for j := 0; j < m.Type.NumOut(); j++ {
			s, ok := wrkrTypeName(m.Type.Out(j), mine)
			if !ok {
				return "", false
			}
			outs = append(outs, wfmt.Sprintf("r%d %s", j, s))
			types += wfmt.Sprintf(", wreflect.TypeOf((*%s)(nil)).Elem()", s)
			back += wfmt.Sprintf("\twreflect.ValueOf(&r%d).Elem().Set(out[%d])\n", j, j)
		}
		use := "out := "
		if len(outs) == 0 {
			use = ""
		}
		wfmt.Fprintf(b, "\nfunc (s wrkrStub%d) %s(%s) (%s) {\n\t%swrkrAsk(s.g, %q, []interface{}{%s}%s)\n%s\treturn\n}\n", n, m.Name, wstrings.Join(in, ", "), wstrings.Join(outs, ", "), use, m.Name, wstrings.Join(args, ", "), types, back)
	}
	for p, a := range mine {
		imports[p] = a
	}
	return b.String(), true
}

// How a type is written in this package, or false when it cannot be named here.
func wrkrTypeName(t wreflect.Type, imports map[string]string) (string, bool) {
	if t.Name() != "" {
		if t.PkgPath() == "" || t.PkgPath() == wrkrOwn {
			return t.Name(), !wstrings.Contains(t.Name(), "[")
		}
		path, name := t.PkgPath(), t.Name()
		if wstrings.Contains(name, "[") || name[0] < 'A' || name[0] > 'Z' || wstrings.HasPrefix(path, "vendor/") {
			return "", false
		}
		if at := wstrings.Index("/"+path+"/", "/internal/"); at >= 0 && !wstrings.HasPrefix("/"+wrkrOwn+"/", ("/" + path + "/")[:at+1]) {
			return "", false
		}
		if imports[path] == "" {
			imports[path] = wfmt.Sprintf("wp%d", len(imports))
		}
		return imports[path] + "." + name, true
	}
	switch t.Kind() {
	case wreflect.Ptr:
		s, ok := wrkrTypeName(t.Elem(), imports)
		return "*" + s, ok
	case wreflect.Slice:
		s, ok := wrkrTypeName(t.Elem(), imports)
		return "[]" + s, ok
	case wreflect.Array:
		s, ok := wrkrTypeName(t.Elem(), imports)
		return wfmt.Sprintf("[%d]%s", t.Len(), s), ok
	case wreflect.Map:
		k, ok := wrkrTypeName(t.Key(), imports)
		e, also := wrkrTypeName(t.Elem(), imports)
		return "map[" + k + "]" + e, ok && also
	case wreflect.Chan:
		s, ok := wrkrTypeName(t.Elem(), imports)
		return map[wreflect.ChanDir]string{wreflect.RecvDir: "<-chan ", wreflect.SendDir: "chan<- ", wreflect.BothDir: "chan "}[t.ChanDir()] + s, ok
	case wreflect.Func:
		in, out := []string{}, []string{}
		for i := 0; i < t.NumIn(); i++ {
			p, dots := t.In(i), ""
			if t.IsVariadic() && i == t.NumIn()-1 {
				p, dots = p.Elem(), "..."
			}
			s, ok := wrkrTypeName(p, imports)
			if !ok {
				return "", false
			}
			in = append(in, dots+s)
		}
		for i := 0; i < t.NumOut(); i++ {
			s, ok := wrkrTypeName(t.Out(i), imports)
			if !ok {
				return "", false
			}
			out = append(out, s)
		}
		return "func(" + wstrings.Join(in, ", ") + ") (" + wstrings.Join(out, ", ") + ")", true
	case wreflect.Interface:
		return "interface{}", t.NumMethod() == 0
	case wreflect.Struct:
		return "struct{}", t.NumField() == 0
	}
	return "", false
}

// ---- one call

type wrkrTarget struct {
	call wreflect.Value
	in   []wreflect.Type
}

func wrkrTargetOf(f wreflect.Value) wrkrTarget {
	in := []wreflect.Type{}
	for i := 0; i < f.Type().NumIn(); i++ {
		in = append(in, f.Type().In(i))
	}
	return wrkrTarget{f, in}
}

// The arguments of a call: one value per parameter, a missing one its zero.
func wrkrArgs(in []wreflect.Type, given []interface{}) ([]wreflect.Value, error) {
	out := []wreflect.Value{}
	for i, t := range in {
		var x interface{}
		if i < len(given) {
			x = given[i]
		}
		v, err := wrkrMake(t, x)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, nil
}

func wrkrInvoke(f wreflect.Value, args []wreflect.Value) []wreflect.Value {
	if f.Type().IsVariadic() {
		return f.CallSlice(args)
	}
	return f.Call(args)
}

// The functions of this package that make a type, the ones that ask for least first.
func wrkrMakers(t wreflect.Type) []wreflect.Value {
	names := []string{}
	for name, f := range wrkrFuncs {
		v := wreflect.ValueOf(f)
		if v.Type().NumOut() == 0 || v.Type().NumOut() > 2 || v.Type().NumOut() == 2 && v.Type().Out(1) != wrkrError {
			continue
		}
		if o := v.Type().Out(0); o != t && o != wreflect.PtrTo(t) {
			continue
		}
		names = append(names, name)
	}
	in := func(i int) int { return wreflect.TypeOf(wrkrFuncs[names[i]]).NumIn() }
	wsort.Slice(names, func(i, j int) bool { return in(i) < in(j) || in(i) == in(j) && names[i] < names[j] })
	out := []wreflect.Value{}
	for _, n := range names {
		out = append(out, wreflect.ValueOf(wrkrFuncs[n]))
	}
	return out
}

// The one that is used: the first that gives an object when it is asked with nothing special; none: the object is put
// together from its fields.
func wrkrMaker(t wreflect.Type) (made wreflect.Value, ok bool) {
	if m, known := wrkrMade[t]; known {
		return m, m.IsValid()
	}
	for _, f := range wrkrMakers(t) {
		row := wrkrGuard(func() wrkrMap {
			args, err := wrkrArgs(wrkrTargetOf(f).in, nil)
			if err != nil {
				return wrkrMap{}
			}
			out := wrkrInvoke(f, args)
			return wrkrMap{"nil": out[0].Kind() == wreflect.Ptr && out[0].IsNil()}
		}, 1000)
		if row["nil"] == false {
			made = f
			break
		}
	}
	wrkrMade[t] = made
	return made, made.IsValid()
}

var wrkrMade = map[wreflect.Type]wreflect.Value{}

func wrkrInstance(t wreflect.Type, ctor []interface{}) (wreflect.Value, error) {
	if maker, ok := wrkrMaker(t); ok {
		args, err := wrkrArgs(wrkrTargetOf(maker).in, ctor)
		if err != nil {
			return wreflect.Value{}, err
		}
		out := wrkrInvoke(maker, args)
		if len(out) == 2 && !out[1].IsNil() {
			return wreflect.Value{}, out[1].Interface().(error)
		}
		if out[0].Kind() == wreflect.Ptr {
			return out[0], nil
		}
		p := wreflect.New(t)
		p.Elem().Set(out[0])
		return p, nil
	}
	var x interface{} = wrkrMap{}
	if len(ctor) > 0 {
		x = ctor[0]
	}
	return wrkrMake(wreflect.PtrTo(t), x)
}

func wrkrGuard(run func() wrkrMap, ms float64) (row wrkrMap) {
	done := make(chan wrkrMap, 1)
	go func() {
		defer func() {
			if p := recover(); p != nil {
				if err, ok := p.(wruntime.Error); ok {
					p = err.Error()
				}
				done <- wrkrMap{"ok": false, "error": wrkrMap{"name": "panic", "message": wfmt.Sprint(p)}}
			}
		}()
		done <- run()
	}()
	select {
	case row = <-done:
	case <-wtime.After(wtime.Duration(ms) * wtime.Millisecond):
		row = wrkrMap{"timeout": true}
	}
	return row
}

func wrkrResults(out []wreflect.Value) wrkrMap {
	if n := len(out); n > 0 && out[n-1].Type() == wrkrError {
		if !out[n-1].IsNil() {
			return wrkrMap{"ok": false, "error": wrkrFault(out[n-1].Interface().(error))}
		}
		out = out[:n-1]
	}
	if len(out) == 0 {
		return wrkrMap{"ok": true, "value": nil}
	}
	if len(out) == 1 {
		return wrkrMap{"ok": true, "value": wrkrSer(out[0])}
	}
	return wrkrMap{"ok": true, "value": wrkrList(out)}
}

// One call: what it gives, written down. (What the writing takes is not the code's time.)
func wrkrCalled(f wreflect.Value, args []wreflect.Value, ms float64) (row wrkrMap, out []wreflect.Value) {
	if row := wrkrGuard(func() wrkrMap { out = wrkrInvoke(f, args); return wrkrMap{} }, ms); len(row) > 0 {
		return row, nil
	}
	row = wrkrGuard(func() wrkrMap { return wrkrResults(out) }, 30000)
	if row["timeout"] != nil {
		return wrkrMap{"ok": true, "value": wrkrMap{"$all": []interface{}{wrkrCut("a value that takes too long to be read")}}}, nil
	}
	return row, out
}

// What was printed since it was last asked, into the row.
func wrkrPrinted(row wrkrMap) {
	n, _ := wrkrSaid.Seek(0, wio.SeekCurrent)
	if n == 0 {
		return
	}
	if float64(n) > wrkrMostLetters {
		row["rest"] = wrkrCut("what it printed is too long to be compared")
	} else {
		b := make([]byte, n)
		wrkrSaid.ReadAt(b, 0)
		row["printed"] = wstrings.ToValidUTF8(string(b), "\uFFFD")
	}
	wrkrSaid.Truncate(0)
	wrkrSaid.Seek(0, wio.SeekStart)
}

func wrkrFiles() wrkrMap {
	out, size := wrkrMap{}, int64(0)
	wfilepath.Walk(wrkrWork, func(p string, info wos.FileInfo, err error) error {
		if err != nil || p == wrkrWork {
			return nil
		}
		rel, _ := wfilepath.Rel(wrkrWork, p)
		if info.IsDir() {
			out[wfilepath.ToSlash(rel)+"/"] = "folder"
			return nil
		}
		if on, err := wos.Stat(p); err != nil || !on.Mode().IsRegular() { // (a pipe has no end, and who reads it waits)
			out[wfilepath.ToSlash(rel)] = wrkrMap{"$": "file", "unread": true}
			return nil
		}
		if size += info.Size(); float64(size) > wrkrMostLetters {
			out[wfilepath.ToSlash(rel)] = wrkrCut("files too large to be compared")
			return nil
		}
		b, _ := wos.ReadFile(p)
		if wutf8.Valid(b) && wbytes.IndexByte(b, 0) < 0 {
			out[wfilepath.ToSlash(rel)] = string(b)
		} else {
			out[wfilepath.ToSlash(rel)] = wrkrMap{"$": "bytes", "size": info.Size(), "v": wbase64.StdEncoding.EncodeToString(b)}
		}
		return nil
	})
	return out
}

func wrkrList(args []wreflect.Value) []interface{} {
	out := []interface{}{}
	for _, a := range args {
		out = append(out, wrkrSer(a))
	}
	return out
}

// What a call leaves for later (a goroutine, a function that waits for its time) is part of what it does. All of it gets this
// long; then it is said to go on.
const wrkrLater = 250 * wtime.Millisecond

func wrkrLeft() int { return wruntime.NumGoroutine() + wtime.WrkrDue() }

// All that is left of a call since there were `before` is done; false when something still goes on.
func wrkrAfterwards(before int) bool {
	for i := wtime.Duration(0); wrkrLeft() > before; i += wtime.Millisecond {
		if i >= wrkrLater {
			return false
		}
		wtime.Sleep(wtime.Millisecond)
	}
	return true
}

var wrkrQuiet = 0 // how many calls gave nothing back and did nothing that is seen

// self: the object whose method it is.
func wrkrOnce(f wreflect.Value, args []wreflect.Value, ms float64, self wreflect.Value) wrkrMap {
	wrkrSameAgain()
	before := wrkrLeft()
	wrkrNoted()
	row, out := wrkrCalled(f, args, ms)
	if row["timeout"] == nil {
		later := wrkrLeft() > before
		done := wrkrAfterwards(before)
		effects := wrkrMap{"args": wrkrList(args)}
		if !done {
			effects["goesOn"] = "time"
		}
		if later && row["value"] != nil {
			if now := wrkrResults(out)["value"]; !wreflect.DeepEqual(now, row["value"]) {
				effects["after"] = now
			}
		}
		wrkrPast()
		wrkrMu.Lock()
		if len(wrkrAsked) > 0 {
			effects["calls"] = wrkrAsked
		}
		wrkrMu.Unlock()
		if files := wrkrFiles(); len(files) > 0 {
			effects["files"] = files
		}
		none := row["ok"] == true && f.Type().NumOut() == 0
		nothing := none && len(effects) == 1
		// (Of a method that gives nothing back, its object is where it shows what it did.)
		if none && self.IsValid() {
			effects["self"] = wrkrSer(self)
		}
		open, aside := wrkrChanged()
		effects["world"], effects["beside"] = open, wrkrMap{"$all": []interface{}{""}, "aside": aside}
		row["effects"] = effects
		said, _ := wrkrSaid.Seek(0, wio.SeekCurrent)
		if nothing && len(open) == 0 && len(aside) == 0 && said == 0 {
			wrkrQuiet++
		}
	}
	wrkrPrinted(row)
	if wrkrLibraries != nil {
		row["outward"] = wrkrNoted()
	}
	return row
}

// ---- what the project's code hands to code that is not the project's (guest-go.js saysCalls, saysSettings)

const wrkrMostNoted = 5000

var (
	wrkrLibraries map[string]bool // their packages; nil where nobody asks for this
	wrkrOutward   = []interface{}{}
	wrkrOutwardMu wsync.Mutex
)

// All that was noted since it was last asked.
func wrkrNoted() []interface{} {
	wrkrOutwardMu.Lock()
	defer wrkrOutwardMu.Unlock()
	all := wrkrOutward
	wrkrOutward = []interface{}{}
	return all
}

func wrkrNoteOut(name string, with []interface{}, free bool) {
	list := []interface{}{}
	for _, x := range with {
		list = append(list, wrkrSer(wreflect.ValueOf(x)))
	}
	note := wrkrMap{"what": name, "with": list}
	if free {
		note["free"] = true
	}
	wrkrOutwardMu.Lock()
	defer wrkrOutwardMu.Unlock()
	if n := len(wrkrOutward); n < wrkrMostNoted {
		wrkrOutward = append(wrkrOutward, note)
	} else if n == wrkrMostNoted {
		wrkrOutward = append(wrkrOutward, wrkrMap{"what": "", "with": []interface{}{}, "cut": true})
	}
}

func init() {
	wos.WrkrCalled = func(name string, with []interface{}) {
		// (Who called it: past this one, WrkrIn and the function itself. What a library calls of its own is its own affair.)
		pcs := make([]uintptr, 4)
		frames := wruntime.CallersFrames(pcs[:wruntime.Callers(4, pcs)])
		for {
			frame, more := frames.Next()
			if frame.File != "<autogenerated>" {
				if !wstrings.HasPrefix(frame.File, wrkrRoot+"/") || wstrings.Contains(frame.File, "/vendor/") || wstrings.Contains(wfilepath.Base(frame.File), "wrkr_") {
					return
				}
				break
			}
			if !more {
				return
			}
		}
		wrkrNoteOut(name, with, false)
	}
	wos.WrkrChanged = func(on interface{}, name string, now interface{}) {
		if on != nil {
			t := wreflect.TypeOf(on)
			for t.Kind() == wreflect.Ptr {
				t = t.Elem()
			}
			if !wrkrLibraries[t.PkgPath()] {
				return
			}
			name = t.Name() + "." + name
		}
		wrkrNoteOut(name, []interface{}{now}, true)
	}
}

// ---- what a call leaves in the world: the variables of the package and of those it uses, and the environment
//
// They are filled in by a table that is written beside this file. What a package further off holds is not looked at.

type wrkrVar struct {
	name string
	v    wreflect.Value
	own  bool // is it the package's own affair?
}

var (
	wrkrVars  []wrkrVar
	wrkrWorld = map[string][2]string{} // as others see it written, and what it keeps to itself, when this was last asked
	wrkrEnv   = wrkrEnviron()
)

func wrkrEnviron() map[string]string {
	all := map[string]string{}
	for _, x := range wos.Environ() {
		if at := wstrings.Index(x, "="); at > 0 {
			all[x[:at]] = x[at+1:]
		}
	}
	return all
}

func wrkrLacks(what string) bool {
	wrkrMu.Lock()
	defer wrkrMu.Unlock()
	for _, x := range wrkrLacking {
		if x == what {
			return false
		}
	}
	wrkrLacking = append(wrkrLacking, what)
	return true
}

// What is not as it was when this was last asked: by name what others can see, and a mark of what the package keeps to itself.
func wrkrChanged() (open, aside wrkrMap) {
	now, kept := map[string][2]string{}, []interface{}{}
	open, aside = wrkrMap{}, wrkrMap{}
	parts, letters := wrkrMostParts, wrkrMostLetters
	wrkrMostParts, wrkrMostLetters = 50000, 1000000 // (as much of one thing as is looked at after each call)
	defer func() { wrkrMostParts, wrkrMostLetters = parts, letters }()
	see := func(name string, v wreflect.Value, own bool) {
		told := wrkrSer(v)
		text, private := "", ""
		if m, ok := told.(wrkrMap); ok && m["aside"] != nil {
			a, _ := wjson.Marshal(m["aside"])
			b, _ := wjson.Marshal(wrkrMap{"$all": m["$all"]})
			text, private = string(b), string(a)
		} else {
			b, _ := wjson.Marshal(told)
			text = string(b)
		}
		if text == wrkrTooMuch {
			wrkrLacks("what " + name + " holds, which is too much to be looked at after each call")
		}
		// (Of what cannot be read, whether it is still the same one.)
		if k := v.Kind(); (k == wreflect.Func || k == wreflect.Chan) && !v.IsNil() {
			text += wfmt.Sprintf(" %d", v.Pointer())
		}
		now[name] = [2]string{text, private}
		was, ok := wrkrWorld[name]
		if ok && was == now[name] {
			return
		}
		if own || ok && was[0] == text {
			kept = append(kept, []interface{}{name, told})
		} else {
			open[name] = told
		}
	}
	for _, x := range wrkrVars {
		see(x.name, x.v, x.own)
	}
	env := wrkrEnviron()
	for name, x := range env {
		if was, ok := wrkrEnv[name]; !ok || was != x {
			see("os.Getenv("+name+")", wreflect.ValueOf(x), false)
		}
	}
	for name := range wrkrEnv {
		if _, ok := env[name]; !ok {
			see("os.Getenv("+name+")", wreflect.Value{}, false)
		}
	}
	for name := range wrkrWorld {
		if _, ok := now[name]; !ok {
			open[name] = nil
		}
	}
	if len(kept) > 0 {
		b, _ := wjson.Marshal(kept)
		aside["kept"] = wfmt.Sprintf("%x", wsha1.Sum(b))
	}
	wrkrWorld = now
	return open, aside
}

var wrkrTooMuch = func() string {
	b, _ := wjson.Marshal(wrkrMap{"$all": []interface{}{wrkrCut("a value too large to be written down")}})
	return string(b)
}()

// Each input finds the program where the first one did, and an empty folder.
func wrkrClear() {
	wos.Chdir(wrkrWork)
	list, _ := wos.ReadDir(wrkrWork)
	for _, e := range list {
		wos.RemoveAll(wfilepath.Join(wrkrWork, e.Name()))
	}
}

// ---- what is asked of it

func wrkrParse(x interface{}) interface{} {
	s, ok := x.(string)
	if !ok {
		return x
	}
	var v interface{}
	wjson.Unmarshal([]byte(s), &v)
	return v
}

func wrkrGivenOut(f wreflect.Value, ctor []interface{}) (map[string]wreflect.Value, []wreflect.Value, []wreflect.Value, error) {
	wrkrHanded = map[string]wreflect.Value{}
	args, err := wrkrArgs(wrkrTargetOf(f).in, ctor)
	if err != nil {
		return nil, nil, nil, err
	}
	out := wrkrInvoke(f, args)
	if len(out) > 0 {
		v := out[0]
		if v.Kind() == wreflect.Interface {
			v = v.Elem()
		}
		if v.Kind() == wreflect.Func && !v.IsNil() {
			wrkrHanded["()"] = v
		}
	}
	return wrkrHanded, out, args, nil
}

var (
	wrkrUsed  func(name string) wreflect.Value
	wrkrState func() interface{}
)

func wrkrFresh(op wrkrMap, path string) (err error) {
	defer func() {
		if p := recover(); p != nil {
			err = wfmt.Errorf("%v", p)
		}
	}()
	wrkrSameAgain()
	ctor, _ := wrkrParse(op["make"]).([]interface{})
	switch op["fresh"] {
	case "instance":
		obj, err := wrkrInstance(wrkrTypes[path], ctor)
		if err != nil {
			return err
		}
		wrkrUsed, wrkrState = obj.MethodByName, func() interface{} { return wrkrSer(obj) }
	case "answer":
		fns, out, args, err := wrkrGivenOut(wreflect.ValueOf(wrkrFuncs[path]), ctor)
		if err != nil {
			return err
		}
		wrkrUsed, wrkrState = func(n string) wreflect.Value { return fns[n] }, func() interface{} { return []interface{}{wrkrList(out), wrkrList(args)} }
	default:
		return werrors.New("a package cannot be loaded anew")
	}
	return nil
}

func wrkrReply(n int, op wrkrMap, ms float64) {
	row := func(i int, m wrkrMap) { m["call"], m["input"] = n, i; wrkrWrite(m) }
	path := ""
	if l, ok := op["path"].([]interface{}); ok && len(l) > 0 {
		path, _ = l[len(l)-1].(string)
	}
	method, _ := op["method"].(string)
	if op["fresh"] != nil {
		if err := wrkrFresh(op, path); err != nil {
			row(0, wrkrMap{"error": wrkrFault(err)})
			return
		}
		row(0, wrkrMap{"state": wrkrState()})
		return
	}
	if name, ok := op["step"].(string); ok {
		wrkrSameAgain()
		f := wrkrUsed(name)
		if !f.IsValid() {
			row(0, wrkrMap{"error": wrkrMap{"message": "there is no " + name}})
			return
		}
		given, _ := wrkrParse(op["args"]).([]interface{})
		args, err := wrkrArgs(wrkrTargetOf(f).in, given)
		step := wrkrMap{"call": name, "given": wrkrList(args)}
		if err != nil {
			step["error"] = wrkrFault(err)
		} else {
			before := wrkrLeft()
			row, _ := wrkrCalled(f, args, 1000)
			for k, v := range row {
				step[k] = v
			}
			if row["timeout"] == nil && !wrkrAfterwards(before) {
				step["goesOn"] = "time"
			}
		}
		wrkrPast()
		wrkrMu.Lock()
		step["asked"] = append([]interface{}{}, wrkrAsked...)
		wrkrMu.Unlock()
		step["state"] = wrkrState()
		row(0, wrkrMap{"step": step})
		return
	}
	var f wreflect.Value
	t := wrkrTypes[path]
	if method == "" && wrkrFuncs[path] != nil {
		f = wreflect.ValueOf(wrkrFuncs[path])
	} else if method != "" && t != nil {
		if m, ok := wreflect.PtrTo(t).MethodByName(method); ok {
			f = m.Func
		}
	}
	if !f.IsValid() {
		wrkrWrite(wrkrMap{"call": n, "missing": true})
		return
	}
	if op["shape"] != nil {
		k := wrkrMap{}
		in := wrkrTargetOf(f).in
		if inner, ok := op["inner"].(string); ok {
			made, _ := wrkrParse(op["make"]).([]interface{})
			in = nil
			wrkrGuard(func() wrkrMap {
				if fns, _, _, err := wrkrGivenOut(f, made); err == nil && fns[inner].IsValid() {
					in = wrkrTargetOf(fns[inner]).in
				}
				return nil
			}, ms)
		}
		if method != "" {
			in = in[1:]
			if maker, ok := wrkrMaker(t); ok {
				for i, p := range wrkrTargetOf(maker).in {
					k[wfmt.Sprintf("c%d", i)] = wrkrShape(p, 0)
				}
			} else {
				k["c0"] = wrkrShape(t, 0)
			}
		}
		for i, p := range in {
			k[wfmt.Sprint(i)] = wrkrShape(p, 0)
		}
		row(0, wrkrMap{"shape": wrkrMap{"k": k}, "typed": true, "arity": len(in)})
		return
	}
	inputs, _ := op["inputs"].([]interface{})
	for i, text := range inputs {
		wrkrClear()
		given := wrkrParse(text)
		call, args, obj := f, []wreflect.Value{}, wreflect.Value{}
		var err error
		made := func() wrkrMap {
			list, _ := given.([]interface{})
			if method != "" {
				m, _ := given.(wrkrMap)
				ctor, _ := m["ctor"].([]interface{})
				list, _ = m["args"].([]interface{})
				if obj, err = wrkrInstance(t, ctor); err != nil {
					return nil
				}
				if obj.IsNil() {
					err = werrors.New("no object")
					return nil
				}
				call = obj.MethodByName(method)
			}
			args, err = wrkrArgs(wrkrTargetOf(call).in, list)
			return nil
		}
		first := wrkrGuard(made, ms)
		if first == nil && err != nil {
			first = wrkrMap{"ok": false, "error": wrkrFault(err)}
		}
		if first == nil {
			wrkrQuiet = 0
			first = wrkrOnce(call, args, ms, obj)
			// The same call on the same objects once more: what the first one left in them shows only now.
			if first["timeout"] == nil {
				first["again"] = wrkrOnce(call, args, ms, obj)
			}
			if wrkrQuiet == 2 {
				left := first["again"].(wrkrMap)["effects"].(wrkrMap)
				if wrkrGuard(made, ms) == nil && err == nil && wreflect.DeepEqual(left["args"], wrkrList(args)) && (!obj.IsValid() || wreflect.DeepEqual(left["self"], wrkrSer(obj))) {
					first["still"] = true
				}
				wrkrChanged()
			}
		}
		row(i, first)
	}
}

func TestMain(*wtesting.M) {
	in := wbufio.NewReaderSize(wos.Stdin, 1<<16)
	next := func() wrkrMap {
		line, err := in.ReadBytes('\n')
		if err != nil {
			return nil
		}
		m := wrkrMap{}
		wjson.Unmarshal(line, &m)
		return m
	}
	job := next()
	wrkrKey, _ = job["key"].(string)
	wrkrRoot, _ = job["root"].(string)
	seed, _ := job["seed"].(float64)
	wrkrSeed = int64(seed)
	clock, _ := job["clock"].(wrkrMap)
	at, _ := clock["at"].(float64)
	step, _ := clock["step"].(float64)
	wrkrBegins, wrkrStep = int64(at)*1000000, int64(step)*1000
	most, _ := job["most"].(wrkrMap)
	wrkrMostParts, _ = most["parts"].(float64)
	wrkrMostLetters, _ = most["letters"].(float64)
	work, _ := job["work"].(string)
	wrkrWork, _ = wfilepath.EvalSymlinks(work)
	if wrkrWork == "" {
		wos.Exit(1)
	}
	wrkrTemp = wfilepath.Dir(wrkrWork)
	wrkrHold()
	first, calls := wsyscall.WrkrRefused()
	for _, x := range append(first, calls...) {
		wrkrWithout = append(wrkrWithout, "what comes after "+x+", which is refused while the packages are set up")
	}
	wrkrSaid, _ = wos.CreateTemp(wrkrTemp, "wrkr-calls-said-")
	wos.Stdout, wos.Stderr = wrkrSaid, wrkrSaid
	wlog.SetOutput(wrkrSaid)
	wos.Chdir(wrkrWork)
	ms, _ := job["timeoutMs"].(float64)
	if ms == 0 {
		ms = 3000
	}
	wrkrChanged()
	wrkrLacking = nil
	loaded := wrkrMap{"loaded": true, "held": wrkrWithout}
	if wrkrLibraries != nil {
		loaded["outward"] = []interface{}{} // (what the packages do while they are set up is not noted)
	}
	wrkrWrite(loaded)
	n := 0
	for op := next(); op != nil; op = next() {
		if op["stubs"] != nil {
			row := wrkrMap{"call": n, "input": 0, "stubs": wrkrStubSource()}
			wrkrWrite(row)
		} else {
			wrkrReply(n, op, ms)
		}
		wrkrWrite(wrkrMap{"done": n})
		n++
	}
	wos.Exit(0)
}

// Where a path leads, each link in it followed, also one that leads to nothing yet. (`..` counts from where a link leads, so it is not taken out before.)
func wrkrReal(at string, links int) string {
	if real, err := wfilepath.EvalSymlinks(at); err == nil {
		return real
	}
	up, name := wrkrSplit(at)
	if up == at {
		return at
	}
	if to, err := wos.Readlink(at); err == nil && links > 0 {
		if !wfilepath.IsAbs(to) {
			to = up + string(wfilepath.Separator) + to
		}
		return wrkrReal(to, links-1)
	}
	return wfilepath.Join(wrkrReal(up, links), name)
}

// The folder a path names something in, and the name. (As it stands: filepath.Dir would take out `..`.)
func wrkrSplit(at string) (string, string) {
	end := len(at)
	for end > 0 && wos.IsPathSeparator(at[end-1]) {
		end--
	}
	start := end
	for start > 0 && !wos.IsPathSeparator(at[start-1]) {
		start--
	}
	if start <= len(wfilepath.VolumeName(at))+1 {
		if start == end {
			return at, ""
		}
		return at[:start], at[start:end]
	}
	return at[:start-1], at[start:end]
}

// Is it in the guest's own folder, by its name and by what it leads to? (A link is followed, or not: what is asked for does not say.)
func wrkrInside(path string) bool {
	at := path
	if !wfilepath.IsAbs(at) {
		here, err := wos.Getwd()
		if err != nil {
			return false
		}
		at = here + string(wfilepath.Separator) + at
	}
	up, name := wrkrSplit(at)
	for _, real := range []string{wfilepath.Join(wrkrReal(up, 40), name), wrkrReal(at, 40)} {
		if rel, err := wfilepath.Rel(wrkrTemp, real); err != nil || rel == ".." || wstrings.HasPrefix(rel, ".."+string(wfilepath.Separator)) {
			return false
		}
	}
	return true
}

// The held clock, and what the standard library asks before it lets anything out (guest-go.js puts the questions there).
func wrkrHold() {
	wtime.WrkrSet(wrkrBegins, wrkrStep)
	wfmt.WrkrPlace = wrkrNumber
	wsyscall.WrkrMay = func(op, what string) bool {
		if op == "program" {
			wrkrNote("start a program", what)
			wrkrKept("what comes after a program, which is not started here")
			return false
		}
		if op == "connect" || op == "sendto" || op == "sendmsg" {
			file := wstrings.TrimPrefix(what, "file:")
			if what == "" || file != what && wrkrInside(file) {
				return true
			}
			if file == what {
				address := wstrings.TrimPrefix(what, "udp:")
				return wrkrNear(address != what, address)
			}
			wrkrNote(op, file)
			wrkrKept("what another program on this computer answers, which is not asked here")
			return false
		}
		if op == "bind" && what == "" || op == "openat" && what == wos.DevNull || wrkrInside(what) {
			return true
		}
		wrkrNote(op, what)
		wrkrKept("what was to be written outside the temp folder")
		return false
	}
	wnet.WrkrMay = func(network, address string) bool {
		packets := wstrings.HasPrefix(network, "udp")
		// (A file is asked for further down.)
		if wstrings.HasPrefix(network, "unix") || wrkrLocal(address) && wrkrListens(packets, address) {
			return true
		}
		// (What goes through a connection is only known of a request.)
		wrkrMu.Lock()
		told := wrkrTold[address]
		wrkrMu.Unlock()
		if !told {
			wrkrLacks("what was to be sent to " + address)
		}
		return wrkrNear(packets, address)
	}
	wnet.WrkrName = func() {
		wrkrKept("what comes after a question for a name, which is not asked here")
	}
}

// Does this program itself listen there? At any other place on this computer a proxy can lead out, and a database would be given invented
// values. (An address that cannot be read is asked for again further down.)
func wrkrNear(packets bool, address string) bool {
	host, _, err := wnet.SplitHostPort(address)
	if err != nil && wnet.ParseIP(address) != nil {
		host, err = address, nil // (an address without a port)
	}
	if err != nil || wrkrLocal(address) && wrkrListens(packets, address) {
		return true
	}
	if wrkrLocal(address) {
		host = address
	}
	wrkrNote("connect", address)
	wrkrKept("what comes after a connection to " + host + ", which is refused here")
	return false
}

func wrkrLocal(address string) bool {
	host, _, _ := wnet.SplitHostPort(address)
	at := wnet.ParseIP(host)
	return host == "" || host == "localhost" || at.IsLoopback() || at.IsUnspecified()
}

// Is it the port of a socket that this program has open? The system says which those are.
func wrkrListens(packets bool, address string) bool {
	_, port, err := wnet.SplitHostPort(address)
	if err != nil {
		return false
	}
	open, _ := wos.ReadDir("/proc/self/fd")
	for _, x := range open {
		fd, err := wstrconv.Atoi(x.Name())
		if err != nil {
			continue
		}
		if kind, err := wsyscall.GetsockoptInt(fd, wsyscall.SOL_SOCKET, wsyscall.SO_TYPE); err != nil || packets != (kind != wsyscall.SOCK_STREAM) {
			continue
		}
		own := 0
		switch at, _ := wsyscall.Getsockname(fd); a := at.(type) {
		case *wsyscall.SockaddrInet4:
			own = a.Port
		case *wsyscall.SockaddrInet6:
			own = a.Port
		}
		if own != 0 && wstrconv.Itoa(own) == port {
			return true
		}
	}
	return false
}
