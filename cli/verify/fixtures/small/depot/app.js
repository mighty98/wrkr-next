import { booking, delivery, open, parcel, total } from './rules.js';

const $ = (id) => document.getElementById(id);
const say = (text) => { $('said').textContent = text; };
$('help').addEventListener('click', () => say('Ask at the desk.'));
$('news').addEventListener('click', () => say('A new van is here.'));
$('hours').addEventListener('click', () => say('From eight to six.'));

// delivery: both numbers make the price
const way = { weight: 0, distance: 0 };
const price = () => { $('price').textContent = delivery(way.weight, way.distance); };
$('weight').addEventListener('input', (e) => { way.weight = Number(e.target.value); price(); });
$('distance').addEventListener('input', (e) => { way.distance = Number(e.target.value); price(); });
price();

// locker: a number put together key by key
let code = '';
const press = (key) => { if (code.length < 4) code += key; $('typed').textContent = code; };
for (const key of '123456789') { const b = document.createElement('button'); b.textContent = key; b.addEventListener('click', () => press(key)); $('keys').append(b); }
$('unlock').addEventListener('click', () => { $('locker').textContent = open(code); code = ''; $('typed').textContent = ''; });

// parcels: what can be done with one depends on what it is
let parcels = [];
const draw = () => {
  $('parcels').replaceChildren(...parcels.map((p) => {
    const li = document.createElement('li'), check = document.createElement('button'), send = document.createElement('button');
    li.textContent = `${p.name}, ${p.pieces} pieces ${p.note ?? ''} `; check.textContent = 'Check'; send.textContent = 'Send';
    check.addEventListener('click', () => { p.checked = true; p.note = 'checked'; draw(); });
    send.addEventListener('click', () => { p.note = parcel(p); draw(); });
    li.append(check, send);
    return li;
  }));
};
$('new').addEventListener('submit', (e) => {
  e.preventDefault();
  parcels = [...parcels, { name: $('name').value, pieces: Number($('pieces').value), checked: false }];
  $('new').reset(); draw();
});

// booking: one thing opens the next
const trip = { agreed: false, by: null, days: 0 };
$('agree').addEventListener('change', (e) => { trip.agreed = e.target.checked; });
$('van').addEventListener('click', () => { if (trip.agreed) { trip.by = 'van'; say('By van.'); } });
$('bike').addEventListener('click', () => { trip.by = 'bike'; say('By bike.'); });
$('days').addEventListener('input', (e) => { trip.days = Number(e.target.value); });
$('book').addEventListener('click', () => { $('booked').textContent = booking(trip); });
document.title = `Depot ${total(3)}`;
