import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parse } from '@babel/parser';
import { assertControlledImportEdges } from '@thewrkr/worlds-worker/core/controlled-imports';
import { assuranceDigest } from '@thewrkr/worlds-core/assurance/assurance-intent';

/** Rebind reviewed authority edges to a pinned repair candidate. The product
 * oracle, inputs and controls are unchanged; only matching source digests move. */
export function rebindCandidateModuleBoundaries({ baseRepository, baseRevision, candidateRepository, candidateRevision, boundaryBindings, controls } = {}) {
  if (![baseRepository, candidateRepository].every(value => typeof value === 'string' && value.length > 0) || ![baseRevision, candidateRevision].every(value => typeof value === 'string' && /^[a-f0-9]{40,64}$/.test(value)) || !Array.isArray(boundaryBindings) || boundaryBindings.length === 0 || boundaryBindings.length > 64 || !controls || !Array.isArray(controls.ports)) throw new Error('Candidate boundary rebinding requires immutable source identities and reviewed controls');
  const byPath = new Map();
  const portIds = new Set();
  for (const port of controls.ports) {
    if (!port || typeof port.id !== 'string' || portIds.has(port.id) || !port.operations || typeof port.operations !== 'object' || Array.isArray(port.operations)) throw new Error('Candidate boundary controls are invalid');
    portIds.add(port.id);
  }
  for (const binding of boundaryBindings) {
    if (!binding || Object.keys(binding).some(key => !['importerPath','moduleSpecifier','exportName','controlId','sourceDigest'].includes(key)) || typeof binding.importerPath !== 'string' || !/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]+$/.test(binding.importerPath) || typeof binding.sourceDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(binding.sourceDigest) || typeof binding.moduleSpecifier !== 'string' || !binding.moduleSpecifier || !/^(?:default|[A-Za-z_$][\w$]*)$/.test(binding.exportName ?? '') || !portIds.has(binding.controlId)) throw new Error('Candidate boundary binding is invalid');
    const group = byPath.get(binding.importerPath) ?? []; group.push(binding); byPath.set(binding.importerPath, group);
  }
  const rebound = [], importerDigests = [], reviewedEdges = [];
  for (const [importerPath, bindings] of byPath) {
    const base = readSource(baseRepository, baseRevision, importerPath);
    const candidate = readSource(candidateRepository, candidateRevision, importerPath);
    const baseDigest = sha(base), candidateDigest = sha(candidate);
    if (bindings.some(binding => binding.sourceDigest !== baseDigest)) throw new Error('Reviewed boundary digest does not match the original committed source');
    assertControlledImportEdges(base, importerPath, bindings);
    assertControlledImportEdges(candidate, importerPath, bindings);
    for (const binding of bindings) {
      const before = importedOperations(base, importerPath, binding), after = importedOperations(candidate, importerPath, binding);
      if (JSON.stringify(before) !== JSON.stringify(after)) throw Object.assign(new Error('Candidate changed a reviewed boundary operation shape'), { code: 'CANDIDATE_BOUNDARY_CHANGED' });
      const operations = Object.keys(controls.ports.find(port => port.id === binding.controlId).operations).sort();
      if (!operations.length || operations.some(operation => !before.includes(operation))) throw new Error('Reviewed control operations lack unchanged source evidence');
      rebound.push({ ...binding, sourceDigest: candidateDigest });
      reviewedEdges.push({ importerPath, moduleSpecifier: binding.moduleSpecifier, exportName: binding.exportName, controlId: binding.controlId, observedOperations: before, controlledOperations: operations });
    }
    importerDigests.push({ importerPath, baseDigest, candidateDigest });
  }
  const body = { kind: 'CandidateBoundaryRebindingEvidence', version: 1, baseRevision, candidateRevision, importerDigests, reviewedEdges, bindingDigest: assuranceDigest(rebound), controlsDigest: assuranceDigest(controls) };
  return { boundaryBindings: rebound, evidence: { ...body, digest: assuranceDigest(body) } };
}
function readSource(repository, revision, sourcePath) {
  return execFileSync('git', ['-C', repository, 'show', `${revision}:${sourcePath}`], { encoding: 'utf8', maxBuffer: 1024 * 1024, stdio: ['ignore','pipe','pipe'] });
}
function sha(value) { return 'sha256:' + createHash('sha256').update(value).digest('hex'); }
function importedOperations(source, importerPath, binding) {
  const ast = parse(source, { sourceType: 'unambiguous', plugins: ['typescript', ...(importerPath.endsWith('x') ? ['jsx'] : [])] });
  const locals = new Set();
  for (const node of ast.program.body) if (node.type === 'ImportDeclaration' && node.source.value === binding.moduleSpecifier && node.importKind !== 'type') {
    for (const item of node.specifiers) {
      if (item.importKind === 'type' || item.type === 'ImportNamespaceSpecifier') continue;
      const exported = item.type === 'ImportDefaultSpecifier' ? 'default' : item.imported.name ?? item.imported.value;
      if (exported === binding.exportName) locals.add(item.local.name);
    }
  }
  const operations = new Set();
  const declared = node => {
    if (!node || typeof node !== 'object') return false;
    if (node.type === 'Identifier') return locals.has(node.name);
    if (node.type === 'RestElement') return declared(node.argument);
    if (node.type === 'AssignmentPattern') return declared(node.left);
    if (node.type === 'ArrayPattern') return node.elements.some(declared);
    if (node.type === 'ObjectPattern') return node.properties.some(item => declared(item.type === 'RestElement' ? item.argument : item.value));
    return false;
  };
  const visit = node => {
    if (!node || typeof node !== 'object') return;
    if ((node.type === 'VariableDeclarator' && declared(node.id)) || (['FunctionDeclaration','FunctionExpression','ClassDeclaration','ClassExpression'].includes(node.type) && declared(node.id)) || (Array.isArray(node.params) && node.params.some(declared))) throw new Error('Shadowed boundary import cannot be rebound without lexical identity evidence');
    if (['CallExpression','OptionalCallExpression','NewExpression'].includes(node.type)) {
      let callee = node.callee; const parts = [];
      while (callee && ['MemberExpression','OptionalMemberExpression'].includes(callee.type) && callee.computed === false && callee.property.type === 'Identifier') { parts.unshift(callee.property.name); callee = callee.object; }
      if (callee?.type === 'Identifier' && locals.has(callee.name)) operations.add(node.type === 'NewExpression' ? [...parts,'$new'].join('.') : parts.join('.') || '$call');
    }
    for (const value of Object.values(node)) if (Array.isArray(value)) value.forEach(visit); else if (value && typeof value === 'object') visit(value);
  };
  visit(ast.program);
  return [...operations].sort();
}
