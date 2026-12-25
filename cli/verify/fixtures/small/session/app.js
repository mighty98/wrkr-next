import { begin } from './session.js';

const $ = (id) => document.getElementById(id), show = (who) => { $('who').textContent = who; $('in').hidden = who === 'Signed in'; };
$('in').onclick = () => { begin(show); show('Signed in'); };
show('Nobody is signed in');
