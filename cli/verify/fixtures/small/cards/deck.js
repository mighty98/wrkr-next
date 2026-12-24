const SUITS = ['♠', '♥', '♦', '♣'], RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

export function shuffled() {
  const cards = SUITS.flatMap((s) => RANKS.map((r) => r + s));
  for (let i = cards.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [cards[i], cards[j]] = [cards[j], cards[i]]; }
  return cards;
}

/** The last n of the cards on the pile, the ones to be seen. */
export function top(pile, n) {
  return pile.slice(Math.max(0, pile.length - n));
}
