// GitHub Action mode. Git native:
//   - findings land as one PR review with inline comments and ```suggestion blocks
//   - one summary comment (headline, blast radius, bloat, cost) that is updated, not duplicated
//   - a "wrkr review" check run with annotations; fails only when .wrkr.yml failOn says so
//   - on push, only lines changed since the last reviewed commit are reviewed again
//   - replies: "@wrkr explain" answers in-thread, "@wrkr fix" posts a committable suggestion,
//     "@wrkr dismiss <reason>" silences that finding on this PR, "@wrkr review" on the PR re-runs a full review,
//     "@wrkr describe" writes the PR title, description and labels, and any other "@wrkr <question>" is
//     answered with the review's context (in a finding's thread, about that finding)
import fs from 'node:fs';
import { loadConfig } from '../config/config.js';
import { explain } from '../core/agent.js';
import { ask } from '../core/ask.js';
import { hasAI } from '../model/llm.js';
import { reviewPullRequest, STATE_RE } from './pr.js';
import { githubHost } from '../githost/github.js';

export class GitHub {
  constructor({ token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY, api = process.env.GITHUB_API_URL || 'https://api.github.com' } = {}) {
    if (!token) throw new Error('GITHUB_TOKEN is not set');
    this.token = token; this.repo = repo; this.api = api;
  }
  async req(method, url, body) {
    const res = await fetch(url.startsWith('http') ? url : `${this.api}${url}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'wrkr-review' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (!res.ok) { const e = new Error(`GitHub ${method} ${url} -> ${res.status}: ${json?.message || text.slice(0, 200)}`); e.status = res.status; throw e; }
    return json;
  }
  async paginate(url) {
    const out = [];
    for (let page = 1; page < 20; page++) {
      const sep = url.includes('?') ? '&' : '?';
      const items = await this.req('GET', `${url}${sep}per_page=100&page=${page}`);
      out.push(...items);
      if (items.length < 100) break;
    }
    return out;
  }
}

export async function runGithub(args = {}) {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const name = process.env.GITHUB_EVENT_NAME;
  const gh = new GitHub();
  const root = args.repo || process.env.GITHUB_WORKSPACE || process.cwd();
  const cfg = loadConfig(root, args.config);

  if (name === 'pull_request_review_comment' || name === 'issue_comment') {
    const body = (event.comment?.body || '').trim();
    const m = /^[@/]wrkr\b[,:]?\s*(.*)$/is.exec(body);
    if (!m || !m[1].trim()) return 0;
    if (event.comment?.user?.type === 'Bot') return 0;
    const word = /^([a-z]+)\b\s*(.*)$/is.exec(m[1].trim());
    const named = word && ['explain', 'dismiss', 'review', 'fix', 'describe'].includes(word[1].toLowerCase()) && !word[2].startsWith('?');
    const cmd = named ? word[1].toLowerCase() : 'ask';
    const rest = named ? word[2].trim() : m[1].trim();
    const num = event.pull_request?.number || event.issue?.number;
    // Questions run on the repository's AI: only people who can push may ask.
    if (['ask', 'explain', 'fix', 'describe'].includes(cmd) && !['OWNER', 'MEMBER', 'COLLABORATOR'].includes(event.comment?.author_association)) return 0;
    if (cmd === 'review') return reviewPr(gh, root, cfg, num, { full: true, args });
    if (cmd === 'describe') return describePr(gh, root, num, rest, args);
    if (cmd === 'ask' || cmd === 'fix') return handleAsk(gh, root, event, cmd, rest, num, args);
    return handleReply(gh, root, event, cmd, rest, num);
  }
  if (name === 'pull_request' || name === 'pull_request_target' || args.pr) {
    const num = event.pull_request?.number || +args.pr;
    if (event.pull_request?.draft && !cfg.reviewDrafts) { console.log('draft PR, skipping'); return 0; }
    return reviewPr(gh, root, cfg, num, { full: false, args });
  }
  console.log(`wrkr-review: nothing to do for event ${name}`);
  return 0;
}

// The review itself is host-neutral (pr.js); GitHub keeps its event handling and @wrkr replies here.
function reviewPr(gh, root, cfg, num, { full, args }) {
  return reviewPullRequest(githubHost({ token: gh.token, repo: gh.repo, api: gh.api }), root, cfg, num, { full, args });
}

const DESCRIBE_RE = /<!-- wrkr:describe -->[\s\S]*?<!-- \/wrkr:describe -->/;

async function prRefs(gh, num) {
  const pull = await gh.req('GET', `/repos/${gh.repo}/pulls/${num}`);
  return { pull, base: pull.base.sha, head: pull.head.sha };
}

/** `@wrkr describe`: the PR's title, a description in a marked block (the author's text is kept) and labels. */
async function describePr(gh, root, num, rest, args) {
  const say = (body) => gh.req('POST', `/repos/${gh.repo}/issues/${num}/comments`, { body });
  if (!hasAI()) { await say('I can\'t write the description: no AI is set up for this repository (an agent, a key or the wrkr credits).'); return 0; }
  const { pull, base, head } = await prRefs(gh, num);
  const r = await ask({ ...args, repo: root, base, head, exactBase: true, request: { kind: 'describe', question: rest } });
  if (r.error) { await say(`I can't write the description right now: ${r.error}.`); return 0; }
  const block = `<!-- wrkr:describe -->\n${r.description}\n\n<sub>Written by the wrkr. Edit freely; \`@wrkr describe\` rewrites this part.</sub>\n<!-- /wrkr:describe -->`;
  const old = pull.body || '';
  const body = DESCRIBE_RE.test(old) ? old.replace(DESCRIBE_RE, () => block) : old.trim() ? `${old.trimEnd()}\n\n${block}` : block;
  await gh.req('PATCH', `/repos/${gh.repo}/pulls/${num}`, { title: r.title, body });
  const have = new Set((pull.labels || []).map((l) => l.name));
  const labels = (r.labels || []).filter((l) => !have.has(l));
  if (labels.length) await gh.req('POST', `/repos/${gh.repo}/issues/${num}/labels`, { labels }).catch(() => {});
  await say(`Wrote the title ("${r.title}") and the description${labels.length ? `, and added ${labels.map((l) => `\`${l}\``).join(' ')}` : ''}. Review effort ${r.effort}/5, risk ${r.risk}: ${r.risk_reason}`);
  return 0;
}

/** `@wrkr fix` in a finding's thread (a committable suggestion) and `@wrkr <question>` (about the finding, or the PR). */
async function handleAsk(gh, root, event, cmd, rest, num, args) {
  const comment = event.comment;
  const parentId = comment.in_reply_to_id;
  const parent = parentId ? await gh.req('GET', `/repos/${gh.repo}/pulls/comments/${parentId}`).catch(() => null) : null;
  const fp = parent && /wrkr:fp=([0-9a-f]+)/.exec(parent.body || '');
  const say = (body) => (parent && fp
    ? gh.req('POST', `/repos/${gh.repo}/pulls/${num}/comments/${parentId}/replies`, { body })
    : gh.req('POST', `/repos/${gh.repo}/issues/${num}/comments`, { body: `@${comment.user.login} ${body}` }));
  if (cmd === 'fix' && !fp) { await say('Reply `@wrkr fix` on the finding\'s own comment, so I know which finding you mean.'); return 0; }
  if (!hasAI()) { await say('I can\'t answer: no AI is set up for this repository (an agent, a key or the wrkr credits).'); return 0; }
  const title = fp ? (/\*\*([^*]+)\*\*\n\n/.exec(parent.body.split('\n').slice(2).join('\n')) || [])[1] || 'finding' : '';
  const finding = fp ? { file: parent.path, line: parent.line || parent.original_line, title, why: parent.body, fingerprint: fp[1] } : null;
  const { base, head } = await prRefs(gh, num);
  const r = await ask({ ...args, repo: root, base, head, exactBase: true, request: { kind: cmd, question: rest || undefined, finding } });
  if (r.error) { await say(`I can't answer right now: ${r.error}.`); return 0; }
  if (cmd === 'fix') {
    const f = r.fix;
    const block = f && f.start_line === f.end_line && f.end_line === finding.line
      ? `\`\`\`suggestion\n${f.replacement}\n\`\`\``
      : f ? `Replace lines ${f.start_line}-${f.end_line} of \`${f.file}\` with:\n\n\`\`\`\n${f.replacement}\n\`\`\`` : '';
    await say(`${r.answer || ''}${block ? `\n\n${block}` : '\n\nThis one needs a change in more than one place.'}`);
  } else await say(r.answer || 'I have no answer for that.');
  return 0;
}

async function handleReply(gh, root, event, cmd, rest, num) {
  const comment = event.comment;
  const parentId = comment.in_reply_to_id;
  if (!parentId) return 0;
  const parent = await gh.req('GET', `/repos/${gh.repo}/pulls/comments/${parentId}`);
  const fp = /wrkr:fp=([0-9a-f]+)/.exec(parent.body || '');
  if (!fp) return 0;
  const reply = (body) => gh.req('POST', `/repos/${gh.repo}/pulls/${num}/comments/${parentId}/replies`, { body });
  if (cmd === 'dismiss') {
    const comments = await gh.paginate(`/repos/${gh.repo}/issues/${num}/comments`);
    const summary = comments.find((c) => STATE_RE.test(c.body || ''));
    if (summary) {
      const state = JSON.parse(STATE_RE.exec(summary.body)[1]);
      state.dismissed = [...new Set([...(state.dismissed || []), fp[1]])];
      await gh.req('PATCH', `/repos/${gh.repo}/issues/comments/${summary.id}`, { body: summary.body.replace(STATE_RE, `<!-- wrkr-review:state ${JSON.stringify(state)} -->`) });
    }
    await reply(`Dismissed. wrkr will not raise this finding again on this PR.${rest ? ` Reason noted: ${rest}` : ''}`);
    return 0;
  }
  // explain: rebuild the finding from the comment and answer with code context
  const title = (/\*\*([^*]+)\*\*\n\n/.exec(parent.body.split('\n').slice(2).join('\n')) || [])[1] || 'finding';
  const finding = { id: fp[1], fingerprint: fp[1], file: parent.path, line: parent.line || parent.original_line, title, why: parent.body, scenario: '' };
  const res = await explain({ schema: 'wrkr-review/1', repo: root, findings: [finding] }, fp[1], rest || comment.body);
  await reply(res.text.slice(0, 60000));
  return 0;
}
