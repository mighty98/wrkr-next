// What this app's server makes itself: pictures, and a page with a picture and a word that are others each time.
const { readFileSync } = require('node:fs'), { join } = require('node:path'), { randomUUID } = require('node:crypto');
const colours = { sea: 'blue', hill: 'green', town: 'brown', full: 'red', empty: 'white', logo: 'black' };
const square = (colour) => ({ type: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="60" height="40"><rect width="60" height="40" fill="${colour}"/></svg>` });
const STARTED = randomUUID();   // one for as long as it runs, as many servers give their files
module.exports = ({ pathname }) => {
  const name = /^\/pictures\/(\w+)\.svg$/.exec(pathname)?.[1];
  if (name) return square(colours[name]);
  if (pathname.startsWith('/visitor/')) return square(`#${pathname.slice(9, 15)}`);
  if (pathname !== '/') return null;
  const id = randomUUID(), more = `<p><img src="/pictures/logo.svg?v=${id}" alt="Logo" width="60" height="40"> <img src="/visitor/${id}.svg" alt="You" width="60" height="40"> You are visitor ${id}</p>\n<p>Release ${STARTED} <a href="/news?v=${STARTED}">What is new</a></p>\n<p>${STARTED}</p>`;
  return { type: 'text/html', body: readFileSync(join(process.cwd(), 'index.html'), 'utf8').replace('</h1>', `</h1>\n${more}`) };
};
