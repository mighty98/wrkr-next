import { fail, redirect } from '@sveltejs/kit';
import { addUser, findUser, startSession } from '$lib/server/db.js';
export const load = ({ locals }) => { if (locals.user) redirect(303, '/'); };
export const actions = {
  default: async ({ request, cookies }) => {
    const d = Object.fromEntries(await request.formData());
    const error = addUser(d);
    if (error) return fail(422, { error });
    cookies.set('session', startSession(findUser(d.email, d.password)), { path: '/', httpOnly: true, sameSite: 'lax', secure: false });
    redirect(303, '/');
  },
};
