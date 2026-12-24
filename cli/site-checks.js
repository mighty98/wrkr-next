// Criteria about a set of pages, not one: WCAG 3.2.3 Consistent Navigation, 3.2.4 Consistent
// Identification, 3.2.6 Consistent Help, 2.4.5 Multiple Ways. A page checker sees one page at a
// time and cannot test them; a scan that reaches the site's pages can. Each checked page leaves
// facts (siteFacts, in the page, after the checks: kind "fact" entries on the findings list,
// each on its element so the report can point at it); after the scan, crossPage compares them
// and returns findings for the pages where the site is inconsistent.
//
// What is compared (from the success criteria and their Understanding documents):
//   3.2.3  navigation repeated on several pages (a nav/header/footer block sharing most of its
//          links) keeps the same relative order of the links it shares. Links added or left
//          out are allowed; a reordering is a failure.
//   3.2.6  a help mechanism (contact details, a help or support page, a chat, FAQ) repeated on
//          several pages is in the same place relative to the rest of the page: the same
//          region (header, main, footer, ...) and the same order among the help links.
//   3.2.4  the same link target in repeated navigation with different names on different
//          pages: told for review (the same function, named consistently, is the rule).
//   2.4.5  more than one way to find a page: navigation, search, a site map, a table of
//          contents. Only navigation on every page: told for review (pages that are steps of a
//          process are exempt, which is a judgement).

// In the page: one fact per navigation block, per help mechanism, per page (ways, title).
export function siteFacts() {
  const facts = [];
  const norm = (s) => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const nameOf = (e) => norm(e.getAttribute('aria-label') || e.textContent || e.getAttribute('title') || e.querySelector('img[alt]')?.getAttribute('alt') || '');
  const target = (a) => { try { const u = new URL(a.href, location.href); return u.origin === location.origin ? u.pathname.replace(/\/$/, '') || '/' : u.origin + u.pathname; } catch { return null; } };
  const vis = (e) => e.checkVisibility?.({ visibilityProperty: true }) ?? true;
  const REGIONS = 'header, [role=banner], nav, [role=navigation], main, [role=main], aside, [role=complementary], footer, [role=contentinfo]';
  const regionOf = (e) => {
    const r = e.closest('header, [role=banner], main, [role=main], aside, [role=complementary], footer, [role=contentinfo]');
    if (!r) return 'body';
    const t = r.getAttribute('role') ?? r.tagName.toLowerCase();
    return { header: 'banner', footer: 'contentinfo', main: 'main', aside: 'complementary' }[t] ?? t;
  };
  // Navigation blocks: outermost nav landmarks, and header/footer when they hold links.
  const blocks = [...document.querySelectorAll(REGIONS)].filter((b) => !['main'].includes(b.getAttribute('role') ?? b.tagName.toLowerCase()) && b.getAttribute('role') !== 'main'
    && !b.parentElement?.closest('nav, [role=navigation]') && vis(b));
  for (const b of blocks) {
    const links = [...b.querySelectorAll('a[href]')].filter(vis).map((a) => ({ to: target(a), name: nameOf(a) })).filter((l) => l.to);
    if (links.length < 2) continue;
    const kind = b.getAttribute('role') ?? b.tagName.toLowerCase();
    facts.push({ el: b, fact: { type: 'nav', kind, label: norm(b.getAttribute('aria-label')), region: regionOf(b), links } });
  }
  // Help mechanisms.
  const HELP = /\b(help|support|contact|faq|frequently asked|customer service|chat with|live chat|get in touch|helpdesk)\b/i;
  const ctrls = [...document.querySelectorAll('a[href], button, [role=button], [role=link]')].filter(vis);
  const helps = ctrls.filter((c) => HELP.test(nameOf(c)) || /^(mailto|tel):/i.test(c.getAttribute('href') ?? '') || HELP.test(c.getAttribute('href') ?? ''));
  helps.forEach((c, i) => facts.push({ el: c, fact: { type: 'help', name: nameOf(c), to: c.href ? target(c) : null, region: regionOf(c), rank: i, of: helps.length } }));
  // Ways to find pages.
  const search = !!document.querySelector('[role=search], input[type=search], form[action*=search], input[name=q], input[name=s], input[name=query], input[name=search]');
  const anchors = [...document.querySelectorAll('a[href]')].filter(vis);
  const sitemap = anchors.some((a) => /site ?map|a-z index|all pages|site index/i.test(nameOf(a) + ' ' + a.getAttribute('href')));
  const toc = !!document.querySelector('[role=doc-toc], nav[aria-label*=content i], nav[aria-label*=page i], .toc, #toc');
  facts.push({ el: document.body, fact: { type: 'page', search, sitemap, toc, nav: blocks.length > 0, path: location.pathname } });
  const list = window.__wrkr?.findings;
  if (!list) return 0;
  for (const { el, fact } of facts) list.push({ rule: 'wrkr/site-fact', kind: 'fact', sc: [], el, detail: JSON.stringify(fact) });
  return facts.length;
}

// Shared links of two blocks, and whether the second keeps the first's relative order.
const keyOf = (l) => `${l.to}|${l.name}`;
function orderBroken(a, b) {
  const ka = a.links.map(keyOf), kb = b.links.map(keyOf);
  const shared = ka.filter((k, i) => kb.includes(k) && ka.indexOf(k) === i);
  if (shared.length < 2) return null;
  const inB = kb.filter((k, i) => shared.includes(k) && kb.indexOf(k) === i);
  // Longest common subsequence of the shared links in both orders: what is out of it moved.
  const n = shared.length, m = inB.length;
  const L = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = shared[i] === inB[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const moved = n - L[0][0];
  return { shared: n, moved, overlap: n / Math.min(new Set(ka).size, new Set(kb).size) };
}

// pages: [{ key, url, facts: [{ e, fact }] }] in scan order. Returns { [page key]: findings }
// as raw entries ({ rule, kind, sc, detail, e }) for that page's elements.
export function crossPage(pages) {
  const out = {};
  const add = (p, f) => (out[p.key] ??= []).push(f);
  const okPages = pages.filter((p) => p.facts.length);
  if (okPages.length < 2) return out;
  // 3.2.3: each block matched with the same block on an earlier page (same kind and label,
  // most links shared); the first page it appears on is the reference.
  const seenBlocks = [];
  for (const p of okPages) {
    for (const { e, fact } of p.facts.filter((x) => x.fact.type === 'nav')) {
      const ref = seenBlocks.find((r) => r.fact.kind === fact.kind && r.fact.label === fact.label && (orderBroken(r.fact, fact)?.overlap ?? 0) >= 0.5);
      if (!ref) { seenBlocks.push({ page: p, fact }); continue; }
      const o = orderBroken(ref.fact, fact);
      if (o?.moved) add(p, { rule: 'wrkr/navigation-order-inconsistent', kind: 'fail', sc: ['3.2.3'], e, detail: `${fact.kind} navigation repeated from ${ref.page.url}: ${o.moved} of the ${o.shared} links it shares are in a different order here` });
      // 3.2.4: the same target named differently in the same repeated navigation.
      const names = new Map(ref.fact.links.map((l) => [l.to, l.name]));
      const renamed = fact.links.filter((l) => names.has(l.to) && names.get(l.to) && l.name && names.get(l.to) !== l.name && !ref.fact.links.some((r) => r.to === l.to && r.name === l.name));
      if (renamed.length) add(p, { rule: 'wrkr/identification-inconsistent', kind: 'review', sc: ['3.2.4'], e, detail: `${fact.kind} navigation repeated from ${ref.page.url} names the same link differently: ${renamed.slice(0, 3).map((l) => `"${names.get(l.to)}" there, "${l.name}" here (${l.to})`).join('; ')}` });
    }
  }
  // 3.2.6: a help mechanism (same target or name) seen on an earlier page in another region,
  // or in another order among the help mechanisms.
  const seenHelp = [];
  for (const p of okPages) {
    const here = p.facts.filter((x) => x.fact.type === 'help');
    for (const { e, fact } of here) {
      const ref = seenHelp.find((r) => (fact.to && r.fact.to === fact.to) || r.fact.name === fact.name);
      if (!ref) { seenHelp.push({ page: p, fact }); continue; }
      if (ref.fact.region !== fact.region) add(p, { rule: 'wrkr/help-not-consistent', kind: 'fail', sc: ['3.2.6'], e, detail: `"${fact.name}" is in the ${fact.region} here and in the ${ref.fact.region} on ${ref.page.url}` });
      else if (ref.fact.of === fact.of && ref.fact.rank !== fact.rank) add(p, { rule: 'wrkr/help-not-consistent', kind: 'review', sc: ['3.2.6'], e, detail: `"${fact.name}" is help mechanism ${fact.rank + 1} of ${fact.of} here and ${ref.fact.rank + 1} of ${ref.fact.of} on ${ref.page.url}` });
    }
  }
  // 2.4.5: over the whole set, a way besides navigation.
  const pg = okPages.map((p) => ({ p, f: p.facts.find((x) => x.fact.type === 'page') })).filter((x) => x.f);
  if (pg.length >= 2 && !pg.some(({ f }) => f.fact.search || f.fact.sitemap || f.fact.toc)) {
    const first = pg[0];
    add(first.p, { rule: 'wrkr/single-way-to-pages', kind: 'review', sc: ['2.4.5'], e: first.f.e, detail: `on the ${pg.length} pages checked, navigation is the only way to find pages: no search, site map or table of contents (pages that are steps of a process are exempt)` });
  }
  return out;
}
