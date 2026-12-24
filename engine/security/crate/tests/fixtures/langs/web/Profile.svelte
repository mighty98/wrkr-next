<script>
  export let user;
</script>

<h2>{user.name}</h2>
<div class="bio">{@html user.bio}</div>
<p class="motto">{user.motto}</p>
