package main

// The sidecar is produced by the same selected-source native invocation as the
// declaration effects. It reanalyzes original bodies under a private compiler
// type environment; publication supplies receipt-derived callable digests later.
import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

type nativeInstanceAuthorityError struct {
	details []map[string]any
	omitted int
}

func (e *nativeInstanceAuthorityError) Error() string {
	return "specialized-callee-authority-unavailable"
}

type nativeInstanceDecoder struct {
	analyzer *effectAnalyzer
	index    *callInstantiationBuilder
	cache    map[string]types.Type
	active   map[string]bool
}

func (d *nativeInstanceDecoder) decode(key string, depth int) (types.Type, error) {
	if t, ok := d.cache[key]; ok {
		return t, nil
	}
	if depth > 64 || d.active[key] {
		return nil, fmt.Errorf("instance type decoding bound")
	}
	n := d.index.types[key]
	if n == nil {
		return nil, fmt.Errorf("instance type absent")
	}
	var normalized map[string]any
	if err := json.Unmarshal(instantiationJSON(n), &normalized); err != nil {
		return nil, err
	}
	n = normalized
	d.active[key] = true
	defer delete(d.active, key)
	child := func(field string) (types.Type, error) {
		k, ok := n[field].(string)
		if !ok {
			return nil, fmt.Errorf("instance child absent")
		}
		return d.decode(k, depth+1)
	}
	var result types.Type
	switch n["kind"] {
	case "basic":
		for _, t := range types.Typ {
			if t != nil && t.Name() == n["name"] {
				result = t
				break
			}
		}
	case "named":
		if n["declaration"] != nil {
			return nil, fmt.Errorf("captured local named instance unavailable")
		}
		pkg, name := n["package"].(string), n["name"].(string)
		var object types.Object
		if pkg == "builtin" {
			object = types.Universe.Lookup(name)
		} else {
			p, err := d.analyzer.importer.Import(pkg)
			if err != nil {
				return nil, err
			}
			object = p.Scope().Lookup(name)
		}
		if object == nil {
			return nil, fmt.Errorf("named instance declaration unavailable")
		}
		result = types.Unalias(object.Type())
		args := []types.Type{}
		for _, raw := range n["arguments"].([]any) {
			arg, err := d.decode(raw.(string), depth+1)
			if err != nil {
				return nil, err
			}
			args = append(args, arg)
		}
		if len(args) > 0 {
			var err error
			result, err = types.Instantiate(types.NewContext(), result, args, true)
			if err != nil {
				return nil, err
			}
		}
	case "pointer", "slice", "array", "channel":
		e, err := child("element")
		if err != nil {
			return nil, err
		}
		switch n["kind"] {
		case "pointer":
			result = types.NewPointer(e)
		case "slice":
			result = types.NewSlice(e)
		case "array":
			result = types.NewArray(e, int64(n["length"].(float64)))
		case "channel":
			dir := types.SendRecv
			if n["direction"] == "send" {
				dir = types.SendOnly
			} else if n["direction"] == "receive" {
				dir = types.RecvOnly
			}
			result = types.NewChan(dir, e)
		}
	case "map":
		k, err := child("key")
		if err != nil {
			return nil, err
		}
		e, err := child("element")
		if err != nil {
			return nil, err
		}
		result = types.NewMap(k, e)
	case "signature":
		tuple := func(raw any) (*types.Tuple, error) {
			vars := []*types.Var{}
			for _, key := range raw.([]any) {
				t, err := d.decode(key.(string), depth+1)
				if err != nil {
					return nil, err
				}
				vars = append(vars, types.NewVar(token.NoPos, nil, "", t))
			}
			return types.NewTuple(vars...), nil
		}
		p, err := tuple(n["parameters"])
		if err != nil {
			return nil, err
		}
		r, err := tuple(n["results"])
		if err != nil {
			return nil, err
		}
		result = types.NewSignatureType(nil, nil, nil, p, r, n["variadic"].(bool))
	case "interface":
		methods := []*types.Func{}
		embedded := []types.Type{}
		for _, raw := range n["methods"].([]any) {
			m := raw.(map[string]any)
			typ, err := d.decode(m["type"].(string), depth+1)
			if err != nil {
				return nil, err
			}
			var pkg *types.Package
			if path := m["package"].(string); path != "" {
				pkg, err = d.analyzer.importer.Import(path)
				if err != nil {
					return nil, err
				}
			}
			signature, ok := typ.(*types.Signature)
			if !ok {
				return nil, fmt.Errorf("interface method type unavailable")
			}
			methods = append(methods, types.NewFunc(token.NoPos, pkg, m["name"].(string), signature))
		}
		for _, raw := range n["embeddings"].([]any) {
			typ, err := d.decode(raw.(string), depth+1)
			if err != nil {
				return nil, err
			}
			embedded = append(embedded, typ)
		}
		result = types.NewInterfaceType(methods, embedded).Complete()
	default:
		return nil, fmt.Errorf("unsupported concrete instance type %v", n["kind"])
	}
	if result == nil {
		return nil, fmt.Errorf("instance type unavailable")
	}
	d.cache[key] = result
	return result, nil
}

func nativeInstanceIndex(raw map[string]any) *callInstantiationBuilder {
	b := newCallInstantiationBuilder()
	if raw == nil {
		return b
	}
	for _, row := range raw["types"].([]any) {
		entry := row.(map[string]any)
		b.types[entry["id"].(string)] = entry["type"].(map[string]any)
	}
	for _, row := range raw["instances"].([]any) {
		entry := row.(map[string]any)
		b.instances[entry["id"].(string)] = entry["instance"].(map[string]any)
	}
	for _, row := range raw["memberships"].([]any) {
		b.memberships = append(b.memberships, row.(map[string]any))
	}
	b.omitted = int(raw["omittedCalls"].(float64))
	return b
}

func nativeBodyInstance(index *callInstantiationBuilder, fset *token.FileSet, origin *types.Func, signature *types.Signature, arguments []types.Type, allowConcreteMethod bool) (string, error) {
	id := effectFunctionID(origin.Origin())
	declaration := origin.Origin().Type().(*types.Signature)
	index.bindSignature(id, declaration)
	functionArgs, receiverArgs := []types.Type{}, []types.Type{}
	if declaration.TypeParams().Len() > 0 {
		functionArgs = arguments
	}
	if signature.Recv() != nil {
		named := receiverNamed(signature.Recv().Type())
		if named == nil {
			return "", fmt.Errorf("nested receiver type unavailable")
		}
		for i := 0; i < named.TypeArgs().Len(); i++ {
			receiverArgs = append(receiverArgs, named.TypeArgs().At(i))
		}
	}
	concreteMethod := declaration.TypeParams().Len()+declaration.RecvTypeParams().Len() == 0
	if concreteMethod && signature.Recv() == nil {
		requested := false
		if demand := evaluationSummaryDemandRequest; demand != nil {
			for _, actual := range demand.Actuals {
				if actual.Owner == id {
					requested = true
					break
				}
			}
		}
		if !requested {
			return "", nil
		}
	}

	symbolic := false
	encode := func(t types.Type) (string, error) {
		key, s, err := index.encode(t, fset, 0, map[types.Type]bool{})
		symbolic = symbolic || s
		return key, err
	}
	keys := func(values []types.Type) ([]string, error) {
		out := []string{}
		for _, t := range values {
			k, err := encode(t)
			if err != nil {
				return nil, err
			}
			out = append(out, k)
		}
		return out, nil
	}
	fargs, err := keys(functionArgs)
	if err != nil {
		return "", err
	}
	rargs, err := keys(receiverArgs)
	if err != nil {
		return "", err
	}
	bindings := []map[string]any{}
	for _, entry := range []struct {
		params *types.TypeParamList
		args   []types.Type
	}{{declaration.TypeParams(), functionArgs}, {declaration.RecvTypeParams(), receiverArgs}} {
		if entry.params.Len() != len(entry.args) {
			return "", fmt.Errorf("nested instance binder arity differs")
		}
		for i, arg := range entry.args {
			p, _, err := index.encode(entry.params.At(i), fset, 0, map[types.Type]bool{})
			if err != nil {
				return "", err
			}
			v, err := encode(arg)
			if err != nil {
				return "", err
			}
			bindings = append(bindings, map[string]any{"parameter": p, "argument": v})
		}
	}
	params, results := []types.Type{}, []types.Type{}
	for i := 0; i < signature.Params().Len(); i++ {
		params = append(params, signature.Params().At(i).Type())
	}
	for i := 0; i < signature.Results().Len(); i++ {
		results = append(results, signature.Results().At(i).Type())
	}
	pkeys, err := keys(params)
	if err != nil {
		return "", err
	}
	rkeys, err := keys(results)
	if err != nil {
		return "", err
	}
	var receiver any = nil
	if signature.Recv() != nil {
		receiver, err = encode(signature.Recv().Type())
		if err != nil {
			return "", err
		}
	}
	descriptor := map[string]any{"origin": id, "bindings": bindings, "functionTypeArguments": fargs, "receiverTypeArguments": rargs, "signature": map[string]any{"receiver": receiver, "parameters": pkeys, "results": rkeys, "variadic": signature.Variadic()}, "symbolic": symbolic}
	key := instantiationKey(descriptor)
	// Zero-binder typed method bodies are nominated only from exact demanded
	// closure discovery. Emission can reuse one, never broaden the work scope.
	if concreteMethod && !allowConcreteMethod {
		if _, exists := index.instances[key]; !exists {
			return "", nil
		}
	}
	if _, exists := index.instances[key]; !exists && len(index.instances) >= 4096 {
		return "", fmt.Errorf("nested instance count bound")
	}
	var canonical map[string]any
	must(json.Unmarshal(instantiationJSON(descriptor), &canonical))
	index.instances[key] = canonical
	return key, nil
}

func (a *effectAnalyzer) instantiatedRecord(index *callInstantiationBuilder, instanceID string, record map[string]any, ref map[string]any, declarations map[string]map[string]any, allowConcreteMethods bool) (map[string]any, error) {
	descriptor := index.instances[instanceID]
	if descriptor["symbolic"] == true {
		return nil, fmt.Errorf("symbolic instance body unavailable")
	}
	id := descriptor["origin"].(string)
	pkg := id[:strings.IndexByte(id, '#')]
	loaded := a.load(pkg)
	if loaded.error != "" {
		return nil, fmt.Errorf("instance source package unavailable")
	}
	decl, ok := loaded.decls[id]
	if !ok || decl.fn.Body == nil || loaded.linked[decl.obj.Name()] {
		return nil, fmt.Errorf("instance body unavailable")
	}
	if record["fileDigest"] != digest(decl.body) {
		return nil, fmt.Errorf("instance declaration source differs")
	}
	original := decl.obj.Type().(*types.Signature)
	index.bindSignature(id, original)
	parameters := []*types.TypeParam{}
	for _, list := range []*types.TypeParamList{original.TypeParams(), original.RecvTypeParams()} {
		for i := 0; i < list.Len(); i++ {
			parameters = append(parameters, list.At(i))
		}
	}
	rawBindings := descriptor["bindings"].([]any)
	if len(parameters) != len(rawBindings) {
		return nil, fmt.Errorf("instance binder arity differs")
	}
	decoder := &nativeInstanceDecoder{a, index, map[string]types.Type{}, map[string]bool{}}
	bindings := map[*types.TypeParam]types.Type{}
	for i, p := range parameters {
		binding := rawBindings[i].(map[string]any)
		key, _, err := index.encode(p, a.fset, 0, map[types.Type]bool{})
		if err != nil || key != binding["parameter"] {
			return nil, fmt.Errorf("instance binder source differs")
		}
		arg, err := decoder.decode(binding["argument"].(string), 0)
		if err != nil {
			return nil, err
		}
		bindings[p] = arg
	}
	substitution := newEvaluationTypeSubstitution(bindings)
	typ, err := substitution.apply(original, 0)
	if err != nil {
		return nil, err
	}
	signature := typ.(*types.Signature)
	key := func(t types.Type) (string, error) {
		value, symbolic, err := index.encode(t, a.fset, 0, map[types.Type]bool{})
		if err != nil {
			return "", err
		}
		if symbolic {
			return "", fmt.Errorf("specialized body retains symbolic type")
		}
		return value, nil
	}
	var receiver any = nil
	if signature.Recv() != nil {
		receiver, err = key(signature.Recv().Type())
		if err != nil {
			return nil, err
		}
	}
	parameterKeys, resultKeys := []string{}, []string{}
	for i := 0; i < signature.Params().Len(); i++ {
		k, e := key(signature.Params().At(i).Type())
		if e != nil {
			return nil, e
		}
		parameterKeys = append(parameterKeys, k)
	}
	for i := 0; i < signature.Results().Len(); i++ {
		k, e := key(signature.Results().At(i).Type())
		if e != nil {
			return nil, e
		}
		resultKeys = append(resultKeys, k)
	}
	signatureKeys := map[string]any{"receiver": receiver, "parameters": parameterKeys, "results": resultKeys, "variadic": signature.Variadic()}
	if string(instantiationJSON(signatureKeys)) != string(instantiationJSON(descriptor["signature"])) {
		return nil, fmt.Errorf("specialized signature structural identity differs")
	}
	info, release, err := substitution.bodyInfo(loaded.info, decl.fn.Body)
	if err != nil {
		return nil, err
	}
	defer release()
	// No caller may observe this private declaration/cache. Other declarations
	// in the same package are unavailable here until independently specialized.
	privatePackage := *loaded
	privatePackage.info = info
	privatePackage.decls = map[string]effectDeclaration{id: {fn: decl.fn, obj: types.NewFunc(decl.obj.Pos(), decl.obj.Pkg(), decl.obj.Name(), signature), file: decl.file, body: decl.body}}
	private := *a
	private.loaded = map[string]*effectPackage{}
	for name, value := range a.loaded {
		private.loaded[name] = value
	}
	private.loaded[pkg] = &privatePackage
	private.results = map[string]*functionEffect{}
	private.visiting = map[string]bool{}
	private.foreign = map[string]*functionEffect{}
	private.accessed = map[string]bool{}
	effect := private.analyze(id)
	if effect == nil {
		return nil, fmt.Errorf("specialized effect unavailable")
	}
	raw, err := json.Marshal(effect)
	if err != nil {
		return nil, err
	}
	var native map[string]any
	must(json.Unmarshal(raw, &native))
	// Resolve each original call using the substituted compiler context. Two
	// instances of one declaration remain distinct qualified references.
	refsByKey := map[string]any{}
	callInstances := map[*ast.CallExpr]string{}
	unresolvedCalls := false
	missingAuthority := &nativeInstanceAuthorityError{details: []map[string]any{}}
	var callFailure error
	// Discovery nominates source targets inside literals without evaluating them.
	// Actual emitted declaration effects continue to exclude literal execution.
	discovery := len(declarations) == 0
	literalCalls := map[*ast.CallExpr]bool{}
	if discovery {
		ast.Inspect(decl.fn.Body, func(node ast.Node) bool {
			literal, ok := node.(*ast.FuncLit)
			if !ok {
				return true
			}
			ast.Inspect(literal.Body, func(n ast.Node) bool {
				if call, ok := n.(*ast.CallExpr); ok {
					literalCalls[call] = true
				}
				return true
			})
			return false
		})
	}
	ast.Inspect(decl.fn.Body, func(node ast.Node) bool {
		if callFailure != nil {
			return false
		}
		if _, closure := node.(*ast.FuncLit); closure && !discovery {
			return false
		}
		call, ok := node.(*ast.CallExpr)
		if !ok {
			return true
		}
		target, ok := effectObject(call.Fun, info).(*types.Func)
		if !ok {
			return true
		}
		origin := target.Origin()
		effective, ok := info.TypeOf(call.Fun).(*types.Signature)
		if !ok {
			callFailure = fmt.Errorf("nested callable signature unavailable")
			return false
		}
		arguments := []types.Type{}
		identifier := callDesignatorIdentifier(call.Fun)
		if instance, found := loaded.info.Instances[identifier]; found {
			originalTarget, ok := effectObject(call.Fun, loaded.info).(*types.Func)
			if !ok {
				callFailure = fmt.Errorf("nested generic origin unavailable")
				return false
			}
			origin = originalTarget.Origin()
			for i := 0; i < instance.TypeArgs.Len(); i++ {
				arg, err := substitution.apply(instance.TypeArgs.At(i), 0)
				if err != nil {
					callFailure = err
					return false
				}
				arguments = append(arguments, arg)
			}
			checked, err := types.Instantiate(types.NewContext(), origin.Type(), arguments, true)
			if err != nil || !types.Identical(checked, effective) {
				callFailure = fmt.Errorf("nested instantiated callable differs")
				return false
			}
		}
		if selected, ok := call.Fun.(*ast.SelectorExpr); ok {
			if selection := evaluationSelection(info, selected); selection != nil && selection.Kind() != types.FieldVal {
				effective = target.Type().(*types.Signature)
				if _, dynamic := types.Unalias(selection.Recv()).Underlying().(*types.Interface); dynamic {
					unresolvedCalls = true
					return true
				}
			}
		}
		instance, err := nativeBodyInstance(index, a.fset, origin, effective, arguments, allowConcreteMethods || literalCalls[call])
		if err != nil {
			callFailure = fmt.Errorf("nested callable %s: %w", effectFunctionID(origin), err)
			return false
		}
		if instance != "" {
			callInstances[call] = instance
		}
		called := effectFunctionID(origin)
		if a.instanceRequired != nil {
			a.instanceRequired[called] = true
		}
		declaration := declarations[called]
		if declaration == nil {
			unresolvedCalls = true
			if len(missingAuthority.details) < 32 {
				var calleeInstance any = nil
				if instance != "" {
					calleeInstance = instance
				}
				detail := map[string]any{"callerInstance": instanceID, "callerOrigin": id, "calleeOrigin": called, "calleeInstance": calleeInstance, "requiredAuthority": "source-bound-original-declaration", "retainedDeclarationPresent": false}
				if analyzed := a.results[called]; analyzed != nil {
					detail["analysisStatus"] = analyzed.Status
					detail["analysisReasons"] = analyzed.Reasons
				} else {
					detail["analysisStatus"] = "absent"
				}
				missingAuthority.details = append(missingAuthority.details, detail)
			} else {
				missingAuthority.omitted++
			}
			return true
		}
		authority := "repository-effects"
		if value, ok := declaration["__authority"].(string); ok {
			authority = value
		}
		reference := map[string]any{"domain": declaration["domain"], "authority": authority, "function": called}
		if instance != "" {
			reference["instanceId"] = instance
		}
		refsByKey[string(instantiationJSON(reference))] = reference
		return true
	})
	if callFailure != nil {
		return nil, callFailure
	}
	if len(missingAuthority.details) > 0 || missingAuthority.omitted > 0 {
		return nil, missingAuthority
	}
	refKeys := []string{}
	for k := range refsByKey {
		refKeys = append(refKeys, k)
	}
	sort.Strings(refKeys)
	refs := []any{}
	for _, k := range refKeys {
		refs = append(refs, refsByKey[k])
	}
	native["calls"] = refs
	if unresolvedCalls {
		native["status"] = "unknown"
		native["nonlocalState"] = "unknown"
		reasons := native["reasons"].([]any)
		native["reasons"] = append(reasons, "specialized-callee-authority-unavailable")
	}
	for _, pair := range []struct{ field, list, index string }{{"inputWrites", "writes", "writeIndex"}, {"resultAliases", "aliases", "aliasIndex"}} {
		cap := native[pair.field].(map[string]any)
		for _, v := range cap[pair.list].([]any) {
			item := v.(map[string]any)
			if item["via"] != nil {
				return nil, fmt.Errorf("specialized transitive effect authority unavailable")
			}
		}
	}
	context := &evaluationContext{fset: a.fset, info: info, owner: id, packagePath: pkg, path: record["path"].(string), fileDigest: record["fileDigest"].(string), body: decl.fn.Body, signature: signature, work: &evaluationWork{}, parsedFiles: loaded.parsedFiles, typeKey: key, instanceID: instanceID, callInstances: callInstances}
	fieldFiles := map[string]*receiverFieldSourceFile{}
	context.receiverAdjustment = func(expression ast.Expr, selection evaluationSelectionView, signature *types.Signature) (*evaluationReceiverAdjustment, error) {
		return evaluationBuildReceiverAdjustment(expression, selection, signature, info, key, func(owner types.Type, ordinal int, field *types.Var) (map[string]any, error) {
			if field.Pkg() == nil || !field.Embedded() {
				return nil, fmt.Errorf("receiver field unavailable")
			}
			position := a.fset.PositionFor(field.Pos(), false)
			filename := filepath.Clean(position.Filename)
			selected, ok := a.listed[field.Pkg().Path()]
			if !ok || len(selected.CgoFiles) > 0 {
				return nil, fmt.Errorf("receiver source not selected")
			}
			found := false
			for _, name := range selected.GoFiles {
				if filepath.Clean(filepath.Join(selected.Dir, name)) == filename {
					found = true
					break
				}
			}
			if !found {
				return nil, fmt.Errorf("receiver field outside selected files")
			}
			cached := fieldFiles[filename]
			if cached == nil {
				root, err := filepath.Abs(os.Args[1])
				if err != nil {
					return nil, err
				}
				relative, err := filepath.Rel(root, filename)
				if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
					return nil, fmt.Errorf("receiver external field source unavailable")
				}
				body, err := os.ReadFile(filename)
				if err != nil || len(body) > 4*1024*1024 {
					return nil, fmt.Errorf("receiver field source unavailable or bounded")
				}
				fset := token.NewFileSet()
				file, err := parser.ParseFile(fset, filename, body, parser.SkipObjectResolution)
				if err != nil {
					return nil, err
				}
				cached = &receiverFieldSourceFile{file, fset, filepath.ToSlash(relative), evaluationDigest(body)}
				fieldFiles[filename] = cached
			}
			return evaluationReceiverFieldDeclaration(owner, ordinal, field, a.fset, cached)
		})
	}

	context.declarations = func(pos token.Pos, width int) *evaluationDeclaration {
		first, last := a.fset.PositionFor(pos, false), a.fset.PositionFor(pos+token.Pos(width), false)
		declarationFile := a.fset.PositionFor(decl.fn.Pos(), false).Filename
		if first.Filename != declarationFile || last.Filename != declarationFile {
			return nil
		}
		return &evaluationDeclaration{context.path, context.fileDigest, evaluationRange{first.Offset, last.Offset, first.Line, last.Line, first.Column, last.Column}}
	}
	context.namedCallableProof = a.nativeNamedCallableProof(index, context)
	literalRows := []any{}
	literalOmitted := []string{}
	context.literalCallable = a.nativeLiteralCollector(index, context, record, decl.body, loaded.info, substitution, declarations, &literalRows, &literalOmitted, 0)
	roots, nodes, coverage, unknowns := collectGoFunctionEvaluation(context)
	// Selected actual literal creation remains independently available when the
	// full lexical parent hits a forest bound. No parent completion is invented.
	if demand := evaluationSummaryDemandRequest; demand != nil && original.TypeParams().Len() == 0 && original.RecvTypeParams().Len() == 0 {
		for _, actual := range demand.Actuals {
			if actual.Owner != id || actual.Path != context.path || actual.FileDigest != context.fileDigest {
				continue
			}
			ast.Inspect(decl.fn.Body, func(node ast.Node) bool {
				call, ok := node.(*ast.CallExpr)
				if !ok {
					return true
				}
				span := context.span(call)
				if span.StartOffset != actual.StartOffset || span.EndOffset != actual.EndOffset {
					return true
				}
				// Compiler actual indices include a method receiver; arguments otherwise
				// preserve the original explicit argument order.
				expressions := []ast.Expr{}
				if selector, ok := evaluationUnparen(call.Fun).(*ast.SelectorExpr); ok {
					if selection := evaluationSelection(info, selector); selection != nil && selection.Kind() == types.MethodVal {
						expressions = append(expressions, selector.X)
					}
				}
				expressions = append(expressions, call.Args...)
				if actual.ActualIndex < 0 || actual.ActualIndex >= len(expressions) {
					return false
				}
				literal, ok := evaluationUnparen(expressions[actual.ActualIndex]).(*ast.FuncLit)
				if !ok {
					return false
				}
				isolated := *context
				// Share the parent visit budget; selection does not reset work limits.
				isolated.resetSliceValues()
				isolated.literalCallable = a.nativeLiteralCollector(index, &isolated, record, decl.body, loaded.info, substitution, declarations, &literalRows, &literalOmitted, 0)
				collectGoEvaluation(&isolated, literal)
				return false
			})
		}
	}

	params, results := []string{}, []string{}
	for i := 0; i < signature.Params().Len(); i++ {
		params = append(params, evaluationType(signature.Params().At(i).Type()))
	}
	for i := 0; i < signature.Results().Len(); i++ {
		results = append(results, evaluationType(signature.Results().At(i).Type()))
	}
	var receiverType any = nil
	if signature.Recv() != nil {
		receiverType = evaluationType(signature.Recv().Type())
	}
	summaryRef := map[string]any{"domain": ref["domain"], "authority": ref["authority"], "function": id, "instanceId": instanceID}
	summary := map[string]any{"evaluationVersion": 5, "controlFlow": context.controlFlow, "storageAssignments": map[string]any{"version": 1, "writes": context.storageAssignments}, "callableReturns": map[string]any{"version": 1, "slots": context.callableReturns}, "sliceValues": context.sliceValues(), "ref": summaryRef, "path": record["path"], "fileDigest": record["fileDigest"], "bodyDigest": record["bodyDigest"], "startOffset": record["startOffset"], "endOffset": record["endOffset"], "receiver": signature.Recv() != nil, "receiverType": receiverType, "parameterTypes": params, "resultTypes": results, "signatureTypeKeys": signatureKeys, "roots": roots, "syntaxCoverage": coverage, "nodes": nodes, "unknowns": unknowns}
	// Source identity is the exact original declaration, not synthetic offsets.
	for _, field := range []string{"id", "path", "fileDigest", "bodyDigest", "startOffset", "endOffset", "startLine", "endLine", "receiver", "parameterCount", "resultCount"} {
		native[field] = record[field]
	}
	return map[string]any{"ref": ref, "instanceId": instanceID, "effect": native, "evaluation": summary, "__literalRows": literalRows, "__literalOmitted": literalOmitted}, nil
}

// Nomination is not authority. Discover typed nested targets before the ordinary
// source-declaration pass, so that pass independently admits their original
// bodies. No specialized record is reused as a declaration certificate.
func discoverNativeInstanceRoots(facts repositoryEffectFacts, a *effectAnalyzer, priority map[string]int, nominate func(string, int)) map[string]bool {
	index := nativeInstanceIndex(facts.CallInstantiationIndex)
	// Only exact requested source callers nominate zero-binder lexical parents.
	// The original declaration remains independently retained and admitted.
	if demand := evaluationSummaryDemandRequest; demand != nil {
		for _, actual := range demand.Actuals {
			split := strings.IndexByte(actual.Owner, '#')
			if split <= 0 || facts.SourceDigests[actual.Path] != actual.FileDigest {
				continue
			}
			loaded := a.load(actual.Owner[:split])
			decl, ok := loaded.decls[actual.Owner]
			if !ok || digest(decl.body) != actual.FileDigest || decl.fn.Body == nil {
				continue
			}
			bodyStart, bodyEnd := a.fset.PositionFor(decl.fn.Body.Pos(), false).Offset, a.fset.PositionFor(decl.fn.Body.End(), false).Offset
			if actual.StartOffset < bodyStart || actual.EndOffset > bodyEnd {
				continue
			}
			signature, ok := decl.obj.Type().(*types.Signature)
			if !ok || signature.TypeParams().Len() != 0 || signature.RecvTypeParams().Len() != 0 {
				continue
			}
			_, _ = nativeBodyInstance(index, a.fset, decl.obj, signature, nil, true)
		}
	}
	a.instanceRequired = map[string]bool{}
	queue := []string{}
	seen := map[string]bool{}
	for id := range index.instances {
		queue = append(queue, id)
		seen[id] = true
	}
	order := func(ids []string) {
		sort.Slice(ids, func(i, j int) bool {
			left, right := priority[index.instances[ids[i]]["origin"].(string)], priority[index.instances[ids[j]]["origin"].(string)]
			if left != right {
				return left > right
			}
			return ids[i] < ids[j]
		})
	}
	order(queue)
	notified := map[string]int{}
	for cursor := 0; cursor < len(queue) && cursor < 4096; cursor++ {
		id := queue[cursor]
		descriptor := index.instances[id]
		if descriptor["symbolic"] == true {
			continue
		}
		origin := descriptor["origin"].(string)
		rank := priority[origin]
		nominate(origin, rank)
		a.instanceRequired[origin] = true
		effect := a.analyze(origin)
		if effect == nil || effect.Path == "" {
			continue
		}
		raw, err := json.Marshal(effect)
		if err != nil {
			continue
		}
		record := map[string]any{}
		if json.Unmarshal(raw, &record) != nil {
			continue
		}
		record["domain"] = "dependency"
		allRequired := a.instanceRequired
		a.instanceRequired = map[string]bool{}
		allowNestedConcrete := rank >= 2
		if args, ok := descriptor["functionTypeArguments"].([]any); ok && len(args) == 0 {
			if receiverArgs, ok := descriptor["receiverTypeArguments"].([]any); ok && len(receiverArgs) == 0 {
				allowNestedConcrete = false
			}
		}
		_, _ = a.instantiatedRecord(index, id, record, map[string]any{"domain": "dependency", "authority": "dependency-effects", "function": origin}, map[string]map[string]any{}, allowNestedConcrete)
		localRequired := a.instanceRequired
		a.instanceRequired = allRequired
		for _, required := range effectSorted(localRequired) {
			allRequired[required] = true
			previous, seen := notified[required]
			if !seen || rank > previous {
				notified[required] = rank
				nominate(required, rank)
			}
		}
		added := []string{}
		for key := range index.instances {
			if !seen[key] {
				seen[key] = true
				nestedOrigin := index.instances[key]["origin"].(string)
				if priority[nestedOrigin] < rank {
					priority[nestedOrigin] = rank
				}
				added = append(added, key)
			}
		}
		sort.Strings(added)
		queue = append(queue, added...)
		order(queue[cursor+1:])
	}
	// Preserve nominated structural identities for emission. Physical call
	// memberships remain unchanged; these rows grant no body/source authority.
	if facts.CallInstantiationIndex != nil {
		var expanded map[string]any
		must(json.Unmarshal(instantiationJSON(index.index(facts.Compiler, facts.Target)), &expanded))
		for key, value := range expanded {
			facts.CallInstantiationIndex[key] = value
		}
	}
	return a.instanceRequired
}

func writeNativeInstantiatedEffects(output string, facts repositoryEffectFacts, a *effectAnalyzer, records []map[string]any) {
	index := nativeInstanceIndex(facts.CallInstantiationIndex)
	rows := []any{}
	literalRows := []any{}
	literalOmitted := []string{}
	omitted := []string{}
	unknowns := map[string]bool{}
	omissionReasons := map[string]string{}
	omissionDetails := map[string]any{}
	byID := map[string]map[string]any{}
	for _, record := range records {
		byID[record["id"].(string)] = record
	}
	ids := []string{}
	for id := range index.instances {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	queued := map[string]bool{}
	for _, id := range ids {
		queued[id] = true
	}
	for cursor := 0; cursor < len(ids); cursor++ {
		id := ids[cursor]
		descriptor := index.instances[id]
		record := byID[descriptor["origin"].(string)]
		if a == nil || record == nil {
			omitted = append(omitted, id)
			unknowns["instance-declaration-authority-unavailable"] = true
			omissionReasons[id] = "instance-declaration-authority-unavailable"
			continue
		}
		authority := "repository-effects"
		if value, ok := record["__authority"].(string); ok {
			authority = value
		}
		ref := map[string]any{"domain": record["domain"], "authority": authority, "function": descriptor["origin"]}
		row, err := a.instantiatedRecord(index, id, record, ref, byID, false)
		added := []string{}
		for key := range index.instances {
			if !queued[key] {
				added = append(added, key)
				queued[key] = true
			}
		}
		sort.Strings(added)
		ids = append(ids, added...)
		if err != nil {
			omitted = append(omitted, id)
			unknowns[err.Error()] = true
			omissionReasons[id] = err.Error()
			if authority, ok := err.(*nativeInstanceAuthorityError); ok {
				omissionDetails[id] = map[string]any{"missingCallees": authority.details, "omittedDetails": authority.omitted}
			}
			continue
		}
		if len(rows) >= 2048 {
			omitted = append(omitted, id)
			unknowns["instance-record-count-bound"] = true
			omissionReasons[id] = "instance-record-count-bound"
		} else {
			for _, literal := range row["__literalRows"].([]any) {
				if len(literalRows) < 2048 {
					literalRows = append(literalRows, literal)
				} else {
					literalOmitted = append(literalOmitted, literal.(map[string]any)["literalId"].(string))
				}
			}
			literalOmitted = append(literalOmitted, row["__literalOmitted"].([]string)...)
			delete(row, "__literalRows")
			delete(row, "__literalOmitted")
			rows = append(rows, row)
		}
	}
	raw := map[string]any{"kind": "GoNativeInstantiatedEffects", "version": 1, "compiler": facts.Compiler, "target": facts.Target, "records": rows, "omittedInstances": omitted, "unknowns": effectSorted(unknowns)}
	sort.Slice(literalRows, func(i, j int) bool {
		return literalRows[i].(map[string]any)["literalId"].(string) < literalRows[j].(map[string]any)["literalId"].(string)
	})
	sort.Strings(literalOmitted)
	literalEnvelope := map[string]any{"kind": "GoNativeLiteralCallables", "version": 1, "records": literalRows, "omitted": literalOmitted, "unknowns": []string{}}
	result := map[string]any{"callInstantiationIndex": index.index(facts.Compiler, facts.Target), "instantiatedEffects": raw, "literalCallables": literalEnvelope}
	attachReceipts := func() {
		if receipts := finalGoInstanceSummaryDemandReceipts(raw["records"].([]any), rows); receipts != nil {
			result["evaluationSummaryDemandReceipts"] = receipts
		}
	}
	attachReceipts()
	body, err := json.Marshal(result)
	must(err)
	if len(body) > 8*1024*1024 {
		// Fit whole typed dependency components. Requested lexical/callee roots are
		// scheduled first; every excluded body remains explicitly omitted. A retained
		// component cannot borrow a missing nested body or drop a literal obligation.
		candidates := map[string]any{}
		costs := map[string]int{}
		edges := map[string][]string{}
		for _, v := range rows {
			r := v.(map[string]any)
			candidates["i:"+r["instanceId"].(string)] = r
		}
		for _, v := range literalRows {
			r := v.(map[string]any)
			candidates["l:"+r["literalId"].(string)] = r
		}
		for id, v := range candidates {
			encoded, e := json.Marshal(v)
			must(e)
			costs[id] = len(encoded) + 1
			var normalized any
			must(json.Unmarshal(encoded, &normalized))
			references := map[string]bool{}
			var scan func(any)
			scan = func(value any) {
				switch n := value.(type) {
				case []any:
					for _, child := range n {
						scan(child)
					}
				case map[string]any:
					for key, child := range n {
						if text, ok := child.(string); ok {
							switch key {
							case "instanceId", "callerInstanceId", "parentInstanceId":
								references["i:"+text] = true
							case "literalId":
								references["l:"+text] = true
							}
						}
						scan(child)
					}
				}
			}
			scan(normalized)
			edges[id] = effectSorted(references)
		}
		// A selected actual can be the creation anchor even when the parent
		// forest is bounded. Retain those literal bodies with their parent too.
		for _, v := range literalRows {
			r := v.(map[string]any)
			parent := "i:" + r["parentInstanceId"].(string)
			edges[parent] = append(edges[parent], "l:"+r["literalId"].(string))
		}
		allLiteralOmitted := map[string]bool{}
		for _, id := range literalOmitted {
			allLiteralOmitted[id] = true
		}
		for _, v := range literalRows {
			allLiteralOmitted[v.(map[string]any)["literalId"].(string)] = true
		}
		raw["records"] = []any{}
		raw["omittedInstances"] = ids
		raw["unknowns"] = append(effectSorted(unknowns), "instance-sidecar-byte-bound")
		literalEnvelope["records"] = []any{}
		literalEnvelope["omitted"] = effectSorted(allLiteralOmitted)
		literalEnvelope["unknowns"] = []string{"instance-sidecar-byte-bound"}
		attachReceipts()
		overhead, e := json.Marshal(result)
		must(e)
		// Mixed receipt outcomes are bounded by the sum of the all-omitted
		// envelope and a second full retained receipt (plus numeric slack).
		receiptReserve := 0
		if receipts := finalGoInstanceSummaryDemandReceipts(rows, rows); receipts != nil {
			bytes, e := json.Marshal(receipts)
			must(e)
			receiptReserve = len(bytes) + 64
		}
		available := 8*1024*1024 - len(overhead) - receiptReserve
		priority := map[string]int{}
		exactInstances := map[string]bool{}
		if demand := evaluationSummaryDemandRequest; demand != nil {
			for _, actual := range demand.Actuals {
				priority[actual.Owner] = 3
				for _, membership := range index.memberships {
					if membership["owner"] == actual.Owner && membership["path"] == actual.Path && membership["fileDigest"] == actual.FileDigest && fmt.Sprint(membership["startOffset"]) == fmt.Sprint(actual.StartOffset) && fmt.Sprint(membership["endOffset"]) == fmt.Sprint(actual.EndOffset) {
						if id, ok := membership["instance"].(string); ok {
							exactInstances[id] = true
						}
					}
				}
			}
			if demand.Summaries != nil {
				for _, summary := range *demand.Summaries {
					priority[summary.Ref.Function] = 2
				}
			}
		}
		order := []string{}
		for id := range candidates {
			order = append(order, id)
		}
		rank := func(id string) int {
			if strings.HasPrefix(id, "i:") {
				r := candidates[id].(map[string]any)
				if rank := priority[r["ref"].(map[string]any)["function"].(string)]; rank > 0 {
					return rank
				}
				if exactInstances[r["instanceId"].(string)] {
					return 2
				}
			}
			return 0
		}
		sort.Slice(order, func(i, j int) bool {
			a, b := rank(order[i]), rank(order[j])
			if a != b {
				return a > b
			}
			return order[i] < order[j]
		})
		selected := map[string]bool{}
		for _, root := range order {
			if selected[root] {
				continue
			}
			component := map[string]bool{}
			queue := []string{root}
			valid := true
			cost := 0
			for len(queue) > 0 {
				id := queue[len(queue)-1]
				queue = queue[:len(queue)-1]
				if selected[id] || component[id] {
					continue
				}
				if candidates[id] == nil {
					if strings.HasPrefix(root, "i:") {
						omissionDetails[strings.TrimPrefix(root, "i:")] = map[string]any{"delivery": "missing-component-member", "member": id}
						omissionReasons[strings.TrimPrefix(root, "i:")] = "instance-delivery-component-unavailable"
					}
					valid = false
					break
				}
				component[id] = true
				cost += costs[id]
				if cost > available {
					if strings.HasPrefix(root, "i:") {
						omissionDetails[strings.TrimPrefix(root, "i:")] = map[string]any{"delivery": "component-byte-bound", "requiredAtLeast": cost, "available": available}
						omissionReasons[strings.TrimPrefix(root, "i:")] = "instance-delivery-component-byte-bound"
					}
					valid = false
					break
				}
				queue = append(queue, edges[id]...)
			}
			if valid {
				for id := range component {
					selected[id] = true
				}
				available -= cost
			}
		}
		keptRows, keptLiterals := []any{}, []any{}
		missing := map[string]bool{}
		for _, id := range omitted {
			missing[id] = true
		}
		for _, v := range rows {
			r := v.(map[string]any)
			id := r["instanceId"].(string)
			if selected["i:"+id] {
				keptRows = append(keptRows, v)
			} else {
				missing[id] = true
			}
		}
		for _, v := range literalRows {
			r := v.(map[string]any)
			id := r["literalId"].(string)
			if selected["l:"+id] {
				keptLiterals = append(keptLiterals, v)
				delete(allLiteralOmitted, id)
			}
		}
		raw["records"], raw["omittedInstances"] = keptRows, effectSorted(missing)
		literalEnvelope["records"], literalEnvelope["omitted"] = keptLiterals, effectSorted(allLiteralOmitted)
		attachReceipts()
		body, err = json.Marshal(result)
		must(err)
	}

	if len(body) > 8*1024*1024 {
		must(fmt.Errorf("instance sidecar metadata exceeds byte bound after fitting"))
	}
	writeNativeCompilerSourceFiles(output, a, raw["records"].([]any), literalEnvelope["records"].([]any))
	file, err := os.OpenFile(filepath.Join(filepath.Dir(output), "pw-go-instantiated-effects.json"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	must(err)
	_, err = file.Write(body)
	closeErr := file.Close()
	must(err)
	must(closeErr)
	// Diagnostic detail is deliberately outside the proof sidecar contract. It
	// records native refusal causes per identity without granting any authority.
	diagnostic, err := json.Marshal(map[string]any{"kind": "GoInstanceOmissionDiagnostics", "version": 1, "proofAuthority": false, "reasons": omissionReasons, "details": omissionDetails})
	must(err)
	if len(diagnostic) <= 1024*1024 {
		file, err := os.OpenFile(filepath.Join(filepath.Dir(output), "pw-go-instantiated-effects-diagnostics.json"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		must(err)
		_, err = file.Write(diagnostic)
		closeErr := file.Close()
		must(err)
		must(closeErr)
	}
}

// Persist only selected dependency files already read by the same typed native
// invocation. The index is a transport inventory, not independent authority.
func writeNativeCompilerSourceFiles(output string, a *effectAnalyzer, rows []any, literals []any) {
	const maxFileBytes = 4 * 1024 * 1024
	const maxTotalBytes = 32 * 1024 * 1024
	directory := filepath.Join(filepath.Dir(output), "pw-go-compiler-source-files")
	must(os.Mkdir(directory, 0700))
	files, omitted := []map[string]any{}, []map[string]any{}
	seen, written := map[string]bool{}, map[string]bool{}
	total := 0
	for _, value := range rows {
		row, ok := value.(map[string]any)
		if !ok {
			panic("native source row shape")
		}
		ref, ok := row["ref"].(map[string]any)
		if !ok {
			panic("native source ref shape")
		}
		if ref["domain"] != "dependency" || row["evaluation"] == nil {
			continue
		}
		effect, ok := row["effect"].(map[string]any)
		if !ok {
			panic("native source effect shape")
		}
		summary, ok := row["evaluation"].(map[string]any)
		if !ok {
			panic("native source summary shape")
		}
		origin, ok := ref["function"].(string)
		if !ok {
			panic("native source origin shape")
		}
		separator := strings.IndexByte(origin, '#')
		if separator <= 0 {
			panic("native source origin identity")
		}
		pkg := origin[:separator]
		path, pathOK := effect["path"].(string)
		fileDigest, digestOK := effect["fileDigest"].(string)
		packageDigest, packageOK := effect["packageSourceDigest"].(string)
		if !pathOK || !digestOK || !packageOK {
			panic("native source tuple shape")
		}
		tuple := map[string]any{"package": pkg, "packageSourceDigest": packageDigest, "path": path, "fileDigest": fileDigest}
		key := string(instantiationJSON(tuple))
		if seen[key] {
			continue
		}
		seen[key] = true
		omit := func(reason string) { tuple["reason"] = reason; omitted = append(omitted, tuple) }
		if a == nil || effect["package"] != pkg || summary["path"] != path || summary["fileDigest"] != fileDigest {
			omit("selected-source-identity-unavailable")
			continue
		}
		binding, bound := a.bindings[pkg]
		loaded := a.loaded[pkg]
		if !bound || binding.SourceDigest != packageDigest || loaded == nil || loaded.error != "" {
			omit("selected-package-source-unavailable")
			continue
		}
		declaration, found := loaded.decls[origin]
		if !found || declaration.file != path || digest(declaration.body) != fileDigest {
			omit("typed-declaration-source-unavailable")
			continue
		}
		data := declaration.body
		if len(data) > maxFileBytes {
			omit("source-file-byte-bound")
			continue
		}
		if !written[fileDigest] {
			if total+len(data) > maxTotalBytes {
				omit("source-aggregate-byte-bound")
				continue
			}
			// digest(data) above establishes the canonical sha256 prefix and filename.
			name := strings.TrimPrefix(fileDigest, "sha256:") + ".go"
			file, err := os.OpenFile(filepath.Join(directory, name), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
			must(err)
			_, writeErr := file.Write(data)
			closeErr := file.Close()
			must(writeErr)
			must(closeErr)
			written[fileDigest] = true
			total += len(data)
		}
		tuple["bytes"] = len(data)
		files = append(files, tuple)
	}

	// Named callable result declarations can be in a different selected file from
	// the function body. Capture only the exact typed proof file, under the same
	// per-file/aggregate bounds as summary sources.
	for _, raw := range append(append([]any{}, rows...), literals...) {
		row := raw.(map[string]any)
		summary, _ := row["evaluation"].(map[string]any)
		if summary == nil {
			continue
		}
		certificate, _ := summary["callableReturns"].(map[string]any)
		if certificate == nil {
			continue
		}
		slots, _ := certificate["slots"].([]map[string]any)
		for _, slot := range slots {
			proof, _ := slot["named"].(map[string]any)
			if proof == nil {
				continue
			}
			pkg := proof["package"].(string)
			path := proof["path"].(string)
			root, _ := filepath.Abs(os.Args[1])
			relative, relativeErr := filepath.Rel(root, a.listed[pkg].Dir)
			if relativeErr == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
				continue
			}
			fileDigest := proof["fileDigest"].(string)
			packageDigest := proof["packageSourceDigest"].(string)
			tuple := map[string]any{"package": pkg, "packageSourceDigest": packageDigest, "path": path, "fileDigest": fileDigest}
			key := string(instantiationJSON(tuple))
			if seen[key] {
				continue
			}
			seen[key] = true
			omit := func(reason string) { tuple["reason"] = reason; omitted = append(omitted, tuple) }
			binding, ok := a.bindings[pkg]
			loaded := a.loaded[pkg]
			if !ok || binding.SourceDigest != packageDigest || loaded == nil || loaded.error != "" {
				omit("selected-named-callable-source-unavailable")
				continue
			}
			var data []byte
			for _, parsed := range loaded.callableTypes {
				if parsed.file == path && digest(parsed.body) == fileDigest {
					data = parsed.body
					break
				}
			}
			if data == nil {
				omit("typed-named-callable-source-unavailable")
				continue
			}
			if len(data) > maxFileBytes {
				omit("source-file-byte-bound")
				continue
			}
			if !written[fileDigest] {
				if total+len(data) > maxTotalBytes {
					omit("source-aggregate-byte-bound")
					continue
				}
				file, err := os.OpenFile(filepath.Join(directory, strings.TrimPrefix(fileDigest, "sha256:")+".go"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
				must(err)
				_, err = file.Write(data)
				closeErr := file.Close()
				must(err)
				must(closeErr)
				written[fileDigest] = true
				total += len(data)
			}
			tuple["bytes"] = len(data)
			files = append(files, tuple)
		}
	}
	sort.Slice(files, func(i, j int) bool { return string(instantiationJSON(files[i])) < string(instantiationJSON(files[j])) })
	sort.Slice(omitted, func(i, j int) bool {
		return string(instantiationJSON(omitted[i])) < string(instantiationJSON(omitted[j]))
	})
	body, err := json.Marshal(map[string]any{"kind": "GoCompilerSourceFiles", "version": 1, "files": files, "omitted": omitted})
	must(err)
	if len(body) > maxFileBytes {
		panic("native source index byte bound")
	}
	file, err := os.OpenFile(filepath.Join(filepath.Dir(output), "pw-go-compiler-source-files.json"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	must(err)
	_, writeErr := file.Write(body)
	closeErr := file.Close()
	must(writeErr)
	must(closeErr)
}

// Literal bodies retain their original AST and private substituted compiler Info.
// Their captured storage is an environment, never invented positional formals.
func (a *effectAnalyzer) nativeLiteralCollector(index *callInstantiationBuilder, parent *evaluationContext, declaration map[string]any, source []byte, originalInfo *types.Info, substitution *evaluationTypeSubstitution, declarations map[string]map[string]any, rows *[]any, omitted *[]string, depth int) func(*ast.FuncLit, map[string]any, map[types.Object]map[string]any) (string, error) {
	return func(literal *ast.FuncLit, inventory map[string]any, captures map[types.Object]map[string]any) (string, error) {
		if depth >= 8 || len(*rows) >= 64 {
			return "", fmt.Errorf("literal callable count or depth bound")
		}
		signature, ok := parent.info.TypeOf(literal).(*types.Signature)
		if !ok {
			return "", fmt.Errorf("literal signature unavailable")
		}
		signatureKey, err := parent.typeKey(signature)
		if err != nil {
			return "", err
		}
		parameters, results := []string{}, []string{}
		parameterTypes, resultTypes := []string{}, []string{}
		for i := 0; i < signature.Params().Len(); i++ {
			key, err := parent.typeKey(signature.Params().At(i).Type())
			if err != nil {
				return "", err
			}
			parameters = append(parameters, key)
			parameterTypes = append(parameterTypes, evaluationType(signature.Params().At(i).Type()))
		}
		for i := 0; i < signature.Results().Len(); i++ {
			key, err := parent.typeKey(signature.Results().At(i).Type())
			if err != nil {
				return "", err
			}
			results = append(results, key)
			resultTypes = append(resultTypes, evaluationType(signature.Results().At(i).Type()))
		}
		keys := map[string]any{"receiver": nil, "parameters": parameters, "results": results, "variadic": signature.Variadic()}
		span, bodySpan := parent.span(literal), parent.span(literal.Body)
		if span.StartOffset < 0 || span.EndOffset > len(source) || bodySpan.StartOffset < span.StartOffset || bodySpan.EndOffset > span.EndOffset {
			return "", fmt.Errorf("literal original source bounds")
		}
		// Clone before the creation node receives its literalId: no digest cycle.
		var captureInventory map[string]any
		must(json.Unmarshal(instantiationJSON(inventory), &captureInventory))
		record := map[string]any{"parentInstanceId": parent.instanceID, "package": declaration["package"], "packageSourceDigest": declaration["packageSourceDigest"], "path": parent.path, "fileDigest": parent.fileDigest, "literal": map[string]any{"startOffset": span.StartOffset, "endOffset": span.EndOffset, "digest": evaluationDigest(source[span.StartOffset:span.EndOffset])}, "body": map[string]any{"startOffset": bodySpan.StartOffset, "endOffset": bodySpan.EndOffset, "digest": evaluationDigest(source[bodySpan.StartOffset:bodySpan.EndOffset])}, "signatureTypeKey": signatureKey, "signatureTypeKeys": keys, "captureDigest": evaluationDigest(instantiationJSON(captureInventory))}
		literalID := evaluationDigest(instantiationJSON(record))
		record["literalId"] = literalID
		record["captures"] = captureInventory
		for _, existing := range *rows {
			if existing.(map[string]any)["literalId"] == literalID {
				return literalID, nil
			}
		}
		context := *parent
		context.body = literal.Body
		context.signature = signature
		context.literalID = literalID
		context.capturedObjects = captures
		context.prepared = false
		context.locals = nil
		context.formals = nil
		context.invalidFormals = nil
		context.controlFlow = nil
		context.storageAssignments = nil
		context.callableReturns = nil
		context.prepareUnknown = ""
		context.callInstances = map[*ast.CallExpr]string{}
		missing := map[string]bool{}
		ast.Inspect(literal.Body, func(node ast.Node) bool {
			if _, nested := node.(*ast.FuncLit); nested {
				return false
			}
			call, ok := node.(*ast.CallExpr)
			if !ok {
				return true
			}
			target, ok := effectObject(call.Fun, parent.info).(*types.Func)
			if !ok {
				return true
			}
			origin := target.Origin()
			effective, ok := parent.info.TypeOf(call.Fun).(*types.Signature)
			if !ok {
				missing["literal-callee-signature-unavailable"] = true
				return true
			}
			arguments := []types.Type{}
			identifier := callDesignatorIdentifier(call.Fun)
			if generic, found := originalInfo.Instances[identifier]; found {
				originalTarget, ok := effectObject(call.Fun, originalInfo).(*types.Func)
				if !ok {
					missing["literal-callee-origin-unavailable"] = true
					return true
				}
				origin = originalTarget.Origin()
				for i := 0; i < generic.TypeArgs.Len(); i++ {
					arg, err := substitution.apply(generic.TypeArgs.At(i), 0)
					if err != nil {
						missing["literal-callee-type-unavailable"] = true
						return true
					}
					arguments = append(arguments, arg)
				}
				instantiated, err := types.Instantiate(types.NewContext(), origin.Type(), arguments, true)
				if err != nil || !types.Identical(instantiated, effective) {
					missing["literal-callee-instantiation-mismatch"] = true
					return true
				}
			}
			if selected, ok := call.Fun.(*ast.SelectorExpr); ok {
				if selection := evaluationSelection(parent.info, selected); selection != nil && selection.Kind() != types.FieldVal {
					effective = target.Type().(*types.Signature)
					if _, dynamic := types.Unalias(selection.Recv()).Underlying().(*types.Interface); dynamic {
						missing["literal-dynamic-callee-unresolved"] = true
						return true
					}
				}
			}
			instance, err := nativeBodyInstance(index, a.fset, origin, effective, arguments, true)
			if err != nil {
				missing["literal-callee-instantiation-unavailable"] = true
				return true
			}
			called := effectFunctionID(origin)
			if a.instanceRequired != nil {
				a.instanceRequired[called] = true
			}
			if declarations[called] == nil {
				missing["literal-callee-declaration-unavailable"] = true
				return true
			}
			if instance != "" {
				context.callInstances[call] = instance
			}
			return true
		})
		context.literalCallable = a.nativeLiteralCollector(index, &context, declaration, source, originalInfo, substitution, declarations, rows, omitted, depth+1)
		roots, nodes, coverage, unknowns := collectGoFunctionEvaluation(&context)
		for _, reason := range unknowns {
			missing[reason] = true
		}
		record["evaluation"] = map[string]any{"evaluationVersion": 5, "controlFlow": context.controlFlow, "storageAssignments": map[string]any{"version": 1, "writes": context.storageAssignments}, "callableReturns": map[string]any{"version": 1, "slots": context.callableReturns}, "sliceValues": context.sliceValues(), "parameterTypes": parameterTypes, "resultTypes": resultTypes, "signatureTypeKeys": keys, "roots": roots, "nodes": nodes, "syntaxCoverage": coverage, "unknowns": effectSorted(missing)}
		if len(*rows) >= 64 {
			*omitted = append(*omitted, literalID)
			return "", fmt.Errorf("literal callable count bound")
		}
		*rows = append(*rows, record)
		return literalID, nil
	}
}

func (a *effectAnalyzer) nativeNamedCallableProof(index *callInstantiationBuilder, c *evaluationContext) func(*types.Named) (map[string]any, error) {
	return func(named *types.Named) (map[string]any, error) {
		object := named.Obj()
		if object.Pkg() == nil || object.Parent() != object.Pkg().Scope() || named.TypeArgs().Len() != 0 || named.TypeParams().Len() != 0 {
			return nil, fmt.Errorf("named callable declaration unsupported")
		}
		pkg := object.Pkg().Path()
		loaded := a.load(pkg)
		binding, ok := a.bindings[pkg]
		if !ok || loaded == nil || loaded.error != "" {
			return nil, fmt.Errorf("named callable package unavailable")
		}
		key, err := c.typeKey(named)
		if err != nil {
			return nil, err
		}
		parsed, found := loaded.callableTypes[object.Name()]
		if found && nativeCallableTypeSyntax(parsed.spec.Type, loaded.info, pkg, 0) {
			typed := loaded.info.Defs[parsed.spec.Name]
			if typed != nil && types.Identical(typed.Type(), named) {
				path := parsed.file
				filename := filepath.Join(a.listed[pkg].Dir, parsed.file)
				root, err := filepath.Abs(os.Args[1])
				if err != nil {
					return nil, err
				}
				relative, err := filepath.Rel(root, filename)
				if err == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
					path = filepath.ToSlash(relative)
				}
				return map[string]any{"typeKey": key, "package": pkg, "packageSourceDigest": binding.SourceDigest, "path": path, "fileDigest": evaluationDigest(parsed.body), "source": c.span(parsed.spec)}, nil
			}
		}
		return nil, fmt.Errorf("named callable original TypeSpec unavailable")
	}
}

// This certificate has an independently checked source grammar. Unsupported
// alias/imported/anonymous/generic spellings remain absent transfer evidence.
func nativeCallableTypeSyntax(expression ast.Expr, info *types.Info, pkg string, depth int) bool {
	if depth > 16 {
		return false
	}
	switch x := expression.(type) {
	case *ast.Ident:
		name, ok := info.Uses[x].(*types.TypeName)
		if !ok {
			return false
		}
		if name.Pkg() == nil {
			_, ok := name.Type().Underlying().(*types.Basic)
			return ok
		}
		named, ok := types.Unalias(name.Type()).(*types.Named)
		return !name.IsAlias() && ok && name.Pkg().Path() == pkg && named.TypeArgs().Len() == 0 && named.TypeParams().Len() == 0
	case *ast.StarExpr:
		return nativeCallableTypeSyntax(x.X, info, pkg, depth+1)
	case *ast.ArrayType:
		if x.Len != nil {
			if _, ok := x.Len.(*ast.BasicLit); !ok {
				return false
			}
		}
		return nativeCallableTypeSyntax(x.Elt, info, pkg, depth+1)
	case *ast.MapType:
		return nativeCallableTypeSyntax(x.Key, info, pkg, depth+1) && nativeCallableTypeSyntax(x.Value, info, pkg, depth+1)
	case *ast.FuncType:
		if x.TypeParams != nil {
			return false
		}
		for _, list := range []*ast.FieldList{x.Params, x.Results} {
			if list == nil {
				continue
			}
			for _, field := range list.List {
				typ := field.Type
				if variadic, ok := typ.(*ast.Ellipsis); ok {
					typ = variadic.Elt
				}
				if !nativeCallableTypeSyntax(typ, info, pkg, depth+1) {
					return false
				}
			}
		}
		return true
	}
	return false
}
