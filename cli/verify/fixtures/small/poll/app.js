import { bar, standing } from './count.js';

// A component with a tree of its own (shadow DOM), another one in it, a drawing, and a slot for what the page puts there.
class DishRow extends HTMLElement {
  connectedCallback() {
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = '<button></button>';
    root.querySelector('button').textContent = this.getAttribute('dish');
    root.querySelector('button').onclick = () => this.dispatchEvent(new CustomEvent('vote', { bubbles: true, composed: true, detail: this.getAttribute('dish') }));
  }
}
class PollCard extends HTMLElement {
  votes = new Map([['Soup', 2], ['Pizza', 1]]);
  connectedCallback() {
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>:host { display: block }</style><dish-row dish="Soup"></dish-row> <dish-row dish="Pizza"></dish-row><p id="says"></p><canvas width="200" height="50" aria-label="Votes"></canvas><slot></slot>';
    root.addEventListener('vote', (e) => { this.votes.set(e.detail, this.votes.get(e.detail) + 1); this.draw(); });
    this.addEventListener('click', (e) => { if (e.target.id === 'clear') { for (const k of this.votes.keys()) this.votes.set(k, 0); this.draw(); } });
    this.draw();
  }
  draw() {
    this.shadowRoot.getElementById('says').textContent = standing(this.votes);
    const c = this.shadowRoot.querySelector('canvas').getContext('2d');
    c.clearRect(0, 0, 200, 50);
    for (const [i, n] of [...this.votes.values()].entries()) c.fillRect(0, i * 25, bar(n), 20);
  }
}
// One that keeps its tree to itself: nobody but it can look into it.
class SealedNote extends HTMLElement {
  connectedCallback() { this.attachShadow({ mode: 'closed' }).innerHTML = '<p>Kitchen closes at nine.</p>'; }
}
customElements.define('dish-row', DishRow);
customElements.define('poll-card', PollCard);
customElements.define('sealed-note', SealedNote);
