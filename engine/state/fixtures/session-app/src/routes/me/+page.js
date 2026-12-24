// A redirect decided in the browser from the layout's server data (as
// realworld.svelte.dev's /profile): no server load of its own, so a client
// navigation here fetches no __data.json. It reads the session's username.
import { redirect } from '@sveltejs/kit';
export async function load({ parent }) {
  const { user } = await parent();
  redirect(307, user ? `/u/${user.username}` : '/login');
}
