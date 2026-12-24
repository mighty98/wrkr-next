<template>
  <article class="comment">
    <h3>{{ comment.author }}</h3>
    <div class="body" v-html="comment.body"></div>
    <p class="plain">{{ comment.summary }}</p>
    <div id="preview"></div>
  </article>
</template>

<script setup>
import { onMounted } from 'vue'
const props = defineProps({ comment: Object })
onMounted(() => {
  const draft = decodeURIComponent(location.hash.slice(1))
  document.getElementById('preview').innerHTML = draft
})
</script>
