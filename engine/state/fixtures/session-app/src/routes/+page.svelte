<script>
  let { data } = $props();
  let tab = $state('global');
</script>
<h1>Conduit</h1>
<p>A place to share your knowledge.</p>
<div role="tablist">
  <button role="tab" aria-selected={tab === 'global'} onclick={() => (tab = 'global')}>Global feed</button>
  {#if data.user}<button role="tab" aria-selected={tab === 'mine'} onclick={() => (tab = 'mine')}>Your feed</button>{/if}
</div>
{#if data.articles.length}
  <ul>{#each data.articles as a}<li><h2>{a.title}</h2><p>{a.body}</p></li>{/each}</ul>
{:else}
  <p>No articles are here yet.</p>
{/if}
