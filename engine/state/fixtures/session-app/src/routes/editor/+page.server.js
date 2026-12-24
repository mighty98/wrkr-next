import { fail, redirect } from '@sveltejs/kit';
import { addArticle } from '$lib/server/db.js';
export const load = ({ locals }) => { if (!locals.user) redirect(302, '/login'); };
export const actions = {
  default: async ({ request, locals }) => {
    if (!locals.user) redirect(302, '/login');
    const d = Object.fromEntries(await request.formData());
    if (!d.title) return fail(422, { error: 'An article needs a title.' });
    addArticle({ title: d.title, body: d.body ?? '', author: locals.user.username });
    redirect(303, '/');
  },
};
