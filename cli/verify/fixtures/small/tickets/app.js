import { Desk, told } from './desk.js';

const desk = new Desk();
document.getElementById('take').onclick = () => { document.getElementById('told').textContent = told(desk); };
