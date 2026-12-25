// For tests: a model that is asked which texts may be shown (judge.js). It clears every one but those that `keeps` says yes to.
// (Words of comments it would have to guess: `guess` says them by their number and length, or none. `word`: what it says of a word in a sentence, "n" none, "u" cannot tell.)
import { QUESTION } from './judge.js';

const FIRST = QUESTION.split('\n')[0];
/** The answer as a text, or null when it is another question. @param body what was sent, as an object @param keeps (the line it stands on, with the numbers) => numbers that stay hidden */
export function texts(body, keeps = () => [], guess = () => '-', word = 'n') {
  const all = JSON.stringify(body);
  if (!all.includes(JSON.stringify(FIRST).slice(1, -1))) return null;
  const said = body.messages?.filter((m) => m.role === 'user').at(-1)?.content ?? body.input?.at(-1)?.content ?? body.params?.prompt?.[0]?.text ?? '';
  const text = typeof said === 'string' ? said : said.map((c) => c.text ?? '').join('');
  const numbers = [...text.slice(text.startsWith('## ') ? 0 : text.indexOf('\n## ') + 1).matchAll(/\[([?!]?)(\d+): (\d+)\]/g)].map((m) => [Number(m[2]), m[1], Number(m[3])]), stay = text.replace(/\[[?!]/g, '[').split('\n').flatMap(keeps);
  return JSON.stringify({ stay: stay.map((n) => ({ n, says: 'real', is: 'a password' })), clear: numbers.filter(([n, kind]) => !kind && !stay.includes(n)).map(([n]) => n).join(', '), words: numbers.filter(([n, kind]) => kind === '?' && !stay.includes(n)).map(([n]) => `${n}${word}`).join(' '), guesses: numbers.filter(([, kind]) => kind === '!').map(([n, , long]) => `${n}=${guess(n, long, text)}`).join('; ') });
}
