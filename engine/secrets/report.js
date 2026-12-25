// The fields of what the wrkr itself builds: its reports (engine/config/schema/wrkr-report-v1.json and what each check adds
// under `details`) and the answers of `wrkr mcp`. A fact about our own formats. Whoever builds one calls vouch() on it:
// then the door (index.js) knows which values were written by us, and asks about every other.
import { all, fields, isOurs, nameFields, sealed } from './said.js';

const list = (s) => new Set(s.split(/\s+/).filter(Boolean));
/** Texts we choose out of a few, or make ourselves: ids, names of rules, times. */
const WROTE = list(`schema engine_schema output_schema check area id tool_id runId run fingerprint group rule rules category cwe kind status state severity level sc confidence result verdict grade delta
  created_at date at started ended generated fail_on paid_by source mode step says label shape`);
/** What is made of such fields again. */
const DOWN = list(`findings noted not_listed_here less hardening questions dismissed unchecked unreachable advice dropped target tool ai cost details summary stats tokens bySeverity byCriterion provenance fix walkthrough files assessment units
  blast_radius trace context pages crawl replays interactions site operability parts caps points next topFixes screens walks flows exercised runs started checks now counts found fixes steps proven unproven interactive ledger static handoff learning
  sides callers changed_symbols routes tests cochange_missing imports reading first_look occurrences explanation ai_failed report`);
/** The rest: fields with texts of the project, of its pages or of a model, which are looked at. */
const HOLDS = list(`headline title message why file line endLine end_line start_line column start end path repo base head pr url name version agent model usd total_usd calls description patch snippet excerpt note notes error text prompt
  instructions explanation change who when way reached also test untested proof scenario in_diff ref attack exploit reason walk stopped_by must holds gets do look_up method headers body before value package installed fixed advisory cve reach reachable reason
  key page locator html selector states score uncapped max earned finding diff applied command repro evidence expected got seconds screens_not_checked sides_not_compared others_not_checked merged_into dismissed_by learned blocking
  bySeverity critical high medium low info fail review components previousRuns new persisting regressed unverified labels effort risk risk_reason overview risks owner other run given written came_back security accessibility verify agent-readiness agent_readiness tier symbol caller in_pr second_hop affected_files untouched_callers route clean with via resolution count questions answers clear stay words guesses is n input output
  where branch remote sha merge_base base_url compared changed read_only not_compared first_seen also_at resume elapsed progress events done total unit phase scope ran skipped skip problems kept linters quick hint failed reportDir none dependencies_checked elapsed_ms files_scanned functions_analyzed`);
nameFields([...WROTE, ...DOWN, ...HOLDS]);
/** What such a field can only be. */
all({ severity: ['critical', 'high', 'medium', 'low', 'info'], check: ['review', 'security', 'accessibility', 'agent-readiness', 'agent_readiness', 'verify'], area: ['review', 'security', 'accessibility', 'agent-readiness', 'agent_readiness', 'verify'],
  result: ['pass', 'fail', 'neutral'], schema: 'wrkr.report/v1', state: ['open', 'dismissed', 'running', 'done', 'failed', 'stopped', 'interrupted'], confidence: ['verified', 'suspected'], how_checked: ['verified', 'suspected'], tier: 'deep', resolution: ['exact', 'checked', 'lexical'] });

export const vouch = (report) => fields(report, WROTE, DOWN);
/** A value made of the value of a field: ours when that was. @param from the object it comes from @param name its field there @param as the name it gets */
export const vouched = (from, name, value, as = name) => { if (isOurs(name, from?.[name])) fields({ [as]: value }, list(as), WROTE); return value; };
/** Why an engine stopped, as the report it could not give: who called it can tell our words from those of a program or a provider. */
export const failed = (check, error) => sealed(vouch({ schema: 'wrkr.report/v1', check, error: String(error?.message || error) }));
