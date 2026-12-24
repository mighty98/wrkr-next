import { listArticles } from '$lib/server/db.js';
export const load = () => ({ articles: listArticles() });
