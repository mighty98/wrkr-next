import { days, price } from './price.js';

const $ = (id) => document.getElementById(id);
const draw = () => {
  const gift = $('gift').checked, express = $('express').checked;
  $('price').textContent = `${price(gift, express)} euro`;
  $('days').textContent = `${days(gift, express)} days more`;
};
$('gift').onchange = draw;
$('express').onchange = draw;
draw();
