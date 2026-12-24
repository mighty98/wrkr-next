<script>
  let { data, children } = $props();
</script>
<header>
  <nav aria-label="Main">
    <a href="/">Conduit</a>
    {#if data.user}
      <a href="/editor">New article</a>
      <a href="/settings">Settings</a>
      <a href="/profile">{data.user.username}</a>
    {:else}
      <a href="/login">Sign in</a>
      <a href="/register">Sign up</a>
    {/if}
  </nav>
</header>
<main>{@render children()}</main>
