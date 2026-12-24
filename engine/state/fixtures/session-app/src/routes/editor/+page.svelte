<script>
  let { form } = $props();
  let preview = $state(false);
</script>
<h1>New article</h1>
{#if form?.error}<p role="alert">{form.error}</p>{/if}
<form method="POST">
  <label>Title <input name="title" /></label>
  <label>What is this article about? <textarea name="body"></textarea></label>
  <button type="button" aria-pressed={preview} onclick={() => (preview = !preview)}>Preview</button>
  <button type="submit">Publish article</button>
</form>
