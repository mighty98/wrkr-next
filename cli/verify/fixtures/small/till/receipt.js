/** What stands above the receipt. */
export const heading = (order) => `Order ${order.number} is open`;
/** The dearest first. */
export const sorted = (lines) => [...lines].sort((a, b) => b.price - a.price);
/** How many things it has, in the title of the page. */
export const title = (n) => (n ? `Till (${n})` : 'Till');
