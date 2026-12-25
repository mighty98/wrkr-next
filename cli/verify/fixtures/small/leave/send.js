/** outlives: it goes on when the page is left. */
export const send = (text, outlives = false) => fetch('/kept.json', { method: 'POST', body: JSON.stringify({ text }), keepalive: outlives });
