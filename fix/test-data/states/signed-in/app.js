// Signed in (a stored token) and the API says who: the account panel shows.
const token = localStorage.getItem('token');
if (token) {
  fetch('/api/me', { headers: { Authorization: `Bearer ${token}` } })
    .then((r) => (r.ok ? r.json() : null))
    .then((me) => {
      if (me?.plan !== 'team' || typeof me.name !== 'string') return;
      document.getElementById('who').textContent = `Signed in as ${me.name}`;
      document.getElementById('account').hidden = false;
      document.getElementById('signin').hidden = true;
    })
    .catch(() => {});
}
