// Package worldscontrols is the Go guest control runtime of Worlds
// module worlds. It answers a product's calls across a cut module boundary
// from an admitted control plan and keeps the audit the cross-language
// control-runtime conformance vectors define
// (packages/contracts/conformance/README.md). The JavaScript runtime in
// packages/contracts/src/controls.mjs is the reference; this file reproduces
// its semantics exactly, including JavaScript's value model where it shows:
// object key order, number text, UTF-16 string lengths and undefined.
//
// The package is compiled into the program under test through a build
// overlay. At init, when WORLDS_MODULE_PLAN names a module guest plan, it
// creates the runtime and generated call-site wrappers answer through
// CallInto; the audit is written to WORLDS_MODULE_AUDIT after every
// change. Without the plan nothing is installed and CallInto fails.
//
// It uses only the standard library and Go 1.22 APIs.
package worldscontrols

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"reflect"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// ---------------------------------------------------------------------------
// Values
//
// A value is decoded JSON: nil, bool, float64, string, []any or *Object, plus
// Undefined (JavaScript's absent value) and *Reference (a control reference)
// where the reference runtime can produce them. Strings may carry lone UTF-16
// surrogates encoded as WTF-8, so JSON text round-trips exactly.

type undefinedValue struct{}

// MarshalJSON rejects undefined: it is not JSON.
func (undefinedValue) MarshalJSON() ([]byte, error) {
	return nil, errors.New("undefined is not JSON")
}

// Undefined is JavaScript's absent value (for example an argument expression
// that selects a missing argument). JSON text omits it from objects.
var Undefined any = undefinedValue{}

// Object is a JSON object with JavaScript's own-key order: array-index keys
// first in ascending numeric order, then every other key in insertion order.
type Object struct {
	keys   []string
	values map[string]any
}

// NewObject returns an empty object.
func NewObject() *Object { return &Object{values: map[string]any{}} }

// Keys returns the object's keys in JavaScript own-key order.
func (o *Object) Keys() []string { return append([]string(nil), o.keys...) }

// Len returns the number of keys.
func (o *Object) Len() int { return len(o.keys) }

// Get returns the value under key.
func (o *Object) Get(key string) (any, bool) {
	value, ok := o.values[key]
	return value, ok
}

// Set sets key, keeping the position of an existing key.
func (o *Object) Set(key string, value any) {
	if _, ok := o.values[key]; ok {
		o.values[key] = value
		return
	}
	o.values[key] = value
	if index, ok := arrayIndex(key); ok {
		position := 0
		for position < len(o.keys) {
			other, isIndex := arrayIndex(o.keys[position])
			if !isIndex || other > index {
				break
			}
			position++
		}
		o.keys = append(o.keys, "")
		copy(o.keys[position+1:], o.keys[position:])
		o.keys[position] = key
		return
	}
	o.keys = append(o.keys, key)
}

// Delete removes key and reports whether it existed.
func (o *Object) Delete(key string) bool {
	if _, ok := o.values[key]; !ok {
		return false
	}
	delete(o.values, key)
	for i, k := range o.keys {
		if k == key {
			o.keys = append(o.keys[:i], o.keys[i+1:]...)
			break
		}
	}
	return true
}

// MarshalJSON writes the object as JSON in its own key order. It fails for a
// value JSON cannot hold (undefined, references, non-finite numbers), so a
// call argument that contains one is not canonical JSON.
func (o *Object) MarshalJSON() ([]byte, error) {
	var b strings.Builder
	if err := writeStrict(&b, o); err != nil {
		return nil, err
	}
	return []byte(b.String()), nil
}

func (o *Object) get(key string) any {
	if value, ok := o.values[key]; ok {
		return value
	}
	return Undefined
}

func obj(pairs ...any) *Object {
	o := NewObject()
	for i := 0; i < len(pairs); i += 2 {
		o.Set(pairs[i].(string), pairs[i+1])
	}
	return o
}

func arrayIndex(key string) (uint64, bool) {
	if key == "" || len(key) > 10 || (len(key) > 1 && key[0] == '0') {
		return 0, false
	}
	var n uint64
	for i := 0; i < len(key); i++ {
		if key[i] < '0' || key[i] > '9' {
			return 0, false
		}
		n = n*10 + uint64(key[i]-'0')
	}
	return n, n < 4294967295
}

// field reads a property the way JavaScript does: a missing property, or any
// property of a non-object, is undefined.
func field(value any, key string) any {
	if o, ok := value.(*Object); ok {
		return o.get(key)
	}
	return Undefined
}

func truthy(value any) bool {
	switch v := value.(type) {
	case nil, undefinedValue:
		return false
	case bool:
		return v
	case float64:
		return v != 0 && !math.IsNaN(v)
	case string:
		return v != ""
	}
	return true
}

func clone(value any) any {
	switch v := value.(type) {
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = clone(item)
		}
		return out
	case *Object:
		out := &Object{keys: append([]string(nil), v.keys...), values: make(map[string]any, len(v.values))}
		for key, item := range v.values {
			out.values[key] = clone(item)
		}
		return out
	}
	return value
}

// ---------------------------------------------------------------------------
// JSON text

// ParseJSON decodes JSON text as JavaScript's JSON.parse does: objects keep
// their key order (a repeated key keeps its first position and last value),
// numbers are float64 and lone surrogate escapes are kept.
func ParseJSON(data []byte) (any, error) {
	p := &parser{s: data}
	p.space()
	value, err := p.value()
	if err != nil {
		return nil, err
	}
	p.space()
	if p.i != len(p.s) {
		return nil, p.fail("unexpected text after the value")
	}
	return value, nil
}

type parser struct {
	s []byte
	i int
}

func (p *parser) fail(what string) error {
	return fmt.Errorf("invalid JSON at offset %d: %s", p.i, what)
}

func (p *parser) space() {
	for p.i < len(p.s) && (p.s[p.i] == ' ' || p.s[p.i] == '\t' || p.s[p.i] == '\n' || p.s[p.i] == '\r') {
		p.i++
	}
}

func (p *parser) literal(text string, value any) (any, error) {
	if !strings.HasPrefix(string(p.s[p.i:]), text) {
		return nil, p.fail("unknown literal")
	}
	p.i += len(text)
	return value, nil
}

func (p *parser) value() (any, error) {
	if p.i >= len(p.s) {
		return nil, p.fail("unexpected end")
	}
	switch c := p.s[p.i]; {
	case c == '{':
		p.i++
		o := NewObject()
		p.space()
		if p.i < len(p.s) && p.s[p.i] == '}' {
			p.i++
			return o, nil
		}
		for {
			p.space()
			if p.i >= len(p.s) || p.s[p.i] != '"' {
				return nil, p.fail("expected a key")
			}
			key, err := p.str()
			if err != nil {
				return nil, err
			}
			p.space()
			if p.i >= len(p.s) || p.s[p.i] != ':' {
				return nil, p.fail("expected ':'")
			}
			p.i++
			p.space()
			item, err := p.value()
			if err != nil {
				return nil, err
			}
			o.Set(key, item)
			p.space()
			if p.i < len(p.s) && p.s[p.i] == ',' {
				p.i++
				continue
			}
			if p.i < len(p.s) && p.s[p.i] == '}' {
				p.i++
				return o, nil
			}
			return nil, p.fail("expected ',' or '}'")
		}
	case c == '[':
		p.i++
		items := []any{}
		p.space()
		if p.i < len(p.s) && p.s[p.i] == ']' {
			p.i++
			return items, nil
		}
		for {
			p.space()
			item, err := p.value()
			if err != nil {
				return nil, err
			}
			items = append(items, item)
			p.space()
			if p.i < len(p.s) && p.s[p.i] == ',' {
				p.i++
				continue
			}
			if p.i < len(p.s) && p.s[p.i] == ']' {
				p.i++
				return items, nil
			}
			return nil, p.fail("expected ',' or ']'")
		}
	case c == '"':
		return p.str()
	case c == 't':
		return p.literal("true", true)
	case c == 'f':
		return p.literal("false", false)
	case c == 'n':
		return p.literal("null", nil)
	case c == '-' || (c >= '0' && c <= '9'):
		return p.number()
	}
	return nil, p.fail("unexpected character")
}

func (p *parser) digits() int {
	start := p.i
	for p.i < len(p.s) && p.s[p.i] >= '0' && p.s[p.i] <= '9' {
		p.i++
	}
	return p.i - start
}

func (p *parser) number() (any, error) {
	start := p.i
	if p.s[p.i] == '-' {
		p.i++
	}
	if p.i < len(p.s) && p.s[p.i] == '0' {
		p.i++
	} else if p.digits() == 0 {
		return nil, p.fail("invalid number")
	}
	if p.i < len(p.s) && p.s[p.i] == '.' {
		p.i++
		if p.digits() == 0 {
			return nil, p.fail("invalid number")
		}
	}
	if p.i < len(p.s) && (p.s[p.i] == 'e' || p.s[p.i] == 'E') {
		p.i++
		if p.i < len(p.s) && (p.s[p.i] == '+' || p.s[p.i] == '-') {
			p.i++
		}
		if p.digits() == 0 {
			return nil, p.fail("invalid number")
		}
	}
	value, err := strconv.ParseFloat(string(p.s[start:p.i]), 64)
	if err != nil && !errors.Is(err, strconv.ErrRange) {
		return nil, p.fail("invalid number")
	}
	return value, nil
}

func (p *parser) hex4() (rune, bool) {
	if p.i+4 > len(p.s) {
		return 0, false
	}
	n, err := strconv.ParseUint(string(p.s[p.i:p.i+4]), 16, 32)
	if err != nil {
		return 0, false
	}
	p.i += 4
	return rune(n), true
}

func (p *parser) str() (string, error) {
	p.i++
	var b strings.Builder
	for {
		if p.i >= len(p.s) {
			return "", p.fail("unterminated string")
		}
		c := p.s[p.i]
		switch {
		case c == '"':
			p.i++
			return b.String(), nil
		case c < 0x20:
			return "", p.fail("control character in string")
		case c == '\\':
			p.i++
			if p.i >= len(p.s) {
				return "", p.fail("unterminated escape")
			}
			e := p.s[p.i]
			p.i++
			switch e {
			case '"', '\\', '/':
				b.WriteByte(e)
			case 'b':
				b.WriteByte('\b')
			case 'f':
				b.WriteByte('\f')
			case 'n':
				b.WriteByte('\n')
			case 'r':
				b.WriteByte('\r')
			case 't':
				b.WriteByte('\t')
			case 'u':
				r, ok := p.hex4()
				if !ok {
					return "", p.fail("invalid unicode escape")
				}
				if r >= 0xD800 && r <= 0xDBFF && p.i+6 <= len(p.s) && p.s[p.i] == '\\' && p.s[p.i+1] == 'u' {
					save := p.i
					p.i += 2
					low, ok := p.hex4()
					if ok && low >= 0xDC00 && low <= 0xDFFF {
						b.WriteRune(0x10000 + (r-0xD800)<<10 + (low - 0xDC00))
						continue
					}
					p.i = save
				}
				writeCodePoint(&b, r)
			default:
				return "", p.fail("invalid escape")
			}
		case c < 0x80:
			b.WriteByte(c)
			p.i++
		default:
			r, size := utf8.DecodeRune(p.s[p.i:])
			if r == utf8.RuneError && size == 1 {
				b.WriteRune(utf8.RuneError)
			} else {
				b.Write(p.s[p.i : p.i+size])
			}
			p.i += size
		}
	}
}

// writeCodePoint writes r as UTF-8, or a lone surrogate as WTF-8.
func writeCodePoint(b *strings.Builder, r rune) {
	if r >= 0xD800 && r <= 0xDFFF {
		b.WriteByte(byte(0xE0 | r>>12))
		b.WriteByte(byte(0x80 | (r>>6)&0x3F))
		b.WriteByte(byte(0x80 | r&0x3F))
		return
	}
	b.WriteRune(r)
}

// decodeWTF8 decodes one code point at s[i], including a WTF-8 lone surrogate.
func decodeWTF8(s string, i int) (rune, int) {
	r, size := utf8.DecodeRuneInString(s[i:])
	if r == utf8.RuneError && size == 1 {
		if len(s)-i >= 3 && s[i] == 0xED && s[i+1] >= 0xA0 && s[i+1] <= 0xBF && s[i+2] >= 0x80 && s[i+2] <= 0xBF {
			return 0xD000 | rune(s[i+1]&0x3F)<<6 | rune(s[i+2]&0x3F), 3
		}
		return utf8.RuneError, 1
	}
	return r, size
}

func utf16Units(s string) []uint16 {
	out := make([]uint16, 0, len(s))
	for i := 0; i < len(s); {
		r, size := decodeWTF8(s, i)
		i += size
		if r >= 0x10000 {
			r -= 0x10000
			out = append(out, uint16(0xD800+(r>>10)), uint16(0xDC00+(r&0x3FF)))
		} else {
			out = append(out, uint16(r))
		}
	}
	return out
}

func utf16Length(s string) int { return len(utf16Units(s)) }

func lessUTF16(a, b string) bool {
	x, y := utf16Units(a), utf16Units(b)
	for i := 0; i < len(x) && i < len(y); i++ {
		if x[i] != y[i] {
			return x[i] < y[i]
		}
	}
	return len(x) < len(y)
}

func sortedUTF16(keys []string) []string {
	out := append([]string(nil), keys...)
	sort.SliceStable(out, func(i, j int) bool { return lessUTF16(out[i], out[j]) })
	return out
}

// Number formats f exactly as ECMAScript's Number::toString does.
func Number(f float64) string {
	switch {
	case math.IsNaN(f):
		return "NaN"
	case math.IsInf(f, 1):
		return "Infinity"
	case math.IsInf(f, -1):
		return "-Infinity"
	case f == 0:
		return "0"
	}
	sign := ""
	if f < 0 {
		sign, f = "-", -f
	}
	text := strconv.FormatFloat(f, 'e', -1, 64)
	mark := strings.IndexByte(text, 'e')
	digits := strings.Replace(text[:mark], ".", "", 1)
	exponent, _ := strconv.Atoi(text[mark+1:])
	n, k := exponent+1, len(digits)
	switch {
	case k <= n && n <= 21:
		return sign + digits + strings.Repeat("0", n-k)
	case 0 < n && n <= 21:
		return sign + digits[:n] + "." + digits[n:]
	case -6 < n && n <= 0:
		return sign + "0." + strings.Repeat("0", -n) + digits
	}
	e := n - 1
	expSign := "+"
	if e < 0 {
		expSign, e = "-", -e
	}
	if k == 1 {
		return sign + digits + "e" + expSign + strconv.Itoa(e)
	}
	return sign + digits[:1] + "." + digits[1:] + "e" + expSign + strconv.Itoa(e)
}

func writeQuoted(b *strings.Builder, s string) {
	b.WriteByte('"')
	for i := 0; i < len(s); {
		r, size := decodeWTF8(s, i)
		i += size
		switch {
		case r == '"':
			b.WriteString(`\"`)
		case r == '\\':
			b.WriteString(`\\`)
		case r == '\b':
			b.WriteString(`\b`)
		case r == '\f':
			b.WriteString(`\f`)
		case r == '\n':
			b.WriteString(`\n`)
		case r == '\r':
			b.WriteString(`\r`)
		case r == '\t':
			b.WriteString(`\t`)
		case r < 0x20 || (r >= 0xD800 && r <= 0xDFFF):
			fmt.Fprintf(b, `\u%04x`, r)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
}

func omitted(value any) bool {
	switch value.(type) {
	case undefinedValue, *Reference:
		return true
	}
	return false
}

// Stringify returns the JSON text JavaScript's JSON.stringify writes for
// value, and false where it writes nothing (undefined or a reference).
func Stringify(value any) (string, bool) {
	if omitted(value) {
		return "", false
	}
	var b strings.Builder
	writeLoose(&b, value)
	return b.String(), true
}

func writeLoose(b *strings.Builder, value any) {
	switch v := value.(type) {
	case nil:
		b.WriteString("null")
	case bool:
		b.WriteString(strconv.FormatBool(v))
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			b.WriteString("null")
		} else {
			b.WriteString(Number(v))
		}
	case string:
		writeQuoted(b, v)
	case []any:
		b.WriteByte('[')
		for i, item := range v {
			if i > 0 {
				b.WriteByte(',')
			}
			if omitted(item) {
				b.WriteString("null")
			} else {
				writeLoose(b, item)
			}
		}
		b.WriteByte(']')
	case *Object:
		b.WriteByte('{')
		first := true
		for _, key := range v.keys {
			item := v.values[key]
			if omitted(item) {
				continue
			}
			if !first {
				b.WriteByte(',')
			}
			first = false
			writeQuoted(b, key)
			b.WriteByte(':')
			writeLoose(b, item)
		}
		b.WriteByte('}')
	default:
		b.WriteString("null")
	}
}

var errNotJSON = errors.New("value is not canonical JSON")

func writeStrict(b *strings.Builder, value any) error {
	switch v := value.(type) {
	case nil, bool, string:
		writeLoose(b, v)
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return errNotJSON
		}
		writeLoose(b, v)
	case []any:
		b.WriteByte('[')
		for i, item := range v {
			if i > 0 {
				b.WriteByte(',')
			}
			if err := writeStrict(b, item); err != nil {
				return err
			}
		}
		b.WriteByte(']')
	case *Object:
		b.WriteByte('{')
		for i, key := range v.keys {
			if i > 0 {
				b.WriteByte(',')
			}
			writeQuoted(b, key)
			b.WriteByte(':')
			if err := writeStrict(b, v.values[key]); err != nil {
				return err
			}
		}
		b.WriteByte('}')
	default:
		return errNotJSON
	}
	return nil
}

// canonical is the canonical JSON text of a JSON value: keys sorted by UTF-16
// code units (then laid out in JavaScript own-key order, as the reference's
// Object.fromEntries does), ECMAScript number text, no non-ASCII escaping.
func canonical(value any) (string, error) {
	sorted, err := canonicalValue(value)
	if err != nil {
		return "", err
	}
	var b strings.Builder
	writeLoose(&b, sorted)
	return b.String(), nil
}

func canonicalValue(value any) (any, error) {
	switch v := value.(type) {
	case nil, bool, string:
		return v, nil
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return nil, errNotJSON
		}
		return v, nil
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			c, err := canonicalValue(item)
			if err != nil {
				return nil, err
			}
			out[i] = c
		}
		return out, nil
	case *Object:
		out := NewObject()
		for _, key := range sortedUTF16(v.keys) {
			c, err := canonicalValue(v.values[key])
			if err != nil {
				return nil, err
			}
			out.Set(key, c)
		}
		return out, nil
	}
	return nil, errNotJSON
}

func digest(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

func shape(value any, depth int) any {
	if depth >= 8 {
		return "depth-limit"
	}
	switch v := value.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return "non-finite-number"
		}
		return "number"
	case string:
		return obj("type", "string", "length", float64(utf16Length(v)))
	case []any:
		items := make([]any, len(v))
		for i, item := range v {
			items[i] = shape(item, depth+1)
		}
		return obj("type", "array", "length", float64(len(v)), "items", items)
	case *Object:
		fields := []any{}
		for _, key := range sortedUTF16(v.keys) {
			fields = append(fields, obj("name", key, "shape", shape(v.values[key], depth+1)))
		}
		return obj("type", "object", "fields", fields)
	case undefinedValue:
		return "undefined"
	}
	return "function"
}

type sliceIdentity struct {
	data uintptr
	size int
}

// normalize turns Go call arguments into fresh JSON values. Values of this
// package's own representation are copied directly; any other Go value goes
// through encoding/json and is decoded again. A value JSON cannot hold
// (undefined, references, functions, channels, cycles, NaN, infinities)
// fails.
func normalize(value any, seen map[any]bool) (any, error) {
	switch v := value.(type) {
	case nil, bool, string:
		return v, nil
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return nil, errNotJSON
		}
		return v, nil
	case undefinedValue, *Reference:
		return nil, errNotJSON
	case []any:
		if len(v) > 0 {
			id := sliceIdentity{reflect.ValueOf(v).Pointer(), len(v)}
			if seen[id] {
				return nil, errNotJSON
			}
			seen[id] = true
			defer delete(seen, id)
		}
		out := make([]any, len(v))
		for i, item := range v {
			n, err := normalize(item, seen)
			if err != nil {
				return nil, err
			}
			out[i] = n
		}
		return out, nil
	case *Object:
		if v == nil {
			return nil, nil
		}
		if seen[v] {
			return nil, errNotJSON
		}
		seen[v] = true
		defer delete(seen, v)
		out := NewObject()
		for _, key := range v.keys {
			n, err := normalize(v.values[key], seen)
			if err != nil {
				return nil, err
			}
			out.Set(key, n)
		}
		return out, nil
	}
	data, err := json.Marshal(value)
	if err != nil {
		return nil, errNotJSON
	}
	return ParseJSON(data)
}

func jsString(value any) string {
	switch v := value.(type) {
	case string:
		return v
	case nil:
		return "null"
	case bool:
		return strconv.FormatBool(v)
	case float64:
		return Number(v)
	case undefinedValue:
		return "undefined"
	case []any:
		parts := make([]string, len(v))
		for i, item := range v {
			if item != nil && item != Undefined {
				parts[i] = jsString(item)
			}
		}
		return strings.Join(parts, ",")
	case *Object:
		return "[object Object]"
	}
	return "function"
}

// errorMessage is the message of JavaScript's new Error(value).
func errorMessage(value any) string {
	if value == Undefined {
		return ""
	}
	return jsString(value)
}

var isoDate = regexp.MustCompile(`^([+-]\d{6}|\d{4})(?:-(\d{2})(?:-(\d{2}))?)?(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2})?)?$`)

// dateMilliseconds is new Date(value).getTime() for the values a replay's
// validUntil can hold; false stands for NaN.
func dateMilliseconds(value any) (float64, bool) {
	switch v := value.(type) {
	case nil:
		return 0, true
	case bool:
		if v {
			return 1, true
		}
		return 0, true
	case float64:
		if math.IsNaN(v) || math.Abs(v) > 8.64e15 {
			return 0, false
		}
		return math.Trunc(v), true
	case string:
		return parseISODate(v)
	}
	return 0, false
}

func parseISODate(text string) (float64, bool) {
	m := isoDate.FindStringSubmatch(text)
	if m == nil || m[1] == "-000000" {
		return 0, false
	}
	number := func(s string, fallback int) int {
		if s == "" {
			return fallback
		}
		n, _ := strconv.Atoi(s)
		return n
	}
	year, month, day := number(m[1], 0), number(m[2], 1), number(m[3], 1)
	hour, minute, second := number(m[4], 0), number(m[5], 0), number(m[6], 0)
	milli := 0
	if m[7] != "" {
		milli = number((m[7] + "00")[:3], 0)
	}
	if month < 1 || month > 12 || day < 1 || day > 31 || hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute != 0 || second != 0 || milli != 0)) {
		return 0, false
	}
	location := time.UTC
	if m[4] != "" && m[8] == "" {
		location = time.Local
	}
	t := time.Date(year, time.Month(month), day, hour, minute, second, milli*int(time.Millisecond), location)
	if m[8] != "" && m[8] != "Z" {
		offset := number(m[8][1:3], 0)*60 + number(m[8][4:6], 0)
		if m[8][0] == '-' {
			offset = -offset
		}
		t = t.Add(-time.Duration(offset) * time.Minute)
	}
	ms := float64(t.UnixMilli())
	if math.Abs(ms) > 8.64e15 {
		return 0, false
	}
	return ms, true
}

// ---------------------------------------------------------------------------
// The control runtime

// Options configures a runtime.
type Options struct {
	// Now is the clock replay expiry reads; nil means time.Now.
	Now func() time.Time
	// Temporal is the owned temporal runtime whose gates defer outcomes wait
	// for; nil means the runtime has none.
	Temporal *Temporal
}

type binding struct {
	stageID string
	causes  []string
}

func (b binding) causesValue() []any {
	out := make([]any, len(b.causes))
	for i, cause := range b.causes {
		out[i] = cause
	}
	return out
}

type task struct{ run func() }

// Runtime is one control runtime: the ports of one control plan, their
// attempts, state, queues and audit. It is safe for concurrent use.
type Runtime struct {
	mu         sync.Mutex
	planPorts  []any
	ports      map[string]*Object
	attempts   map[string]int
	events     []*event
	unexpected []*Object
	states     map[string]map[string]any
	queues     map[string]map[string][]any
	sequence   int
	context    binding
	now        func() time.Time
	temporal   *Temporal
	current    []*task
	next       []*task
	microtasks []func()
}

type event struct {
	callSequence       int
	completionSequence int
	completed          bool
	bound              binding
	controlID          string
	kind               any
	operation          string
	attempt            int
	argumentDigest     string
	argumentShape      any
	outcome            any
	ambiguity          any
	committed          any
	value              any
	err                any
	calibration        any
	deferredGate       any
	deferred           bool
}

// New creates a runtime for a control plan given as decoded JSON (nil for no
// plan). The plan is used as given, without validation.
func New(plan any, options Options) *Runtime {
	rt := &Runtime{
		ports:    map[string]*Object{},
		attempts: map[string]int{},
		states:   map[string]map[string]any{},
		queues:   map[string]map[string][]any{},
		context:  binding{stageID: "execute", causes: []string{}},
		now:      options.Now,
		temporal: options.Temporal,
	}
	if rt.now == nil {
		rt.now = time.Now
	}
	if ports, ok := field(plan, "ports").([]any); ok {
		rt.planPorts = clone(ports).([]any)
		for _, port := range rt.planPorts {
			if p, ok := port.(*Object); ok {
				if id, ok := p.get("id").(string); ok {
					rt.ports[id] = p
				}
			}
		}
	}
	return rt
}

func (rt *Runtime) seq() int {
	n := rt.sequence
	rt.sequence++
	return n
}

// Enter sets the stage and causes for references hydrated afterwards.
func (rt *Runtime) Enter(stageID string, causes []string) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	rt.context = binding{stageID: stageID, causes: append([]string{}, causes...)}
}

// Hydrate replaces every {"$control": id} in value with a control reference
// bound to the current stage and causes.
func (rt *Runtime) Hydrate(value any) (any, error) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return rt.hydrateValue(value, binding{stageID: rt.context.stageID, causes: append([]string{}, rt.context.causes...)})
}

// HydrateAt is Hydrate with an explicit stage and causes.
func (rt *Runtime) HydrateAt(value any, stageID string, causes []string) (any, error) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return rt.hydrateValue(value, binding{stageID: stageID, causes: append([]string{}, causes...)})
}

func (rt *Runtime) hydrateValue(value any, bound binding) (any, error) {
	switch v := value.(type) {
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			h, err := rt.hydrateValue(item, bound)
			if err != nil {
				return nil, err
			}
			out[i] = h
		}
		return out, nil
	case *Object:
		if v.Len() == 1 {
			if id, ok := v.get("$control").(string); ok {
				if rt.ports[id] == nil {
					return nil, fmt.Errorf("Unknown controlled port: %s", id)
				}
				return &Reference{rt: rt, id: id, bound: bound}, nil
			}
		}
		out := NewObject()
		for _, key := range v.keys {
			h, err := rt.hydrateValue(v.values[key], bound)
			if err != nil {
				return nil, err
			}
			out.Set(key, h)
		}
		return out, nil
	}
	return value, nil
}

func (rt *Runtime) entry(bound binding, controlID string, pairs ...any) *Object {
	o := obj("callSequence", float64(rt.seq()), "completionSequence", float64(rt.seq()), "stageId", bound.stageID, "causes", bound.causesValue(), "controlId", controlID)
	for i := 0; i < len(pairs); i += 2 {
		o.Set(pairs[i].(string), pairs[i+1])
	}
	rt.unexpected = append(rt.unexpected, o)
	return o
}

func (rt *Runtime) portKind(id string) any {
	if port := rt.ports[id]; port != nil {
		return port.get("kind")
	}
	return "unknown"
}

func (rt *Runtime) notApplied(ev *event) {
	rt.entry(ev.bound, ev.controlID, "kind", ev.kind, "operation", ev.operation, "attempt", float64(ev.attempt), "argumentDigest", ev.argumentDigest, "error", "controlled outcome could not be applied")
}

// Reference is a control reference: a port, a property path and the stage
// and causes of its hydration. It is never awaitable.
type Reference struct {
	rt    *Runtime
	id    string
	path  []string
	bound binding
}

// ControlID returns the port the reference answers from.
func (r *Reference) ControlID() string { return r.id }

func isIdentifier(segment string) bool {
	if segment == "" {
		return false
	}
	for i := 0; i < len(segment); i++ {
		c := segment[i]
		letter := c == '_' || c == '$' || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
		if !letter && (i == 0 || c < '0' || c > '9') {
			return false
		}
	}
	return true
}

// Get follows one property segment. A segment that is not an identifier, or a
// seventh segment, fails and is recorded as an invalid operation path.
func (r *Reference) Get(segment string) (*Reference, error) {
	r.rt.mu.Lock()
	defer r.rt.mu.Unlock()
	return r.get(segment)
}

func (r *Reference) get(segment string) (*Reference, error) {
	if !isIdentifier(segment) || len(r.path) >= 6 {
		operation := strings.Join(append(append([]string{}, r.path...), segment), ".")
		r.rt.entry(r.bound, r.id, "kind", r.rt.portKind(r.id), "operation", operation, "error", "invalid operation path")
		return nil, fmt.Errorf("Invalid controlled operation path for %s.", r.id)
	}
	return &Reference{rt: r.rt, id: r.id, path: append(append([]string{}, r.path...), segment), bound: r.bound}, nil
}

func (r *Reference) callName() string {
	if len(r.path) == 0 {
		return "$call"
	}
	return strings.Join(r.path, ".")
}

// Call calls the reference. A sync operation returns its value or fails at
// call time; an async operation returns a *Future (which may already be
// settled) unless it fails at call time.
func (r *Reference) Call(args ...any) (any, error) {
	r.rt.mu.Lock()
	defer r.rt.mu.Unlock()
	value, err, _ := r.rt.invoke(r.id, r.callName(), args, r.bound)
	return value, err
}

// New constructs through the reference: the operation is its path plus $new.
func (r *Reference) New(args ...any) (any, error) {
	r.rt.mu.Lock()
	defer r.rt.mu.Unlock()
	value, err, _ := r.rt.invoke(r.id, strings.Join(append(append([]string{}, r.path...), "$new"), "."), args, r.bound)
	return value, err
}

func (rt *Runtime) invoke(id, operationName string, rawArgs []any, bound binding) (any, error, *event) {
	normalized, err := normalize(append([]any{}, rawArgs...), map[any]bool{})
	var argumentDigest string
	if err == nil {
		var text string
		text, err = canonical(normalized)
		argumentDigest = digest(text)
	}
	if err != nil {
		rt.entry(bound, id, "operation", operationName, "error", "arguments not canonical JSON")
		return nil, fmt.Errorf("Controlled operation arguments are not canonical JSON: %s.%s.", id, operationName), nil
	}
	args := normalized.([]any)
	port := rt.ports[id]
	var operation *Object
	if port != nil {
		if operations, ok := port.get("operations").(*Object); ok {
			operation, _ = operations.get(operationName).(*Object)
		}
	}
	if port == nil || operation == nil || operationName == "" {
		rt.entry(bound, id, "kind", rt.portKind(id), "operation", operationName, "argumentDigest", argumentDigest, "argumentShape", shape(args, 0), "error", "operation not declared")
		name := operationName
		if name == "" {
			name = "<root>"
		}
		return nil, fmt.Errorf("Unexpected controlled operation: %s.%s", id, name), nil
	}
	kind := port.get("kind")
	isSync := field(operation, "mode") == "sync"
	failure := func(err error) (any, error, *event) {
		if isSync {
			return nil, err, nil
		}
		return &Future{rt: rt, settled: true, err: err}, nil, nil
	}
	key := id + "\x00" + operationName
	attempt := rt.attempts[key] + 1
	rt.attempts[key] = attempt
	outcome := Undefined
	if outcomes, ok := operation.get("outcomes").([]any); ok && attempt <= len(outcomes) {
		outcome = outcomes[attempt-1]
	}
	calibration := any(nil)
	if replay := operation.get("replay"); truthy(replay) {
		replayed, record, message := rt.replay(replay, argumentDigest)
		if message != "" {
			rt.entry(bound, id, "kind", kind, "operation", operationName, "attempt", float64(attempt), "argumentDigest", argumentDigest, "argumentShape", shape(args, 0), "error", message)
			return failure(fmt.Errorf("Calibrated boundary %s.%s blocked: %s.", id, operationName, message))
		}
		outcome, calibration = replayed, record
	}
	if !truthy(outcome) {
		rt.entry(bound, id, "kind", kind, "operation", operationName, "attempt", float64(attempt), "argumentDigest", argumentDigest, "argumentShape", shape(args, 0), "error", "control plan exhausted")
		return failure(fmt.Errorf("Control plan exhausted for %s.%s.", id, operationName))
	}
	deferred := field(outcome, "kind") == "defer"
	var gate string
	if deferred {
		inner := field(outcome, "outcome")
		innerKind := field(inner, "kind")
		var gateOK bool
		gate, gateOK = field(outcome, "gate").(string)
		if field(operation, "mode") != "async" || rt.temporal == nil || !gateOK || !truthy(inner) || (innerKind != "return" && innerKind != "throw") {
			return nil, errors.New("Deferred control requires the owned temporal runtime"), nil
		}
		outcome = inner
	}
	outcomeKind := field(outcome, "kind")
	ambiguity := field(outcome, "ambiguity")
	if ambiguity == Undefined {
		ambiguity = nil
	}
	var committed any = true
	switch outcomeKind {
	case "return":
		committed = field(outcome, "committed")
	case "throw":
		committed = ambiguity == "commit-with-response-lost"
	case "state":
		committed = field(outcome, "action") != "get"
	}
	ev := &event{
		callSequence: rt.seq(), bound: bound, controlID: id, kind: kind, operation: operationName, attempt: attempt,
		argumentDigest: argumentDigest, argumentShape: shape(args, 0), outcome: outcomeKind, ambiguity: ambiguity, committed: committed,
		calibration: calibration, deferred: deferred, deferredGate: gate,
	}
	if outcomeKind == "return" {
		ev.value = clone(field(outcome, "value"))
	}
	if outcomeKind == "throw" {
		ev.err = field(outcome, "error")
	}
	rt.events = append(rt.events, ev)
	complete := func() (any, error) {
		value, err := rt.apply(ev, outcome, args, bound)
		if err != nil && outcomeKind != "throw" {
			rt.notApplied(ev)
		}
		return value, err
	}
	if isSync {
		value, err := complete()
		return value, err, ev
	}
	future := &Future{rt: rt}
	ticks := 0
	if t, ok := field(outcome, "ticks").(float64); ok && t > 0 {
		ticks = int(math.Min(math.Ceil(t), 1<<30))
	}
	afterGate := func() {
		if ticks == 0 {
			future.settle(complete())
			return
		}
		remaining := ticks
		var step func()
		step = func() {
			remaining--
			if remaining > 0 {
				rt.setImmediate(step)
				return
			}
			future.settle(complete())
		}
		rt.setImmediate(step)
	}
	if deferred {
		rt.temporal.wait(rt, gate, afterGate)
	} else {
		afterGate()
	}
	return future, nil, ev
}

// replay answers from a calibrated replay tape: the outcome and calibration,
// or the reason the replay is blocked.
func (rt *Runtime) replay(replay any, argumentDigest string) (any, any, string) {
	if ms, ok := dateMilliseconds(field(replay, "validUntil")); ok && ms <= float64(rt.now().UnixMilli()) {
		return nil, nil, "calibrated replay expired"
	}
	tape := field(replay, "tape")
	entries, ok := field(tape, "entries").([]any)
	if !ok {
		return nil, nil, "calibrated replay failed"
	}
	var matches []any
	for _, entry := range entries {
		if field(entry, "inputDigest") == argumentDigest {
			matches = append(matches, entry)
		}
	}
	if len(matches) == 0 {
		return nil, nil, "no exact calibrated replay input"
	}
	first, err := canonical(field(matches[0], "outcome"))
	if err != nil {
		return nil, nil, "replay input is not canonical JSON"
	}
	for _, match := range matches[1:] {
		text, err := canonical(field(match, "outcome"))
		if err != nil {
			return nil, nil, "replay input is not canonical JSON"
		}
		if text != first {
			return nil, nil, "calibrated replay is ambiguous"
		}
	}
	recorded, ok := field(matches[0], "outcome").(*Object)
	if !ok {
		return nil, nil, "calibrated replay failed"
	}
	var outcome *Object
	if recorded.get("kind") == "return" {
		outcome = obj("kind", "return", "value", clone(recorded.get("value")), "committed", true, "ticks", 0.0)
	} else {
		var message any
		if text, ok := recorded.get("value").(string); ok {
			message = text
		} else if text, ok := Stringify(recorded.get("value")); ok {
			message = text
		} else {
			message = Undefined
		}
		outcome = obj("kind", "throw", "error", message, "ambiguity", "clear-failure", "ticks", 0.0)
	}
	calibration := obj("profileId", clone(field(tape, "profileId")), "receiptDigest", clone(field(replay, "receiptDigest")), "inputDigest", argumentDigest, "validUntil", clone(field(replay, "validUntil")))
	return outcome, calibration, ""
}

func (rt *Runtime) apply(ev *event, outcome any, args []any, bound binding) (any, error) {
	ev.completionSequence, ev.completed = rt.seq(), true
	switch field(outcome, "kind") {
	case "throw":
		return nil, errors.New(errorMessage(field(outcome, "error")))
	case "state":
		state := rt.states[ev.controlID]
		if state == nil {
			state = map[string]any{}
			rt.states[ev.controlID] = state
		}
		key, err := expressionKey(field(outcome, "key"), args)
		if err != nil {
			return nil, err
		}
		if key == nil {
			return nil, fmt.Errorf("Controlled state key is invalid for %s.%s.", ev.controlID, ev.operation)
		}
		switch field(outcome, "action") {
		case "put":
			value, err := resolveExpression(field(outcome, "value"), args)
			if err != nil {
				return nil, err
			}
			state[*key] = clone(value)
			ev.value = clone(value)
			return clone(value), nil
		case "get":
			value, ok := state[*key]
			if ok {
				value = clone(value)
			} else {
				value = nil
			}
			ev.value = clone(value)
			return value, nil
		}
		_, existed := state[*key]
		delete(state, *key)
		ev.value = existed
		return existed, nil
	case "queue":
		channels := rt.queues[ev.controlID]
		if channels == nil {
			channels = map[string][]any{}
			rt.queues[ev.controlID] = channels
		}
		channel, err := expressionKey(field(outcome, "channel"), args)
		if err != nil {
			return nil, err
		}
		if channel == nil {
			return nil, fmt.Errorf("Controlled queue channel is invalid for %s.%s.", ev.controlID, ev.operation)
		}
		messages := channels[*channel]
		if field(outcome, "action") == "publish" {
			value, err := resolveExpression(field(outcome, "value"), args)
			if err != nil {
				return nil, err
			}
			copies, _ := field(outcome, "copies").(float64)
			for copy := 0.0; copy < copies; copy++ {
				messages = append(messages, clone(value))
			}
			channels[*channel] = messages
			ev.value = clone(value)
			return clone(value), nil
		}
		var value any
		if len(messages) > 0 {
			value, channels[*channel] = messages[0], messages[1:]
		} else {
			channels[*channel] = messages
		}
		ev.value = clone(value)
		return clone(value), nil
	}
	return rt.hydrateValue(clone(field(outcome, "value")), bound)
}

// expressionKey is the state key or queue channel: the JSON text of the
// resolved expression in its own key order, or nil when it is invalid.
func expressionKey(expression any, args []any) (*string, error) {
	resolved, err := resolveExpression(expression, args)
	if err != nil {
		return nil, err
	}
	text, ok := Stringify(resolved)
	if !ok || utf16Length(text) > 8192 {
		return nil, nil
	}
	return &text, nil
}

var errArgumentReference = errors.New("Controlled state argument reference is invalid.")

func resolveExpression(value any, args []any) (any, error) {
	switch v := value.(type) {
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			r, err := resolveExpression(item, args)
			if err != nil {
				return nil, err
			}
			out[i] = r
		}
		return out, nil
	case *Object:
		if n, ok := v.get("$arg").(float64); ok && n == math.Trunc(n) && !math.IsInf(n, 0) && onlyKeys(v, "$arg", "path") {
			var selected any = Undefined
			if n >= 0 && n < float64(len(args)) {
				selected = args[int(n)]
			}
			parts, err := pathParts(v.get("path"))
			if err != nil {
				return nil, err
			}
			for _, part := range parts {
				switch s := selected.(type) {
				case *Object:
					item, ok := s.Get(part)
					if !ok {
						return nil, errArgumentReference
					}
					selected = item
				case []any:
					if part == "length" {
						selected = float64(len(s))
					} else if index, ok := arrayIndex(part); ok && index < uint64(len(s)) {
						selected = s[index]
					} else {
						return nil, errArgumentReference
					}
				default:
					return nil, errArgumentReference
				}
			}
			return clone(selected), nil
		}
		out := NewObject()
		for _, key := range v.keys {
			r, err := resolveExpression(v.values[key], args)
			if err != nil {
				return nil, err
			}
			out.Set(key, r)
		}
		return out, nil
	}
	return value, nil
}

func onlyKeys(o *Object, allowed ...string) bool {
	for _, key := range o.keys {
		ok := false
		for _, a := range allowed {
			ok = ok || key == a
		}
		if !ok {
			return false
		}
	}
	return true
}

func pathParts(path any) ([]string, error) {
	switch p := path.(type) {
	case nil, undefinedValue:
		return nil, nil
	case []any:
		parts := make([]string, len(p))
		for i, part := range p {
			parts[i] = jsString(part)
		}
		return parts, nil
	case string:
		var parts []string
		for i := 0; i < len(p); {
			_, size := decodeWTF8(p, i)
			parts = append(parts, p[i:i+size])
			i += size
		}
		return parts, nil
	}
	return nil, errArgumentReference
}

// Audit returns {events, unused, unexpected, pending} as the conformance
// vectors define it. The result is a copy.
func (rt *Runtime) Audit() *Object {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return rt.audit()
}

func (rt *Runtime) audit() *Object {
	events := make([]any, 0, len(rt.events))
	pending := []any{}
	for _, ev := range rt.events {
		var completion any
		if ev.completed {
			completion = float64(ev.completionSequence)
		} else {
			pending = append(pending, obj("controlId", ev.controlID, "operation", ev.operation, "attempt", float64(ev.attempt), "stageId", ev.bound.stageID, "callSequence", float64(ev.callSequence)))
		}
		o := obj("callSequence", float64(ev.callSequence), "completionSequence", completion, "stageId", ev.bound.stageID, "causes", ev.bound.causesValue(),
			"controlId", ev.controlID, "kind", clone(ev.kind), "operation", ev.operation, "attempt", float64(ev.attempt), "argumentDigest", ev.argumentDigest,
			"argumentShape", clone(ev.argumentShape), "outcome", clone(ev.outcome), "ambiguity", clone(ev.ambiguity), "committed", clone(ev.committed),
			"value", clone(ev.value), "error", clone(ev.err), "calibration", clone(ev.calibration))
		if ev.deferred {
			o.Set("deferredGate", ev.deferredGate)
		}
		events = append(events, o)
	}
	unused := []any{}
	for _, port := range rt.planPorts {
		operations, ok := field(port, "operations").(*Object)
		if !ok {
			continue
		}
		id, _ := field(port, "id").(string)
		for _, name := range operations.keys {
			operation := operations.values[name]
			if truthy(field(operation, "replay")) {
				continue
			}
			outcomes, ok := field(operation, "outcomes").([]any)
			if !ok {
				continue
			}
			used := rt.attempts[id+"\x00"+name]
			if used < len(outcomes) {
				unused = append(unused, obj("controlId", id, "operation", name, "remainingOutcomes", float64(len(outcomes)-used)))
			}
		}
	}
	unexpected := make([]any, len(rt.unexpected))
	for i, entry := range rt.unexpected {
		unexpected[i] = clone(entry)
	}
	return obj("events", events, "unused", unused, "unexpected", unexpected, "pending", pending)
}

// ---------------------------------------------------------------------------
// The owned scheduler
//
// A turn is one pass of the runtime's macrotask queue, which models Node's
// setImmediate: a task queued during a turn runs in the next turn, and the
// microtasks (gate continuations) run after every task. An async outcome
// with ticks t completes during the t-th turn after its call; with zero
// ticks it completes during the call.

func (rt *Runtime) setImmediate(run func()) { rt.next = append(rt.next, &task{run: run}) }

func (rt *Runtime) drain() {
	for len(rt.microtasks) > 0 {
		run := rt.microtasks[0]
		rt.microtasks = rt.microtasks[1:]
		run()
	}
}

func (rt *Runtime) pop() *task {
	if len(rt.current) == 0 {
		if len(rt.next) == 0 {
			return nil
		}
		rt.current, rt.next = rt.next, nil
	}
	t := rt.current[0]
	rt.current = rt.current[1:]
	return t
}

// Turns lets count scheduler turns pass.
func (rt *Runtime) Turns(count int) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	for i := 0; i < count; i++ {
		marker := &task{}
		rt.next = append(rt.next, marker)
		for {
			rt.drain()
			t := rt.pop()
			if t == nil || t == marker {
				break
			}
			t.run()
		}
	}
}

// ErrStalled reports an await on a call that nothing left in the runtime can
// complete (for example one deferred on a gate that is never released).
var ErrStalled = errors.New("controlled call cannot complete: nothing left could settle it")

// Future is the result of an async controlled call.
type Future struct {
	rt      *Runtime
	settled bool
	value   any
	err     error
}

func (f *Future) settle(value any, err error) { f.settled, f.value, f.err = true, value, err }

// Settled reports whether the call has completed.
func (f *Future) Settled() bool {
	f.rt.mu.Lock()
	defer f.rt.mu.Unlock()
	return f.settled
}

// Await lets the owned scheduler run until the call settles and returns its
// value or rejection. It returns ErrStalled when nothing could settle it.
func (f *Future) Await() (any, error) {
	f.rt.mu.Lock()
	defer f.rt.mu.Unlock()
	return f.await()
}

func (f *Future) await() (any, error) {
	for {
		f.rt.drain()
		if f.settled {
			return f.value, f.err
		}
		t := f.rt.pop()
		if t == nil {
			return nil, ErrStalled
		}
		t.run()
	}
}

// Temporal is the owned temporal runtime: named gates that deferred outcomes
// wait for until they are released.
type Temporal struct {
	mu       sync.Mutex
	released map[string]bool
	waiting  map[string][]waiter
}

type waiter struct {
	rt  *Runtime
	run func()
}

// NewTemporal returns a temporal runtime with every gate closed.
func NewTemporal() *Temporal {
	return &Temporal{released: map[string]bool{}, waiting: map[string][]waiter{}}
}

// Release opens a gate; calls waiting on it continue.
func (t *Temporal) Release(gate string) {
	t.mu.Lock()
	t.released[gate] = true
	waiters := t.waiting[gate]
	delete(t.waiting, gate)
	t.mu.Unlock()
	for _, w := range waiters {
		w.rt.mu.Lock()
		w.rt.microtasks = append(w.rt.microtasks, w.run)
		w.rt.mu.Unlock()
	}
}

// wait runs run as a microtask once gate is released; rt is locked.
func (t *Temporal) wait(rt *Runtime, gate string, run func()) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.released[gate] {
		rt.microtasks = append(rt.microtasks, run)
		return
	}
	t.waiting[gate] = append(t.waiting[gate], waiter{rt: rt, run: run})
}

// ---------------------------------------------------------------------------
// The guest layer of a compiled program

type guestCut struct {
	candidateID string
	controlID   string
	coordinate  any
}

type guestState struct {
	mu         sync.Mutex
	rt         *Runtime
	planDigest string
	cuts       []guestCut
	installed  []*Object
	refused    []*Object
	escapes    []*Object
	auditPath  string
}

var guest *guestState

func init() {
	planPath := os.Getenv("WORLDS_MODULE_PLAN")
	if planPath == "" {
		return
	}
	g, err := loadGuest(planPath, os.Getenv("WORLDS_MODULE_AUDIT"))
	if err != nil {
		return
	}
	guest = g
	g.write()
}

func loadGuest(planPath, auditPath string) (*guestState, error) {
	data, err := os.ReadFile(planPath)
	if err != nil {
		return nil, err
	}
	plan, err := ParseJSON(data)
	if err != nil {
		return nil, err
	}
	planDigest, _ := field(plan, "planDigest").(string)
	if field(plan, "kind") != "WorldsModuleGuestPlan" || field(plan, "version") != 1.0 || planDigest == "" {
		return nil, errors.New("the module guest plan is invalid")
	}
	g := &guestState{rt: New(field(plan, "controls"), Options{}), planDigest: planDigest, auditPath: auditPath}
	cuts, _ := field(plan, "cuts").([]any)
	for _, cut := range cuts {
		candidateID, _ := field(cut, "candidateId").(string)
		controlID, _ := field(cut, "controlId").(string)
		g.cuts = append(g.cuts, guestCut{candidateID: candidateID, controlID: controlID, coordinate: clone(field(cut, "coordinate"))})
	}
	return g, nil
}

func (g *guestState) cut(candidateID string) *guestCut {
	for i := range g.cuts {
		if g.cuts[i].candidateID == candidateID {
			return &g.cuts[i]
		}
	}
	return nil
}

func listed(items []*Object, candidateID string) *Object {
	for _, item := range items {
		if item.get("candidateId") == candidateID {
			return item
		}
	}
	return nil
}

func (g *guestState) refuse(candidateID, reason string) {
	if listed(g.refused, candidateID) != nil {
		return
	}
	for i, item := range g.installed {
		if item.get("candidateId") == candidateID {
			g.installed = append(g.installed[:i], g.installed[i+1:]...)
			break
		}
	}
	reason = strings.TrimSpace(reason)
	if reason == "" {
		reason = "the installer refused this cut"
	}
	if utf16Length(reason) > 500 {
		runes := []rune(reason)
		for utf16Length(string(runes)) > 500 {
			runes = runes[:len(runes)-1]
		}
		reason = string(runes)
	}
	g.refused = append(g.refused, obj("candidateId", candidateID, "reason", reason))
}

var methodPattern = regexp.MustCompile(`^[a-z][a-z0-9-]{1,63}$`)

// Installed reports that the installer replaced sites call sites of a cut
// with method (a kebab-case name). A cut the plan does not admit, or whose
// port the plan does not declare, is refused instead.
func Installed(candidateID string, sites int, method string) {
	g := guest
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	defer g.write()
	cut := g.cut(candidateID)
	if cut == nil {
		// A cut compiled for another plan is not this world's: the audit names only admitted cuts.
		return
	}
	switch {
	case g.rt.ports[cut.controlID] == nil:
		g.refuse(candidateID, "the world plan does not admit this compiled cut")
	case sites < 1:
		g.refuse(candidateID, "no call site of this cut was compiled into the program")
	case !methodPattern.MatchString(method):
		g.refuse(candidateID, "the installer named no valid install method")
	case listed(g.refused, candidateID) != nil:
	default:
		if item := listed(g.installed, candidateID); item != nil {
			item.Set("sites", item.get("sites").(float64)+float64(sites))
			return
		}
		g.installed = append(g.installed, obj("candidateId", candidateID, "sites", float64(sites), "method", method))
	}
}

// Refused reports that the installer could not install a cut, and why.
func Refused(candidateID, reason string) {
	g := guest
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	defer g.write()
	if g.cut(candidateID) == nil {
		return
	}
	g.refuse(candidateID, reason)
}

// Escaped counts one call across a cut boundary that reached the real
// implementation instead of the control runtime.
func Escaped(candidateID string) {
	g := guest
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	cut := g.cut(candidateID)
	if cut == nil {
		return
	}
	defer g.write()
	for _, item := range g.escapes {
		if item.get("candidateId") == candidateID {
			item.Set("attempts", item.get("attempts").(float64)+1)
			return
		}
	}
	g.escapes = append(g.escapes, obj("candidateId", candidateID, "coordinate", clone(cut.coordinate), "attempts", 1.0))
}

// Mode returns the mode of a declared operation ("sync" or "async"), or ""
// when the plan does not declare it (or no plan is installed). Only sync
// operations can be installed in a Go program.
func Mode(controlID, operation string) string {
	g := guest
	if g == nil {
		return ""
	}
	g.rt.mu.Lock()
	defer g.rt.mu.Unlock()
	port := g.rt.ports[controlID]
	if port == nil {
		return ""
	}
	operations, _ := port.get("operations").(*Object)
	if operations == nil {
		return ""
	}
	declared, ok := operations.get(operation).(*Object)
	if !ok {
		return ""
	}
	if declared.get("mode") == "sync" {
		return "sync"
	}
	return "async"
}

var errNotInstalled = errors.New("worlds module controls are not installed: no module guest plan")

// CallInto answers one call of a cut call site. operation is the reference
// runtime's operation name ("Charge", "Client.Do", "$call", "Client.$new").
// args are the call's Go arguments; they must encode as JSON. On a return,
// state or queue outcome the value is decoded into target with encoding/json:
// target is nil (no results), a pointer (one result) or a []any of pointers
// (several results, from a JSON array of the same length). A throw outcome
// returns an error whose message is exactly the configured one. Every other
// failure (exhausted, undeclared, arguments not JSON, a value that cannot be
// decoded) is recorded in the audit and returned as an error.
func CallInto(controlID, operation string, args []any, target any) error {
	g := guest
	if g == nil {
		return errNotInstalled
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	defer g.write()
	return g.rt.callInto(controlID, operation, args, target)
}

func (rt *Runtime) callInto(controlID, operation string, args []any, target any) error {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if rt.ports[controlID] == nil {
		return fmt.Errorf("Unknown controlled port: %s", controlID)
	}
	ref := &Reference{rt: rt, id: controlID, bound: binding{stageID: rt.context.stageID, causes: append([]string{}, rt.context.causes...)}}
	construct := false
	segments := strings.Split(operation, ".")
	switch {
	case operation == "$call":
		segments = nil
	case operation == "$new":
		segments, construct = nil, true
	case strings.HasSuffix(operation, ".$new"):
		segments, construct = segments[:len(segments)-1], true
	}
	for _, segment := range segments {
		next, err := ref.get(segment)
		if err != nil {
			return err
		}
		ref = next
	}
	name := ref.callName()
	if construct {
		name = strings.Join(append(append([]string{}, ref.path...), "$new"), ".")
	}
	value, err, ev := rt.invoke(controlID, name, args, ref.bound)
	if err != nil {
		return err
	}
	if future, ok := value.(*Future); ok {
		if value, err = future.await(); err != nil {
			return err
		}
	}
	if target == nil {
		return nil
	}
	if err := decodeInto(value, target); err != nil {
		if ev != nil {
			rt.notApplied(ev)
		}
		return fmt.Errorf("Controlled outcome of %s.%s could not be applied: %v", controlID, name, err)
	}
	return nil
}

func decodeInto(value any, target any) error {
	if targets, ok := target.([]any); ok {
		values, ok := value.([]any)
		if !ok || len(values) != len(targets) {
			return fmt.Errorf("the value is not a list of %d results", len(targets))
		}
		for i := range targets {
			if err := decodeOne(values[i], targets[i]); err != nil {
				return err
			}
		}
		return nil
	}
	return decodeOne(value, target)
}

func decodeOne(value any, target any) error {
	var b strings.Builder
	if err := writeStrict(&b, value); err != nil {
		return errors.New("the value holds a control reference or is not JSON")
	}
	decoder := json.NewDecoder(strings.NewReader(b.String()))
	decoder.DisallowUnknownFields()
	return decoder.Decode(target)
}

func guestRuntimeName() string {
	name := []byte(runtime.Version())
	for i, c := range name {
		if c < 0x21 || c > 0x7e {
			name[i] = '_'
		}
	}
	if len(name) > 128 {
		name = name[:128]
	}
	if len(name) == 0 {
		return "go"
	}
	return string(name)
}

// write replaces the audit file by atomic rename; g is locked.
func (g *guestState) write() {
	if g.auditPath == "" {
		return
	}
	installed := make([]any, 0, len(g.installed))
	for _, item := range g.installed {
		installed = append(installed, clone(item))
	}
	refused := make([]any, 0, len(g.refused))
	for _, item := range g.refused {
		refused = append(refused, clone(item))
	}
	for _, cut := range g.cuts {
		if listed(g.installed, cut.candidateID) == nil && listed(g.refused, cut.candidateID) == nil {
			refused = append(refused, obj("candidateId", cut.candidateID, "reason", "no call site of this cut was compiled into the program"))
		}
	}
	escapes := make([]any, 0, len(g.escapes))
	for _, item := range g.escapes {
		escapes = append(escapes, obj("coordinate", clone(item.get("coordinate")), "attempts", item.get("attempts")))
	}
	document := obj("kind", "WorldsModuleGuestAudit", "version", 1.0, "planDigest", g.planDigest,
		"guest", obj("language", "go", "mechanism", "build-overlay", "runtime", guestRuntimeName()),
		"installed", installed, "refused", refused, "audit", g.rt.Audit(), "escapes", escapes)
	text, _ := Stringify(document)
	temporary := g.auditPath + ".tmp-" + strconv.Itoa(os.Getpid())
	if err := os.WriteFile(temporary, []byte(text), 0o644); err != nil {
		return
	}
	if err := os.Rename(temporary, g.auditPath); err != nil {
		_ = os.Remove(temporary)
	}
}
