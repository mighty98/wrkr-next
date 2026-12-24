// Users and sessions in memory. The owner account comes from seed.json.
import { randomBytes } from 'node:crypto';
import seed from '../../../seed.json' with { type: 'json' };

const users = new Map(seed.users.map((u) => [u.email, { ...u }]));
const sessions = new Map();
const articles = [];

export const findUser = (email, password) => { const u = users.get(email); return u && u.password === password ? u : null; };
export function addUser({ username, email, password }) {
  if (!username || !email || !password) return 'All fields are required.';
  if (users.has(email)) return 'That email is taken.';
  users.set(email, { username, email, password, bio: '' });
  return null;
}
export function startSession(user) { const id = randomBytes(16).toString('hex'); sessions.set(id, user.email); return id; }
export const userOf = (id) => (id && sessions.has(id) ? users.get(sessions.get(id)) : null);
export const endSession = (id) => sessions.delete(id);
export const addArticle = (a) => articles.unshift(a);
export const listArticles = () => articles;
