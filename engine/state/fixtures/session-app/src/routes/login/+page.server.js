import { fail, redirect } from '@sveltejs/kit';
import { findUser, startSession } from '$lib/server/db.js';
export const load = ({ locals }) => { if (locals.user) redirect(303, '/'); };
export const actions = {
  default: async ({ request, cookies }) => {
    const d = await request.formData();
    const user = findUser(String(d.get('email')), String(d.get('password')));
    if (!user) return fail(401, { error: 'Email or password is invalid.' });
    cookies.set('session', startSession(user), { path: '/', httpOnly: true, sameSite: 'lax', secure: false });
    redirect(303, '/');
  },
};
