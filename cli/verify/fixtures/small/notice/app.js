import { tip } from './tip.js';

// Something that is drawn into a part of its own, as tools of a development server do: it lies on the whole page.
const CLOSES = true;
customElements.define('site-notice', class extends HTMLElement {
  connectedCallback() {
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = '<div style="position:fixed;inset:0;background:#fffc"><p>A newer version is there.</p></div>';
    addEventListener('keydown', (e) => { if (CLOSES && e.key === 'Escape') root.innerHTML = ''; });
  }
});

const $ = (id) => document.getElementById(id);
$('ten').addEventListener('click', () => { $('tip').textContent = tip(Number($('bill').value), 10); });
$('twenty').addEventListener('click', () => { $('tip').textContent = tip(Number($('bill').value), 20); });
