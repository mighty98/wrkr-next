<script>
  let { data } = $props();
</script>
<h1>Your settings</h1>
<form method="POST" action="/settings" onsubmit={(e) => e.preventDefault()}>
  <label>Email <input type="email" name="email" value={data.email} /></label>
  <label>Short bio about you <textarea name="bio">{data.bio}</textarea></label>
  <button type="submit">Update settings</button>
</form>
<form method="POST" action="/logout"><button type="submit">Or click here to logout.</button></form>
