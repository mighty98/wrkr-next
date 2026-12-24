import { redirect } from '@sveltejs/kit';
export const load = ({ locals }) => {
  if (!locals.user) redirect(302, '/login');
  return { email: locals.user.email, bio: locals.user.bio ?? '' };
};
