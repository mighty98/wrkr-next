package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/token"
	"go/types"
	"path/filepath"
	"sort"
	"strings"
)

// Identity only: no declaration-level body/effect proof is specialized here.
// Named declarations stay nominal; recursive named bodies are never expanded.
type callInstantiationBuilder struct {
	types       map[string]map[string]any
	instances   map[string]map[string]any
	memberships []map[string]any
	omitted     int
	binders     map[*types.TypeParam]map[string]any
}

func newCallInstantiationBuilder() *callInstantiationBuilder {
	return &callInstantiationBuilder{types: map[string]map[string]any{}, instances: map[string]map[string]any{}, memberships: []map[string]any{}, binders: map[*types.TypeParam]map[string]any{}}
}
func (b *callInstantiationBuilder) bindSignature(owner string, signature *types.Signature) {
	for _, entry := range []struct {
		scope      string
		parameters *types.TypeParamList
	}{{"function", signature.TypeParams()}, {"receiver", signature.RecvTypeParams()}} {
		for i := 0; i < entry.parameters.Len(); i++ {
			parameter := entry.parameters.At(i)
			b.binders[parameter] = map[string]any{"owner": owner, "scope": entry.scope, "index": i}
		}
	}
}
func instantiationJSON(value any) []byte {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if e.Encode(value) != nil {
		return nil
	}
	return bytes.TrimSuffix(b.Bytes(), []byte("\n"))
}
func instantiationKey(value any) string { return evaluationDigest(instantiationJSON(value)) }
func (b *callInstantiationBuilder) encode(t types.Type, fset *token.FileSet, depth int, active map[types.Type]bool) (string, bool, error) {
	if t == nil || depth > 32 || len(b.types) >= 16384 {
		return "", false, fmt.Errorf("type identity bound")
	}
	t = types.Unalias(t)
	if active[t] {
		return "", false, fmt.Errorf("recursive structural type")
	}
	active[t] = true
	defer delete(active, t)
	symbolic := false
	child := func(t types.Type) (string, error) {
		key, s, err := b.encode(t, fset, depth+1, active)
		symbolic = symbolic || s
		return key, err
	}
	tuple := func(t *types.Tuple) ([]string, error) {
		out := []string{}
		if t.Len() > 512 {
			return nil, fmt.Errorf("tuple bound")
		}
		for i := 0; i < t.Len(); i++ {
			key, err := child(t.At(i).Type())
			if err != nil {
				return nil, err
			}
			out = append(out, key)
		}
		return out, nil
	}
	var node map[string]any
	switch n := t.(type) {
	case *types.Basic:
		node = map[string]any{"kind": "basic", "name": n.Name()}
	case *types.Named:
		pkg := "builtin"
		var declaration any = nil
		if n.Obj().Pkg() != nil {
			pkg = n.Obj().Pkg().Path()
			if n.Obj().Parent() != n.Obj().Pkg().Scope() {
				position := fset.PositionFor(n.Obj().Pos(), false)
				if !position.IsValid() {
					return "", false, fmt.Errorf("local named declaration unavailable")
				}
				declaration = map[string]any{"file": filepath.Base(position.Filename), "line": position.Line, "column": position.Column}
			}
		} else if n.Obj() != types.Universe.Lookup("error") && n.Obj() != types.Universe.Lookup("comparable") {
			return "", false, fmt.Errorf("named declaration package missing")
		}
		args := []string{}
		for i := 0; i < n.TypeArgs().Len(); i++ {
			key, err := child(n.TypeArgs().At(i))
			if err != nil {
				return "", false, err
			}
			args = append(args, key)
		}
		captures := []string{}
		if declaration != nil {
			parameters, err := instantiationFreeParameters(n.Underlying())
			if err != nil {
				return "", false, err
			}
			for _, parameter := range parameters {
				key, err := child(parameter)
				if err != nil {
					return "", false, err
				}
				captures = append(captures, key)
			}
			sort.Strings(captures)
		}
		node = map[string]any{"kind": "named", "package": pkg, "name": n.Obj().Name(), "declaration": declaration, "arguments": args, "captures": captures}
	case *types.TypeParam:
		position := fset.PositionFor(n.Obj().Pos(), false)
		if n.Obj().Pkg() == nil || !position.IsValid() {
			return "", false, fmt.Errorf("symbolic binder declaration unavailable")
		}
		constraint, err := child(n.Constraint())
		if err != nil {
			return "", false, err
		}
		symbolic = true
		node = map[string]any{"kind": "parameter", "package": n.Obj().Pkg().Path(), "file": filepath.Base(position.Filename), "line": position.Line, "column": position.Column, "constraint": constraint}
		if binder := b.binders[n]; binder != nil {
			node = map[string]any{"kind": "parameter", "package": n.Obj().Pkg().Path(), "owner": binder["owner"], "scope": binder["scope"], "index": binder["index"], "constraint": constraint}
		}
	case *types.Pointer:
		key, err := child(n.Elem())
		if err != nil {
			return "", false, err
		}
		node = map[string]any{"kind": "pointer", "element": key}
	case *types.Slice:
		key, err := child(n.Elem())
		if err != nil {
			return "", false, err
		}
		node = map[string]any{"kind": "slice", "element": key}
	case *types.Array:
		if n.Len() > 9007199254740991 {
			return "", false, fmt.Errorf("array bound")
		}
		key, err := child(n.Elem())
		if err != nil {
			return "", false, err
		}
		node = map[string]any{"kind": "array", "length": n.Len(), "element": key}
	case *types.Map:
		key, err := child(n.Key())
		if err != nil {
			return "", false, err
		}
		element, err := child(n.Elem())
		if err != nil {
			return "", false, err
		}
		node = map[string]any{"kind": "map", "key": key, "element": element}
	case *types.Chan:
		key, err := child(n.Elem())
		if err != nil {
			return "", false, err
		}
		direction := "both"
		if n.Dir() == types.SendOnly {
			direction = "send"
		}
		if n.Dir() == types.RecvOnly {
			direction = "receive"
		}
		node = map[string]any{"kind": "channel", "direction": direction, "element": key}
	case *types.Tuple:
		elements, err := tuple(n)
		if err != nil {
			return "", false, err
		}
		node = map[string]any{"kind": "tuple", "elements": elements}
	case *types.Signature:
		if n.TypeParams().Len() != 0 {
			return "", false, fmt.Errorf("uninstantiated signature type")
		}
		params, err := tuple(n.Params())
		if err != nil {
			return "", false, err
		}
		results, err := tuple(n.Results())
		if err != nil {
			return "", false, err
		}
		node = map[string]any{"kind": "signature", "parameters": params, "results": results, "variadic": n.Variadic()}
	case *types.Struct:
		if n.NumFields() > 512 {
			return "", false, fmt.Errorf("struct bound")
		}
		fields := []map[string]any{}
		for i := 0; i < n.NumFields(); i++ {
			f := n.Field(i)
			key, err := child(f.Type())
			if err != nil {
				return "", false, err
			}
			pkg := ""
			if !f.Exported() && f.Pkg() != nil {
				pkg = f.Pkg().Path()
			}
			fields = append(fields, map[string]any{"name": f.Name(), "package": pkg, "type": key, "embedded": f.Embedded(), "tag": n.Tag(i)})
		}
		node = map[string]any{"kind": "struct", "fields": fields}
	case *types.Interface:
		n.Complete()
		if n.NumMethods() > 512 || n.NumEmbeddeds() > 512 {
			return "", false, fmt.Errorf("interface bound")
		}
		methods := []map[string]any{}
		for i := 0; i < n.NumMethods(); i++ {
			m := n.Method(i)
			key, err := child(m.Type())
			if err != nil {
				return "", false, err
			}
			pkg := ""
			if !m.Exported() && m.Pkg() != nil {
				pkg = m.Pkg().Path()
			}
			methods = append(methods, map[string]any{"name": m.Name(), "package": pkg, "type": key})
		}
		sort.Slice(methods, func(i, j int) bool {
			return string(instantiationJSON([]any{methods[i]["package"], methods[i]["name"]})) < string(instantiationJSON([]any{methods[j]["package"], methods[j]["name"]}))
		})
		embeddings := []string{}
		for i := 0; i < n.NumEmbeddeds(); i++ {
			key, err := child(n.EmbeddedType(i))
			if err != nil {
				return "", false, err
			}
			embeddings = append(embeddings, key)
		}
		sort.Strings(embeddings)
		unique := []string{}
		for _, key := range embeddings {
			if len(unique) == 0 || unique[len(unique)-1] != key {
				unique = append(unique, key)
			}
		}
		node = map[string]any{"kind": "interface", "methods": methods, "embeddings": unique}
	case *types.Union:
		if n.Len() > 512 {
			return "", false, fmt.Errorf("union bound")
		}
		terms := []map[string]any{}
		for i := 0; i < n.Len(); i++ {
			term := n.Term(i)
			key, err := child(term.Type())
			if err != nil {
				return "", false, err
			}
			terms = append(terms, map[string]any{"tilde": term.Tilde(), "type": key})
		}
		sort.Slice(terms, func(i, j int) bool { return string(instantiationJSON(terms[i])) < string(instantiationJSON(terms[j])) })
		node = map[string]any{"kind": "union", "terms": terms}
	default:
		return "", false, fmt.Errorf("unsupported compiler type")
	}
	key := instantiationKey(node)
	b.types[key] = node
	return key, symbolic, nil
}
func callDesignatorIdentifier(expr ast.Expr) *ast.Ident {
	for {
		p, ok := expr.(*ast.ParenExpr)
		if !ok {
			break
		}
		expr = p.X
	}
	switch n := expr.(type) {
	case *ast.Ident:
		return n
	case *ast.SelectorExpr:
		return n.Sel
	case *ast.IndexExpr:
		return callDesignatorIdentifier(n.X)
	case *ast.IndexListExpr:
		return callDesignatorIdentifier(n.X)
	}
	return nil
}
func receiverNamed(t types.Type) *types.Named {
	t = types.Unalias(t)
	if p, ok := t.(*types.Pointer); ok {
		t = types.Unalias(p.Elem())
	}
	n, _ := t.(*types.Named)
	return n
}
func (b *callInstantiationBuilder) index(compiler, target string) map[string]any {
	typesOut := []map[string]any{}
	for id, t := range b.types {
		typesOut = append(typesOut, map[string]any{"id": id, "type": t})
	}
	sort.Slice(typesOut, func(i, j int) bool { return typesOut[i]["id"].(string) < typesOut[j]["id"].(string) })
	instances := []map[string]any{}
	for id, instance := range b.instances {
		instances = append(instances, map[string]any{"id": id, "instance": instance})
	}
	sort.Slice(instances, func(i, j int) bool { return instances[i]["id"].(string) < instances[j]["id"].(string) })
	sort.Slice(b.memberships, func(i, j int) bool {
		return strings.Compare(string(instantiationJSON(b.memberships[i])), string(instantiationJSON(b.memberships[j]))) < 0
	})
	out := map[string]any{"kind": "GoCallInstantiationIndex", "version": 1, "compiler": compiler, "target": target, "types": typesOut, "instances": instances, "memberships": b.memberships, "omittedCalls": b.omitted}
	// Never turn a representation budget into a missing obligation. Existing
	// generic call unknowns remain, and the omitted count explicitly records loss.
	if len(instantiationJSON(out)) > 4*1024*1024 {
		out["types"] = []any{}
		out["instances"] = []any{}
		out["memberships"] = []any{}
		out["omittedCalls"] = b.omitted + len(b.memberships)
	}
	return out
}

// A local nominal type can close over a surrounding binder without having
// TypeArgs of its own. Its identity must retain those free binders.
func instantiationFreeParameters(t types.Type) ([]*types.TypeParam, error) {
	seen := map[types.Type]bool{}
	parameters := map[*types.TypeParam]bool{}
	count := 0
	var walk func(types.Type, int) error
	walk = func(t types.Type, depth int) error {
		if t == nil || seen[t] {
			return nil
		}
		if depth > 64 || count >= 4096 {
			return fmt.Errorf("free binder discovery bound")
		}
		seen[t] = true
		count++
		t = types.Unalias(t)
		switch n := t.(type) {
		case *types.TypeParam:
			parameters[n] = true
		case *types.Named:
			for i := 0; i < n.TypeArgs().Len(); i++ {
				if err := walk(n.TypeArgs().At(i), depth+1); err != nil {
					return err
				}
			}
			if n.Obj().Pkg() != nil && n.Obj().Parent() != n.Obj().Pkg().Scope() {
				return walk(n.Underlying(), depth+1)
			}
		case *types.Pointer:
			return walk(n.Elem(), depth+1)
		case *types.Slice:
			return walk(n.Elem(), depth+1)
		case *types.Array:
			return walk(n.Elem(), depth+1)
		case *types.Map:
			if err := walk(n.Key(), depth+1); err != nil {
				return err
			}
			return walk(n.Elem(), depth+1)
		case *types.Chan:
			return walk(n.Elem(), depth+1)
		case *types.Struct:
			for i := 0; i < n.NumFields(); i++ {
				if err := walk(n.Field(i).Type(), depth+1); err != nil {
					return err
				}
			}
		case *types.Signature:
			if err := walk(n.Params(), depth+1); err != nil {
				return err
			}
			return walk(n.Results(), depth+1)
		case *types.Tuple:
			for i := 0; i < n.Len(); i++ {
				if err := walk(n.At(i).Type(), depth+1); err != nil {
					return err
				}
			}
		case *types.Interface:
			n.Complete()
			for i := 0; i < n.NumMethods(); i++ {
				if err := walk(n.Method(i).Type(), depth+1); err != nil {
					return err
				}
			}
			for i := 0; i < n.NumEmbeddeds(); i++ {
				if err := walk(n.EmbeddedType(i), depth+1); err != nil {
					return err
				}
			}
		case *types.Union:
			for i := 0; i < n.Len(); i++ {
				if err := walk(n.Term(i).Type(), depth+1); err != nil {
					return err
				}
			}
		}
		return nil
	}
	if err := walk(t, 0); err != nil {
		return nil, err
	}
	out := []*types.TypeParam{}
	for p := range parameters {
		out = append(out, p)
	}
	return out, nil
}
