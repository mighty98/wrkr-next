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
	wstrings "strings"
	wsync "sync"
	wtesting "testing"
	wtime "time"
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

var (
	wrkrOwn     = wreflect.TypeOf(wrkrHere{}).PkgPath()
	wrkrError   = wreflect.TypeOf((*error)(nil)).Elem()
	wrkrOut     = wos.Stdout
	wrkrSaid    *wos.File
	wrkrRoot    string
	wrkrWork    string
	wrkrTemp    string
	wrkrMu      wsync.Mutex
	wrkrAsked   []interface{}
	wrkrHanded  = map[string]wreflect.Value{}
	wrkrNeed    = map[wreflect.Type]bool{}
	wrkrClock   = wtime.Date(2025, 1, 15, 12, 0, 0, 0, wtime.UTC)
)

func wrkrWrite(row wrkrMap) {
	b, err := wjson.Marshal(row)
	if err != nil {
		b, _ = wjson.Marshal(wrkrMap{"call": row["call"], "input": row["input"], "ok": false, "error": wrkrMap{"name": "unreadable", "message": err.Error()}})
	}
	wrkrOut.Write(append(b, '\n'))
}

func wrkrNote(name string, with ...interface{}) {
	list := []interface{}{}
	for _, x := range with {
		list = append(list, wrkrSer(wreflect.ValueOf(x), 0))
	}
	wrkrMu.Lock()
	defer wrkrMu.Unlock()
	if len(wrkrAsked) < 5000 {
		wrkrAsked = append(wrkrAsked, wrkrMap{"call": name, "with": list})
	}
}

type wrkrDice struct{ r *wrand.Rand }

func (d wrkrDice) Read(b []byte) (int, error) { return d.r.Read(b) }

func wrkrSameAgain() {
	wrand.Seed(0x2f6b3a1d)
	wcrand.Reader = wrkrDice{wrand.New(wrand.NewSource(0x2f6b3a1d))}
	wrkrMu.Lock()
	wrkrAsked = nil
	wrkrMu.Unlock()
}

// ---- what came back

func wrkrSer(v wreflect.Value, d int) interface{} {
	if !v.IsValid() {
		return nil
	}
	if wrkrParts++; d == 0 {
		wrkrParts = 0
	}
	if d > 10 || wrkrParts > 2000 { // things that point at each other have no end
		return wrkrMap{"$": "deep"}
	}
	name := v.Type().Name()
	if v.CanInterface() && v.Kind() != wreflect.Interface && !(v.Kind() == wreflect.Ptr && v.IsNil()) {
		switch x := v.Interface().(type) {
		case wtime.Time:
			return wrkrMap{"$": "Date", "v": x.Format(wtime.RFC3339Nano)}
		case wreflect.Type:
			return wrkrMap{"$": "class", "name": x.String()}
		case error:
			return wrkrFault(x)
		case []byte:
			if len(x) > 6000 {
				x = x[:6000]
			}
			if wrkrText(x) {
				return wrkrMap{"$": "bytes", "text": string(x)}
			}
			return wrkrMap{"$": "bytes", "v": wbase64.StdEncoding.EncodeToString(x)}
		case *wbytes.Buffer:
			return wrkrMap{"$": "Buffer", "v": x.String()}
		}
	}
	switch v.Kind() {
	case wreflect.Bool:
		return v.Bool()
	case wreflect.Int, wreflect.Int8, wreflect.Int16, wreflect.Int32, wreflect.Int64:
		return v.Int()
	case wreflect.Uint, wreflect.Uint8, wreflect.Uint16, wreflect.Uint32, wreflect.Uint64, wreflect.Uintptr:
		return v.Uint()
	case wreflect.Float32, wreflect.Float64:
		if f := v.Float(); wmath.IsNaN(f) || wmath.IsInf(f, 0) {
			return wrkrMap{"$": wfmt.Sprint(f)}
		}
		return v.Float()
	case wreflect.String:
		s := v.String()
		if len(s) > 20000 {
			s = s[:20000] + wfmt.Sprintf("...(%d)", len(s))
		}
		return s
	case wreflect.Interface:
		return wrkrSer(v.Elem(), d)
	case wreflect.Ptr:
		if v.IsNil() {
			return nil
		}
		return wrkrSer(v.Elem(), d+1)
	case wreflect.Slice, wreflect.Array:
		out := []interface{}{}
		for i := 0; i < v.Len() && i < 500; i++ {
			out = append(out, wrkrSer(v.Index(i), d+1))
		}
		return out
	case wreflect.Map:
		out := wrkrMap{}
		for i, k := range v.MapKeys() {
			if i < 300 {
				out[wfmt.Sprint(wrkrSer(k, d+1))] = wrkrSer(v.MapIndex(k), d+1)
			}
		}
		return out
	case wreflect.Func:
		if v.IsNil() {
			return nil
		}
		return wrkrMap{"$": "function", "name": ""}
	case wreflect.Struct:
		out, shown := wrkrMap{}, false
		for i := 0; i < v.NumField(); i++ {
			if f := v.Type().Field(i); f.PkgPath == "" {
				out[f.Name], shown = wrkrSer(v.Field(i), d+1), true
			}
		}
		// (One that shows no field says what it is as text, when it can.)
		if !shown && v.NumField() > 0 {
			p := v
			if v.CanAddr() {
				p = v.Addr()
			}
			if p.CanInterface() {
				if s, ok := p.Interface().(wfmt.Stringer); ok {
					return wrkrMap{"$": name, "v": s.String()}
				}
			}
		}
		if name == "" {
			return out
		}
		return wrkrMap{"$": name, "v": out}
	case wreflect.Chan:
		return wrkrMap{"$": "channel"}
	}
	return wrkrMap{"$": v.Kind().String()}
}

func wrkrText(b []byte) bool {
	for _, c := range b {
		if c == 0 || c >= 0x80 {
			return false
		}
	}
	return true
}

func wrkrFault(err error) wrkrMap {
	return wrkrMap{"$": "Error", "name": wstrings.TrimPrefix(wreflect.TypeOf(err).String(), "*"), "message": err.Error()}
}

// ---- what the code is given

// The answers of the methods of one given object: { method: { $f, a } }.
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

var wrkrParts int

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
			f := wrkrFault(out[n-1].Interface().(error))
			delete(f, "$")
			return wrkrMap{"ok": false, "error": f}
		}
		out = out[:n-1]
	}
	if len(out) == 0 {
		return wrkrMap{"ok": true, "value": nil}
	}
	if len(out) == 1 {
		return wrkrMap{"ok": true, "value": wrkrSer(out[0], 0)}
	}
	list := []interface{}{}
	for _, v := range out {
		list = append(list, wrkrSer(v, 0))
	}
	return wrkrMap{"ok": true, "value": list}
}

func wrkrPrinted() string {
	at, _ := wrkrSaid.Seek(0, wio.SeekCurrent)
	b := make([]byte, 4000)
	n, _ := wrkrSaid.ReadAt(b, 0)
	if at > 0 {
		wrkrSaid.Truncate(0)
		wrkrSaid.Seek(0, wio.SeekStart)
	}
	return wstrings.TrimSpace(string(b[:n]))
}

func wrkrFiles() wrkrMap {
	out := wrkrMap{}
	wfilepath.Walk(wrkrWork, func(p string, info wos.FileInfo, err error) error {
		if err != nil || p == wrkrWork || len(out) >= 40 {
			return nil
		}
		rel, _ := wfilepath.Rel(wrkrWork, p)
		if info.IsDir() {
			out[wfilepath.ToSlash(rel)+"/"] = "folder"
			return nil
		}
		b, _ := wos.ReadFile(p)
		if len(b) > 6000 {
			b = b[:6000]
		}
		if wrkrText(b) {
			out[wfilepath.ToSlash(rel)] = string(b)
		} else {
			out[wfilepath.ToSlash(rel)] = wrkrMap{"$": "bytes", "size": info.Size()}
		}
		return nil
	})
	return out
}

func wrkrList(args []wreflect.Value) []interface{} {
	out := []interface{}{}
	for _, a := range args {
		out = append(out, wrkrSer(a, 0))
	}
	return out
}

func wrkrOnce(f wreflect.Value, args []wreflect.Value, ms float64) wrkrMap {
	wrkrSameAgain()
	row := wrkrGuard(func() wrkrMap { return wrkrResults(wrkrInvoke(f, args)) }, ms)
	if row["timeout"] == nil {
		effects := wrkrMap{"args": wrkrList(args)}
		wrkrMu.Lock()
		if len(wrkrAsked) > 0 {
			effects["calls"] = wrkrAsked
		}
		wrkrMu.Unlock()
		if files := wrkrFiles(); len(files) > 0 {
			effects["files"] = files
		}
		row["effects"] = effects
	}
	if said := wrkrPrinted(); said != "" {
		row["printed"] = said
	}
	return row
}

func wrkrClear() {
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
		wrkrUsed, wrkrState = obj.MethodByName, func() interface{} { return wrkrSer(obj, 0) }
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
			for k, v := range wrkrGuard(func() wrkrMap { return wrkrResults(wrkrInvoke(f, args)) }, 1000) {
				step[k] = v
			}
		}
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
		call, args := f, []wreflect.Value{}
		var err error
		first := wrkrGuard(func() wrkrMap {
			list, _ := given.([]interface{})
			if method != "" {
				m, _ := given.(wrkrMap)
				ctor, _ := m["ctor"].([]interface{})
				list, _ = m["args"].([]interface{})
				var obj wreflect.Value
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
		}, ms)
		if first == nil && err != nil {
			first = wrkrMap{"ok": false, "error": wrkrFault(err)}
		}
		if first == nil {
			first = wrkrOnce(call, args, ms)
			// The same call on the same objects once more: what the first one left in them shows only now.
			if first["timeout"] == nil {
				first["again"] = wrkrOnce(call, args, ms)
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
	wrkrRoot, _ = job["root"].(string)
	wrkrTemp = wos.TempDir()
	if real, err := wfilepath.EvalSymlinks(wrkrTemp); err == nil {
		wrkrTemp = real
	}
	work, err := wos.MkdirTemp(wrkrTemp, "wrkr-calls-")
	if err != nil {
		wos.Exit(1)
	}
	wrkrWork = work
	wrkrWrite(wrkrMap{"work": work})
	wrkrSaid, _ = wos.CreateTemp(wrkrTemp, "wrkr-calls-said-")
	wos.Stdout, wos.Stderr = wrkrSaid, wrkrSaid
	wlog.SetOutput(wrkrSaid)
	wos.Chdir(work)
	wrkrHold()
	ms, _ := job["timeoutMs"].(float64)
	if ms == 0 {
		ms = 3000
	}
	wrkrWrite(wrkrMap{"loaded": true})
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
	name := wrkrSaid.Name()
	wrkrSaid.Close()
	wos.Chdir(wrkrTemp)
	wos.Remove(name)
	wos.RemoveAll(work)
	wos.Exit(0)
}

// The held clock, and what the standard library asks before it lets anything out (guest-go.js puts the questions there).
func wrkrHold() {
	wtime.WrkrNow = wrkrClock.UnixNano()
	wos.WrkrMay = func(op, path string) bool {
		if op == "start" {
			wrkrNote("start a program", path)
			return false
		}
		if path == wos.DevNull {
			return true
		}
		at, err := wfilepath.Abs(path)
		if err != nil {
			return false
		}
		if real, err := wfilepath.EvalSymlinks(wfilepath.Dir(at)); err == nil {
			at = wfilepath.Join(real, wfilepath.Base(at))
		}
		rel, err := wfilepath.Rel(wrkrTemp, at)
		return err == nil && rel != ".." && !wstrings.HasPrefix(rel, ".."+string(wfilepath.Separator))
	}
	wnet.WrkrMay = func(address string) bool {
		host, _, err := wnet.SplitHostPort(address)
		if err != nil || host == "" || host == "localhost" || wnet.ParseIP(host).IsLoopback() {
			return true
		}
		wrkrNote("connect", address)
		return false
	}
}
