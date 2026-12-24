import { parse } from '@babel/parser';

/** A simulated module edge must not erase unreviewed exports. Until the loader
 * can preserve mixed modules without initializing their external authority,
 * admit only complete named-import edges; namespace/dynamic edges are explicit gaps. */
export function assertControlledImportEdges(source, importerPath, bindings) {
  if (!bindings.length) return [];
  const ast = parse(source, { sourceType: 'unambiguous', createImportExpressions: true, plugins: ['typescript', 'decorators-legacy', ...(importerPath.endsWith('x') ? ['jsx'] : [])] });
  const groups = new Map();
  for (const binding of bindings) {
    const names = groups.get(binding.moduleSpecifier) ?? new Set();
    names.add(binding.exportName); groups.set(binding.moduleSpecifier, names);
  }
  const imported = new Map([...groups.keys()].map(specifier => [specifier, new Set()]));
  const edges = [];
  const unsupported = reason => { throw Object.assign(new Error(`Controlled import edge cannot preserve real exports: ${reason}`), { code: 'MIXED_BOUNDARY_IMPORT_UNSUPPORTED' }); };
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (value.type === 'ImportDeclaration' && value.importKind !== 'type' && groups.has(value.source.value)) {
      for (const specifier of value.specifiers) {
        if (specifier.importKind === 'type') continue;
        if (specifier.type === 'ImportNamespaceSpecifier') unsupported('namespace import');
        const name = specifier.type === 'ImportDefaultSpecifier' ? 'default' : specifier.imported.name ?? specifier.imported.value;
        imported.get(value.source.value).add(name);
        edges.push({moduleSpecifier:value.source.value,exportName:name,localName:specifier.local.name});
      }
      if (!value.specifiers.length) unsupported('side-effect import');
    }
    if (['ExportNamedDeclaration', 'ExportAllDeclaration'].includes(value.type) && value.exportKind !== 'type' && groups.has(value.source?.value)) unsupported('module re-export');
    const dynamic = value.type === 'ImportExpression' ? value.source
      : value.type === 'CallExpression' && (value.callee?.type === 'Import' || value.callee?.type === 'Identifier' && value.callee.name === 'require') ? value.arguments[0] : null;
    if (dynamic && (dynamic.type !== 'StringLiteral' || groups.has(dynamic.value))) unsupported('dynamic or CommonJS import');
    for (const item of Object.values(value)) if (Array.isArray(item)) item.forEach(visit); else if (item && typeof item === 'object') visit(item);
  }
  visit(ast.program);
  for (const [specifier, selected] of groups) {
    const actual = imported.get(specifier);
    if (actual.size !== selected.size || [...actual].some(name => !selected.has(name))) unsupported('unreviewed or missing named export');
  }
  return edges;
}
