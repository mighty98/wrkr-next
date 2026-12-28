import { heights, sum } from './days.js';

// The bars grow to their height, as chart libraries let them: from frame to frame, once the box has been measured.
const plot = document.getElementById('plot'), TIME = 1500;
let days = 3, width = 0, frame = 0;
function draw(t) {
  const l = heights(days), w = width / l.length;
  plot.innerHTML = `<svg>${l.map((h, i) => `<rect x="${i * w}" y="${120 - 120 * h * t}" width="${w - 2}" height="${120 * h * t}"/>`).join('')}</svg>`;
}
function grow() {
  cancelAnimationFrame(frame);
  let from = null;
  const next = (now) => { from ??= now; const t = Math.min(1, (now - from) / TIME); draw(t); if (t < 1) frame = requestAnimationFrame(next); };
  frame = requestAnimationFrame(next);
}
new ResizeObserver(([e]) => { width = Math.round(e.contentRect.width); grow(); }).observe(plot);

// The title comes in meanwhile, each time by a message the page sends itself, as React does its work: between two of them
// the browser may draw or not, so when the box is measured hangs on the machine. What was done is said for a while.
let shade = 0;
const { port1, port2 } = new MessageChannel();
port1.onmessage = () => { document.getElementById('title').style.opacity = shade += 0.02; if (shade < 1) requestAnimationFrame(come); };
function come() { port2.postMessage(null); }
come();
function tell(text) { const p = document.createElement('p'); p.textContent = text; document.body.append(p); setTimeout(() => p.remove(), 4000); }
function set(n) { days = Math.max(1, Math.min(7, n)); document.getElementById('sum').textContent = `${sum(days)} mm in ${days} days`; if (width) grow(); }
document.getElementById('more').onclick = () => { set(days + 1); tell('One day more'); };
document.getElementById('less').onclick = () => { set(days - 1); tell('One day less'); };
set(days);
