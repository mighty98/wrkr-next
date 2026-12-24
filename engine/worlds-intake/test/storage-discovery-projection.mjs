/** The part of a storage discovery the golden vectors pin. */
export function projectStorageDiscovery({ candidates, gaps, facts }) {
  const at = anchor => ({ path: anchor.path, line: anchor.startLine });
  return {
    candidates: candidates.map(candidate => ({ engine: candidate.coordinate.engine, dsnEnv: candidate.coordinate.dsnEnv, anchors: candidate.anchors.map(at), completeness: candidate.completeness, findings: candidate.openFindings.map(finding => finding.code) }))
      .sort((left, right) => `${left.engine} ${left.dsnEnv}` < `${right.engine} ${right.dsnEnv}` ? -1 : 1),
    gaps: gaps.map(gap => ({ code: gap.code, anchor: gap.anchors[0] ? at(gap.anchors[0]) : null })).sort((left, right) => JSON.stringify(left) < JSON.stringify(right) ? -1 : 1),
    facts: Object.fromEntries(Object.entries(facts).sort(([left], [right]) => left < right ? -1 : 1).map(([key, fact]) => [key, {
      declared: fact.declared, roles: fact.roles, template: fact.template, hosts: fact.hosts, database: fact.database, preview: fact.preview,
      migrations: fact.migrations && { tool: fact.migrations.tool, applier: fact.migrations.applier, files: fact.migrations.files, command: fact.migrations.command ?? null },
    }])),
  };
}
