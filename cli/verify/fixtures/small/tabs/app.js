import { classes, style } from './view.js';

const tabs = ['Open', 'Done'], bar = document.getElementById('bar');
let at = 0;
document.head.append(Object.assign(document.createElement('style'), { textContent: style }));
const draw = () => { for (const [i, b] of [...bar.children].entries()) b.className = classes(i, at); };
bar.append(...tabs.map((name, i) => Object.assign(document.createElement('button'), { textContent: name, onclick: () => { at = i; draw(); } })));
draw();
