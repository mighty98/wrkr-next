// Webhooks from every git host: verify the delivery, then turn it into one event shape.
// Uses only WebCrypto, so the same file runs in Node 20+, Workers, Deno and Bun.
//
//   verifyWebhook(host, headers, rawBody, secret) -> Promise<boolean>
//   parseWebhook(host, headers, payload)          -> { host, kind, action, repo, number, headSha, baseSha, draft, url } | { kind: 'ping' } | { kind: 'ignored', reason }
//   webhookHost(headers)                          -> the host a delivery came from, from its headers
//
// action is one of: opened, updated (new commits), reopened, ready (draft -> ready), other.

const te = new TextEncoder();

function h(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === want) return Array.isArray(v) ? v[0] : v;
  return null;
}

async function hmacHex(secret, body) {
  const key = await crypto.subtle.importKey('raw', te.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, typeof body === 'string' ? te.encode(body) : body);
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Constant-time compare of two strings (length leak only).
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = te.encode(a), y = te.encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return d === 0;
}

export function webhookHost(headers) {
  if (h(headers, 'x-forgejo-event')) return 'forgejo';
  if (h(headers, 'x-gitea-event')) return 'gitea';
  if (h(headers, 'x-github-event')) return 'github';
  if (h(headers, 'x-gitlab-event')) return 'gitlab';
  const key = h(headers, 'x-event-key');
  if (key) return /^(pr|repo|diagnostics):/.test(key) ? 'bitbucket-server' : 'bitbucket';
  // Azure DevOps service hooks carry no host header; they are recognised by payload (see parse)
  return null;
}

export async function verifyWebhook(host, headers, rawBody, secret) {
  if (!secret) return false;
  switch (family(host)) {
    case 'github': {
      const sig = h(headers, 'x-hub-signature-256');
      return !!sig && safeEqual(sig, `sha256=${await hmacHex(secret, rawBody)}`);
    }
    case 'gitea': {
      const sig = h(headers, 'x-forgejo-signature') || h(headers, 'x-gitea-signature');
      return !!sig && safeEqual(sig.toLowerCase(), await hmacHex(secret, rawBody));
    }
    case 'gitlab': {
      // GitLab sends the secret token itself (X-Gitlab-Token); no body signature.
      return safeEqual(h(headers, 'x-gitlab-token') || '', secret);
    }
    case 'bitbucket': {
      // Cloud and Data Center both sign with the webhook secret: X-Hub-Signature: sha256=<hex>
      const sig = h(headers, 'x-hub-signature');
      return !!sig && safeEqual(sig, `sha256=${await hmacHex(secret, rawBody)}`);
    }
    case 'azure': {
      // Service hooks: basic authentication set on the subscription; the password is the secret.
      const a = h(headers, 'authorization') || '';
      const m = /^Basic\s+(.+)$/i.exec(a);
      if (!m) return false;
      let decoded = '';
      try { decoded = atob(m[1]); } catch { return false; }
      const i = decoded.indexOf(':');
      return i >= 0 && safeEqual(decoded.slice(i + 1), secret);
    }
    default: return false;
  }
}

export function family(host) {
  if (host === 'forgejo') return 'gitea';
  if (host === 'github-enterprise') return 'github';
  if (host === 'bitbucket-server' || host === 'bitbucket-datacenter') return 'bitbucket';
  if (host === 'azure-devops' || host === 'azure-devops-server') return 'azure';
  if (host === 'gitlab-self-managed') return 'gitlab';
  return host;
}

const ignored = (reason) => ({ kind: 'ignored', reason });

export function parseWebhook(host, headers, p) {
  if (!p || typeof p !== 'object') return ignored('empty payload');
  switch (host) {
    case 'github': case 'github-enterprise': {
      const ev = h(headers, 'x-github-event');
      if (ev === 'ping') return { kind: 'ping' };
      if (ev !== 'pull_request') return ignored(`event ${ev}`);
      const pr = p.pull_request || {};
      const action = { opened: 'opened', synchronize: 'updated', reopened: 'reopened', ready_for_review: 'ready' }[p.action] || 'other';
      return pullRequest(host, action, p.repository?.full_name, pr.number, pr.head?.sha, pr.base?.sha, pr.draft, pr.html_url);
    }
    case 'gitea': case 'forgejo': {
      const ev = h(headers, 'x-forgejo-event') || h(headers, 'x-gitea-event');
      if (ev !== 'pull_request') return ignored(`event ${ev}`);
      const pr = p.pull_request || {};
      const action = { opened: 'opened', synchronized: 'updated', reopened: 'reopened' }[p.action] || 'other';
      return pullRequest(host, action, p.repository?.full_name, pr.number, pr.head?.sha, pr.merge_base || pr.base?.sha, pr.draft, pr.html_url);
    }
    case 'gitlab': {
      if (p.object_kind !== 'merge_request') return ignored(`object_kind ${p.object_kind}`);
      const a = p.object_attributes || {};
      let action = { open: 'opened', reopen: 'reopened' }[a.action] || 'other';
      if (a.action === 'update') action = a.oldrev ? 'updated' : (p.changes?.draft && !a.draft ? 'ready' : 'other');
      return pullRequest(host, action, p.project?.path_with_namespace, a.iid, a.last_commit?.id, null, a.draft ?? a.work_in_progress, a.url, { projectId: p.project?.id });
    }
    case 'bitbucket': {
      const ev = h(headers, 'x-event-key');
      const action = { 'pullrequest:created': 'opened', 'pullrequest:updated': 'updated' }[ev];
      if (!action) return ignored(`event ${ev}`);
      const pr = p.pullrequest || {};
      return pullRequest(host, action, p.repository?.full_name, pr.id, pr.source?.commit?.hash, pr.destination?.commit?.hash, pr.draft, pr.links?.html?.href);
    }
    case 'bitbucket-server': {
      const ev = h(headers, 'x-event-key');
      if (ev === 'diagnostics:ping') return { kind: 'ping' };
      const action = { 'pr:opened': 'opened', 'pr:from_ref_updated': 'updated' }[ev];
      if (!action) return ignored(`event ${ev}`);
      const pr = p.pullRequest || {};
      const repo = pr.toRef?.repository;
      return pullRequest(host, action, repo ? `${repo.project?.key}/${repo.slug}` : null, pr.id, pr.fromRef?.latestCommit, pr.toRef?.latestCommit, pr.draft, pr.links?.self?.[0]?.href);
    }
    case 'azure-devops': {
      const action = { 'git.pullrequest.created': 'opened', 'git.pullrequest.updated': 'updated' }[p.eventType];
      if (!action) return ignored(`eventType ${p.eventType}`);
      const r = p.resource || {};
      // "updated" fires for many changes; only a source push brings new commits
      if (action === 'updated' && p.message?.text && !/updated the source branch|pushed/i.test(p.message.text)) return ignored('update without new commits');
      const repo = r.repository;
      return pullRequest(host, action, repo ? `${repo.project?.name}/${repo.name}` : null, r.pullRequestId, r.lastMergeSourceCommit?.commitId, r.lastMergeTargetCommit?.commitId, r.isDraft, r._links?.web?.href || r.url, { collection: p.resourceContainers?.collection?.baseUrl || p.resourceContainers?.account?.baseUrl });
    }
    default: return ignored(`unknown host ${host}`);
  }
}

function pullRequest(host, action, repo, number, headSha, baseSha, draft, url, extra = {}) {
  if (!repo || !number) return ignored('pull request without repository or number');
  return { kind: 'pull_request', host, action, repo, number: Number(number), headSha: headSha || null, baseSha: baseSha || null, draft: !!draft, url: url || null, ...extra };
}
