// Would the project's own types let anybody call it so? A difference that only shows for an argument the types forbid
// (nothing where a text is asked for, an object without a field it must have) is one no caller of the project meets.
// Asked only of what already differs, so the types of a file are worked out when there is something to decide.
import { dirname, join } from 'node:path';

/** (entry, args) => false when the declared types of this TypeScript file forbid the call; true when they allow it or do not say. */
export function typedCalls(ts, root, file) {
  if (!/\.[cm]?tsx?$/.test(file)) return () => true;
  let checker = null, exported = null;
  try {
    const at = join(root, file), config = ts.findConfigFile(dirname(at), ts.sys.fileExists);
    const own = config ? ts.parseJsonConfigFileContent(ts.readConfigFile(config, ts.sys.readFile).config ?? {}, { ...ts.sys, readDirectory: () => [] }, dirname(config)).options : {};
    // (Strict about what can be missing, also where the project is not: a parameter that may be left out says so with ? or a default.)
    const program = ts.createProgram([at], { ...own, noEmit: true, strictNullChecks: true, skipLibCheck: true, allowJs: true, types: [] }), sf = program.getSourceFile(at);
    checker = program.getTypeChecker();
    exported = checker.getSymbolAtLocation(sf);
  } catch { /* no types to go by */ }
  if (!exported) return () => true;
  const typeOf = (symbol) => checker.getTypeOfSymbolAtLocation(symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol, exported.valueDeclaration);
  const { TypeFlags: F } = ts;

  const allows = (type, v, depth = 0) => {
    if (depth > 6 || type.flags & (F.Any | F.Unknown | F.Never)) return true;
    if (type.flags & F.TypeParameter) { const c = checker.getBaseConstraintOfType(type); return !c || allows(c, v, depth + 1); }
    if (type.isUnion()) return type.types.some((t) => allows(t, v, depth));
    if (type.isIntersection()) return type.types.every((t) => allows(t, v, depth));
    if (v === undefined) return !!(type.flags & (F.Undefined | F.Void));
    if (v === null) return !!(type.flags & F.Null);
    if (type.isLiteral()) return type.value === v;
    if (typeof v === 'string') return !!(type.flags & F.StringLike);
    if (typeof v === 'number') return !!(type.flags & F.NumberLike);
    if (typeof v === 'boolean') return !!(type.flags & F.BooleanLike) && (!type.intrinsicName || type.intrinsicName === 'boolean' || type.intrinsicName === String(v));
    if (typeof v !== 'object') return true;
    if (type.flags & F.NonPrimitive) return true;
    if (!(type.flags & F.Object)) return false;
    // what stands for a function, a promise or bytes is made to measure and not looked into
    if ('$f' in v) return checker.getSignaturesOfType(type, ts.SignatureKind.Call).length > 0;
    if ('$t' in v) return allows(type, v.$t, depth);
    if ('$o' in v) return '$is' in v || allows(type, v.$o, depth);
    if (Object.keys(v).some((k) => k.startsWith('$'))) return true;
    if (Array.isArray(v)) {
      if (checker.isTupleType(type)) { const parts = checker.getTypeArguments(type); return v.every((x, i) => !parts[i] || allows(parts[i], x, depth + 1)); }
      if (checker.isArrayType(type)) { const [of] = checker.getTypeArguments(type); return !of || v.every((x) => allows(of, x, depth + 1)); }
      return false;
    }
    if (checker.isArrayType(type) || checker.isTupleType(type)) return false;
    return checker.getPropertiesOfType(type).every((p) => (p.name in v ? allows(typeOf(p), v[p.name], depth + 1) || (v[p.name] === undefined && !!(p.flags & ts.SymbolFlags.Optional)) : !!(p.flags & ts.SymbolFlags.Optional) || allows(typeOf(p), undefined, depth + 1)));
  };
  const fits = (signature, args) => signature.getParameters().every((p, i) => {
    const d = p.valueDeclaration, type = typeOf(p), given = args[i];
    if (d?.dotDotDotToken) { const of = checker.getTypeArguments(type)[0]; return !of || args.slice(i).every((x) => allows(of, x)); }
    return (given === undefined && (!!d?.questionToken || !!d?.initializer)) || allows(type, given);
  });
  const some = (type, kind, args) => { const all = checker.getSignaturesOfType(type, kind); return !all.length || all.some((s) => fits(s, args)); };

  return (entry, args) => {
    try {
      let type = null;
      const [first, ...rest] = entry.path, symbol = checker.getExportsOfModule(exported).find((s) => s.name === first);
      if (!symbol) return true;
      type = typeOf(symbol);
      for (const k of rest) { const p = checker.getPropertyOfType(type, k); if (!p) return true; type = typeOf(p); }
      if (!entry.method) return some(type, ts.SignatureKind.Call, args);
      const made = checker.getSignaturesOfType(type, ts.SignatureKind.Construct)[0]?.getReturnType(), method = made && checker.getPropertyOfType(made, entry.method);
      return !method || (some(type, ts.SignatureKind.Construct, args.ctor ?? []) && some(typeOf(method), ts.SignatureKind.Call, args.args ?? []));
    } catch { return true; }
  };
}
