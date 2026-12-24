// SARIF 2.1.0 for GitHub code scanning (and any SARIF viewer).
//
// Fails are kind "fail", level "error". Review items are kind "review", which
// the SARIF spec requires to carry level "none" (3.27.10): a person must judge.
// Locations are pages (relative to the scanned origin, under uriBaseId PAGES)
// with the element's role-path locator as a logical location; the wrkr
// fingerprint goes in partialFingerprints so alerts track across runs.
const BASELINE = { new: 'new', persisting: 'unchanged', regressed: 'new' };

export function toSarif(report) {
  const rules = [];
  const index = new Map();
  for (const f of report.findings) {
    if (index.has(f.rule)) continue;
    index.set(f.rule, rules.length);
    const x = f.explanation;
    const criteria = f.sc.map((c) => `WCAG ${c} ${report.wcag[c]?.handle ?? ''}`.trim());
    rules.push({
      id: f.rule,
      name: f.rule.replace(/[^a-z0-9]+/gi, ' ').trim().replace(/ (\w)/g, (_, c) => c.toUpperCase()),
      shortDescription: { text: x.title },
      fullDescription: { text: x.why },
      help: { text: `${x.fix}\n\n${criteria.join('; ')}`, markdown: `**How to fix:** ${x.fix}\n\n${f.sc.map((c) => `[WCAG ${c} ${report.wcag[c]?.handle ?? ''}](${report.wcag[c]?.url ?? 'https://www.w3.org/TR/WCAG22/'})`).join(' · ')}` },
      helpUri: x.url ?? (f.sc[0] && report.wcag[f.sc[0]]?.url) ?? undefined,
      properties: { tags: ['accessibility', ...f.sc.map((c) => `wcag${c.replace(/\./g, '')}`)], wcag: f.sc, source: x.source },
    });
  }
  const origin = report.run.origin;
  const results = report.findings.map((f) => ({
    ruleId: f.rule,
    ruleIndex: index.get(f.rule),
    kind: f.kind === 'fail' ? 'fail' : 'review',
    level: f.kind === 'fail' ? 'error' : 'none',
    message: { text: `${f.explanation.title}: ${f.locator}${f.occurrences[0]?.details?.length ? ` (${f.occurrences[0].details.join('; ')})` : ''}` },
    locations: f.occurrences.map((o) => ({
      physicalLocation: { artifactLocation: { uri: o.page.replace(/^\//, '').replace(/ @.*$/, '') || 'index', uriBaseId: 'PAGES' } },
      logicalLocations: [{ fullyQualifiedName: f.locator, kind: 'element' }],
    })),
    partialFingerprints: { 'wrkr/v1': f.fingerprint },
    baselineState: BASELINE[f.delta],
    properties: { wcag: f.sc, level: f.level, component: f.group, componentInstances: f.groupSize, delta: f.delta, pages: f.occurrences.length },
  }));
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'the wrkr', informationUri: 'https://thewrkr.com', version: report.tool.version, semanticVersion: report.tool.version, rules } },
      originalUriBaseIds: { PAGES: { uri: `${origin}/` } },
      automationDetails: { id: `wrkr/${report.run.id}` },
      invocations: [{ executionSuccessful: report.pages.every((p) => p.status !== 'error'), startTimeUtc: report.run.date }],
      results,
    }],
  };
}
