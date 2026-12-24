/** Tells the shop's books what was paid. */
export const paid = (sum) => fetch('/api/paid', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sum }) });
