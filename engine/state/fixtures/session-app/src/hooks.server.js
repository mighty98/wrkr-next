import { userOf } from '$lib/server/db.js';
export async function handle({ event, resolve }) {
  event.locals.user = userOf(event.cookies.get('session'));
  return resolve(event);
}
