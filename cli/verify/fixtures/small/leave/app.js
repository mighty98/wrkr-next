import { send } from './send.js';

// The note is on the server before the page is left.
document.querySelector('#keep').onclick = async () => {
  await send('Milk, bread');
  location.href = '/done.html';
};
