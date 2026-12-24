<script>
  let { form } = $props();
</script>
<h1>Sign up</h1>
<p><a href="/login">Have an account?</a></p>
{#if form?.error}<p role="alert">{form.error}</p>{/if}
<form method="POST">
  <label>Username <input name="username" required autocomplete="username" /></label>
  <label>Email <input type="email" name="email" required autocomplete="email" /></label>
  <label>Password <input type="password" name="password" required autocomplete="new-password" /></label>
  <button type="submit">Sign up</button>
</form>
