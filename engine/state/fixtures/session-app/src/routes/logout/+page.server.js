import { redirect } from '@sveltejs/kit';
import { endSession } from '$lib/server/db.js';
export const actions = { default: ({ cookies }) => { endSession(cookies.get('session')); cookies.delete('session', { path: '/' }); redirect(303, '/'); } };
