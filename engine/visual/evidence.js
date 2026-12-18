// Evidence screenshots: the region of each finding with the measured structure drawn on top (the
// outlines and labels are ours, not the page's). Outlines are placed from the live elements at
// capture time (content around may have moved since the measurement, e.g. lazy images).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export async function capture(page, findings, dir, { max = Infinity } = {}) {
  mkdirSync(dir, { recursive: true });
  let k = 0;
  for (const f of findings) {
    if (k >= max) break;
    const marks = (f.marks ?? f.els.map((el) => ({ el, label: f.rule, color: '#e0007a' }))).slice(0, 60);
    // Scroll the first marked element into view, then draw the overlay from live boxes and shoot
    // the viewport (a full-page capture relays the page out and would move it under the overlay).
    const region = await page.evaluate(async (marks) => {
      document.getElementById('__vs_marks')?.remove();
      const els = marks.map((m) => window.__wrkrVisual?.[m.el]).filter((e) => e?.isConnected);
      if (!els.length) return null;
      // scrollIntoView also scrolls nested scroll containers (carousels, scrolling panes).
      const first = els.reduce((m, e) => (e.getBoundingClientRect().top < m.getBoundingClientRect().top ? e : m), els[0]);
      first.scrollIntoView({ block: 'start', inline: 'nearest' });
      window.scrollBy(0, -100);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const host = document.createElement('div');
      host.id = '__vs_marks';
      host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none';
      const boxes = [];
      for (const m of marks) {
        const el = window.__wrkrVisual?.[m.el];
        if (!el || !el.isConnected) continue;
        // Text: the tight box of its text; anything else: its border box.
        let r = el.getBoundingClientRect();
        if (el.textContent.trim() && !el.matches('img, svg, input, select, textarea')) {
          const rg = document.createRange();
          rg.selectNodeContents(el);
          const rs = [...rg.getClientRects()].filter((q) => q.width > 0 && q.height > 0);
          if (rs.length) r = { left: Math.min(...rs.map((q) => q.left)), top: Math.min(...rs.map((q) => q.top)), right: Math.max(...rs.map((q) => q.right)), bottom: Math.max(...rs.map((q) => q.bottom)) };
        }
        const b = { x: r.left, y: r.top, w: r.right - r.left, h: r.bottom - r.top };
        boxes.push(b);
        const d = document.createElement('div');
        d.style.cssText = `position:absolute;left:${b.x - 2}px;top:${b.y - 2}px;width:${b.w + 4}px;height:${b.h + 4}px;outline:2px dashed ${m.color};`;
        const l = document.createElement('span');
        l.textContent = m.label;
        l.style.cssText = `position:absolute;left:0;top:-15px;font:bold 11px/14px sans-serif;background:${m.color};color:#fff;padding:0 3px;white-space:nowrap`;
        d.appendChild(l);
        host.appendChild(d);
      }
      document.documentElement.appendChild(host);
      return { x0: Math.min(...boxes.map((b) => b.x)), y0: Math.min(...boxes.map((b) => b.y)), x1: Math.max(...boxes.map((b) => b.x + b.w)), y1: Math.max(...boxes.map((b) => b.y + b.h)), w: innerWidth, h: innerHeight };
    }, marks);
    if (!region) { f.evidenceError = 'elements gone'; continue; }
    // Context around the marked region: a fixed presentation margin (not used for detection).
    const pad = 80;
    const clip = { x: Math.max(0, region.x0 - pad), y: Math.max(0, region.y0 - pad) };
    clip.width = Math.min(region.w, region.x1 + pad) - clip.x;
    clip.height = Math.min(region.h, region.y1 + pad) - clip.y;
    const name = `${String(k).padStart(3, '0')}-${f.rule}.jpg`;
    if (clip.width >= 1 && clip.height >= 1) {
      try {
        writeFileSync(join(dir, name), await page.screenshot({ clip, type: 'jpeg', quality: 70, timeout: 10000 }));
        f.image = name;
        if (region.y1 > region.h || region.y0 < 0) f.imageCropped = true;
      } catch (e) {
        f.evidenceError = String(e.message ?? e).split(String.fromCharCode(10))[0];
      }
    } else {
      // Still outside the viewport (e.g. a page that scrolls inside a fixed container): a full-page
      // capture of the region; the outlines may be off if the capture relays the page out.
      const full = await page.evaluate(() => ({ w: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth), h: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight), sx: scrollX, sy: scrollY }));
      const c = { x: Math.max(0, region.x0 + full.sx - pad), y: Math.max(0, region.y0 + full.sy - pad) };
      c.width = Math.min(full.w, region.x1 + full.sx + pad) - c.x;
      c.height = Math.min(full.h, region.y1 + full.sy + pad, c.y + 3000) - c.y;
      if (c.width >= 1 && c.height >= 1) {
        try {
          writeFileSync(join(dir, name), await page.screenshot({ clip: c, fullPage: true, type: 'jpeg', quality: 70, timeout: 10000 }));
          f.image = name;
          f.imageFullPage = true;
        } catch (e) { f.evidenceError = String(e.message ?? e).split(String.fromCharCode(10))[0]; }
      } else if (f.evidence?.box?.w > 0 && f.evidence?.box?.h > 0) {
        // The live elements have no box any more (re-rendered or collapsed by the page's scripts
        // after the measurement): show the measured box, drawn at its measured page coordinates.
        const b = f.evidence.box;
        await page.evaluate((b) => {
          document.getElementById('__vs_marks')?.remove();
          const d = document.createElement('div');
          d.id = '__vs_marks';
          d.style.cssText = `position:absolute;left:${b.x - 2}px;top:${b.y - 2}px;width:${b.w + 4}px;height:${b.h + 4}px;outline:2px dashed #e0007a;z-index:2147483647;pointer-events:none`;
          document.documentElement.appendChild(d);
        }, b);
        const c2 = { x: Math.max(0, b.x - pad), y: Math.max(0, b.y - pad) };
        c2.width = Math.min(full.w, b.x + b.w + pad) - c2.x;
        c2.height = Math.min(full.h, b.y + b.h + pad, c2.y + 3000) - c2.y;
        try {
          writeFileSync(join(dir, name), await page.screenshot({ clip: c2, fullPage: true, type: 'jpeg', quality: 70, timeout: 10000 }));
          f.image = name;
          f.imageFromMeasuredBox = true;
        } catch (e) { f.evidenceError = String(e.message ?? e).split(String.fromCharCode(10))[0]; }
      } else f.evidenceError = 'region outside the page';
    }
    await page.evaluate(() => { document.getElementById('__vs_marks')?.remove(); window.scrollTo(0, 0); });
    k++;
  }
}
