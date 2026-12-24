<script>
  import SignIn from '$lib/SignIn.svelte';
  let { data } = $props();
</script>
{#if data.profile}
  <h1>{data.profile.username}</h1>
  <p>{data.profile.bio || 'No bio yet.'}</p>
  <h2>My articles</h2>
  <p>No articles are here yet.</p>
{:else}
  <SignIn />
{/if}
