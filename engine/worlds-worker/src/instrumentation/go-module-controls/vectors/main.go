// Command vectors runs every control-runtime conformance vector against the Go
// guest control runtime, as packages/contracts/conformance/README.md
// ("Passing the suite in another language") describes, and prints one PASS or
// FAIL line per vector. It exits non-zero when any vector fails.
//
// The runtime package is supplied by a build overlay, exactly as it is
// compiled into a program under test:
//
//	{"Replace": {"<this dir>/worldscontrols/controls.go": "<this dir>/../controls.go"}}
//	go run -overlay=overlay.json . <vector directory>
//
// packages/worker/test/module-guest-go-vectors.test.mjs does this.
package main

import (
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	controls "worlds.local/vectors/worldscontrols"
)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: vectors <control-runtime vector directory>")
		os.Exit(2)
	}
	files, err := filepath.Glob(filepath.Join(os.Args[1], "*.json"))
	if err != nil || len(files) == 0 {
		fmt.Fprintln(os.Stderr, "no vectors found in", os.Args[1])
		os.Exit(2)
	}
	sort.Strings(files)
	failed := 0
	for _, file := range files {
		name := strings.TrimSuffix(filepath.Base(file), ".json")
		failures, audit := runFile(file)
		if len(failures) == 0 {
			fmt.Printf("PASS %s\n", name)
			continue
		}
		failed++
		fmt.Printf("FAIL %s\n", name)
		for _, failure := range failures {
			fmt.Printf("  %s\n", failure)
		}
		if audit != nil {
			text, _ := controls.Stringify(audit)
			fmt.Printf("  actual audit: %s\n", text)
		}
	}
	fmt.Printf("%d of %d vectors passed\n", len(files)-failed, len(files))
	if failed > 0 {
		os.Exit(1)
	}
}

func runFile(file string) (failures []string, audit any) {
	defer func() {
		if cause := recover(); cause != nil {
			failures = append(failures, fmt.Sprintf("runner panic: %v", cause))
		}
	}()
	data, err := os.ReadFile(file)
	if err != nil {
		return []string{err.Error()}, nil
	}
	parsed, err := controls.ParseJSON(data)
	if err != nil {
		return []string{err.Error()}, nil
	}
	return runVector(parsed.(*controls.Object))
}

func get(o *controls.Object, key string) any {
	value, _ := o.Get(key)
	return value
}

func has(o *controls.Object, key string) bool {
	_, ok := o.Get(key)
	return ok
}

func stringList(value any) []string {
	items, _ := value.([]any)
	out := make([]string, 0, len(items))
	for _, item := range items {
		out = append(out, item.(string))
	}
	return out
}

type outcome struct {
	kind  string // returns, throws, resolves, rejects, pending
	value any
}

func runVector(vector *controls.Object) ([]string, any) {
	var failures []string
	options := controls.Options{}
	if now, ok := get(vector, "now").(string); ok {
		at, err := time.Parse(time.RFC3339Nano, now)
		if err != nil {
			return []string{"now is not an ISO time"}, nil
		}
		options.Now = func() time.Time { return at }
	}
	var temporal *controls.Temporal
	if get(vector, "temporal") == true {
		temporal = controls.NewTemporal()
		options.Temporal = temporal
	}
	rt := controls.New(get(vector, "plan"), options)
	names := map[string]any{}
	handles := map[string]*controls.Future{}
	for index, raw := range get(vector, "calls").([]any) {
		step := raw.(*controls.Object)
		op := get(step, "op").(string)
		where := fmt.Sprintf("calls[%d] (%s)", index, op)
		switch op {
		case "enter":
			rt.Enter(get(step, "stageId").(string), stringList(get(step, "causes")))
		case "release":
			if temporal != nil {
				temporal.Release(get(step, "gate").(string))
			}
		case "turns":
			rt.Turns(int(get(step, "count").(float64)))
		case "mutate":
			target := names[get(step, "target").(string)]
			path := get(step, "path").([]any)
			for _, part := range path[:len(path)-1] {
				target = member(target, part)
			}
			last := path[len(path)-1]
			switch t := target.(type) {
			case *controls.Object:
				t.Set(key(last), clone(get(step, "value")))
			case []any:
				t[int(last.(float64))] = clone(get(step, "value"))
			}
		case "hydrate":
			var result outcome
			var value any
			var err error
			if has(step, "stageId") {
				value, err = rt.HydrateAt(get(step, "value"), get(step, "stageId").(string), stringList(get(step, "causes")))
			} else {
				value, err = rt.Hydrate(get(step, "value"))
			}
			if err != nil {
				result = outcome{"throws", err.Error()}
			} else {
				result = outcome{"returns", value}
				names[get(step, "as").(string)] = value
			}
			failures = check(failures, where, get(step, "expect").(*controls.Object), result)
		case "call":
			result := call(names, step)
			if future, ok := result.value.(*controls.Future); ok && result.kind == "promise" {
				if handle, ok := get(step, "handle").(string); ok {
					handles[handle] = future
					result = outcome{"pending", nil}
				} else {
					result = settle(future)
				}
			}
			failures = check(failures, where, get(step, "expect").(*controls.Object), result)
			if as, ok := get(step, "as").(string); ok && (result.kind == "returns" || result.kind == "resolves") {
				names[as] = result.value
			}
		case "await":
			future, ok := handles[get(step, "handle").(string)]
			if !ok {
				failures = append(failures, where+": unknown handle")
				continue
			}
			result := settle(future)
			failures = check(failures, where, get(step, "expect").(*controls.Object), result)
			if as, ok := get(step, "as").(string); ok && result.kind == "resolves" {
				names[as] = result.value
			}
		default:
			failures = append(failures, where+": unknown op")
		}
	}
	audit := rt.Audit()
	if !equal(audit, get(vector, "expectedAudit")) {
		failures = append(failures, "audit differs from expectedAudit")
	}
	return failures, audit
}

func key(part any) string {
	if s, ok := part.(string); ok {
		return s
	}
	return controls.Number(part.(float64))
}

// member is JavaScript property access on a plain value.
func member(value any, part any) any {
	switch v := value.(type) {
	case *controls.Object:
		item, ok := v.Get(key(part))
		if !ok {
			return controls.Undefined
		}
		return item
	case []any:
		var index float64 = -1
		if f, ok := part.(float64); ok {
			index = f
		} else if _, err := fmt.Sscanf(key(part), "%g", &index); err != nil || controls.Number(index) != key(part) {
			index = -1
		}
		if index >= 0 && index < float64(len(v)) && index == math.Trunc(index) {
			return v[int(index)]
		}
	}
	return controls.Undefined
}

func call(names map[string]any, step *controls.Object) outcome {
	callee, ok := names[get(step, "target").(string)]
	if !ok {
		return outcome{"throws", "vector names unknown reference"}
	}
	for _, part := range get(step, "path").([]any) {
		if ref, ok := callee.(*controls.Reference); ok {
			next, err := ref.Get(key(part))
			if err != nil {
				return outcome{"throws", err.Error()}
			}
			callee = next
			continue
		}
		if callee == nil || callee == controls.Undefined {
			return outcome{"throws", "cannot read a property of null or undefined"}
		}
		callee = member(callee, part)
	}
	ref, ok := callee.(*controls.Reference)
	if !ok {
		return outcome{"throws", "callee is not a function"}
	}
	args := decodeArguments(get(step, "arguments")).([]any)
	var value any
	var err error
	if get(step, "construct") == true {
		value, err = ref.New(args...)
	} else {
		value, err = ref.Call(args...)
	}
	if err != nil {
		return outcome{"throws", err.Error()}
	}
	if _, ok := value.(*controls.Future); ok {
		return outcome{"promise", value}
	}
	return outcome{"returns", value}
}

func settle(future *controls.Future) outcome {
	value, err := future.Await()
	if err == controls.ErrStalled {
		return outcome{"stalled", nil}
	}
	if err != nil {
		return outcome{"rejects", err.Error()}
	}
	return outcome{"resolves", value}
}

func check(failures []string, where string, expected *controls.Object, actual outcome) []string {
	kind := expected.Keys()[0]
	want := get(expected, kind)
	if kind != actual.kind {
		text, _ := controls.Stringify(encode(actual.value))
		return append(failures, fmt.Sprintf("%s: expected %s but got %s %s", where, kind, actual.kind, text))
	}
	if kind == "pending" || ((kind == "throws" || kind == "rejects") && want == nil) {
		return failures
	}
	got := actual.value
	if kind == "returns" || kind == "resolves" {
		got = encode(got)
	}
	if !equal(got, want) {
		wantText, _ := controls.Stringify(want)
		gotText, _ := controls.Stringify(got)
		return append(failures, fmt.Sprintf("%s: expected %s %s but got %s", where, kind, wantText, gotText))
	}
	return failures
}

// encode turns references into {"$controlReference": true} and undefined into
// {"$undefined": true}, as the reference interpreter does.
func encode(value any) any {
	switch v := value.(type) {
	case *controls.Reference:
		return marker("$controlReference")
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = encode(item)
		}
		return out
	case *controls.Object:
		out := controls.NewObject()
		for _, k := range v.Keys() {
			out.Set(k, encode(get(v, k)))
		}
		return out
	}
	if value == controls.Undefined {
		return marker("$undefined")
	}
	return value
}

func marker(name string) *controls.Object {
	o := controls.NewObject()
	o.Set(name, true)
	return o
}

// decodeArguments turns {"$nonJson": kind} into the nearest Go value that is
// not canonical JSON: the runtime's Undefined, NaN, +Inf, a func, a complex
// number (for a bigint) and an object that contains itself.
func decodeArguments(value any) any {
	switch v := value.(type) {
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = decodeArguments(item)
		}
		return out
	case *controls.Object:
		if kind, ok := get(v, "$nonJson").(string); ok && v.Len() == 1 {
			switch kind {
			case "undefined":
				return controls.Undefined
			case "nan":
				return math.NaN()
			case "infinity":
				return math.Inf(1)
			case "function":
				return func() {}
			case "bigint":
				return complex(1, 0)
			case "cycle":
				cycle := controls.NewObject()
				cycle.Set("name", "cycle")
				cycle.Set("self", cycle)
				return cycle
			}
			panic("unknown $nonJson value " + kind)
		}
		out := controls.NewObject()
		for _, k := range v.Keys() {
			out.Set(k, decodeArguments(get(v, k)))
		}
		return out
	}
	return value
}

func clone(value any) any {
	switch v := value.(type) {
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = clone(item)
		}
		return out
	case *controls.Object:
		out := controls.NewObject()
		for _, k := range v.Keys() {
			out.Set(k, clone(get(v, k)))
		}
		return out
	}
	return value
}

// equal is node:util isDeepStrictEqual over decoded JSON: object key order
// does not matter, 0 and -0 differ, undefined equals only undefined.
func equal(a, b any) bool {
	switch x := a.(type) {
	case *controls.Object:
		y, ok := b.(*controls.Object)
		if !ok || x.Len() != y.Len() {
			return false
		}
		for _, k := range x.Keys() {
			other, ok := y.Get(k)
			if !ok || !equal(get(x, k), other) {
				return false
			}
		}
		return true
	case []any:
		y, ok := b.([]any)
		if !ok || len(x) != len(y) {
			return false
		}
		for i := range x {
			if !equal(x[i], y[i]) {
				return false
			}
		}
		return true
	case float64:
		y, ok := b.(float64)
		return ok && x == y && math.Signbit(x) == math.Signbit(y)
	}
	return a == b
}
