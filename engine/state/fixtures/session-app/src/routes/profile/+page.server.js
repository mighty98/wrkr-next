export const load = ({ locals }) => ({ profile: locals.user ? { username: locals.user.username, bio: locals.user.bio ?? '' } : null });
