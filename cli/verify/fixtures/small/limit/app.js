import { rule } from '/rule.js';

// What is typed counts once one goes on to something else.
document.getElementById('most').addEventListener('blur', (e) => { document.getElementById('says').textContent = rule(parseFloat(e.target.value)); });
