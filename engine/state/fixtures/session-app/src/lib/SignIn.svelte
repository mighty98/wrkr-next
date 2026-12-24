<script>
  let { form = null } = $props();
</script>
<h1>Sign in</h1>
<p><a href="/register">Need an account?</a></p>
{#if form?.error}<p role="alert">{form.error}</p>{/if}
<form method="POST" action="/login">
  <label>Email <input type="email" name="email" required autocomplete="username" /></label>
  <label>Password <input type="password" name="password" required autocomplete="current-password" /></label>
  <button type="submit">Sign in</button>
</form>
