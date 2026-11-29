<script lang="ts">
  import "../app.css";
  import { getLocale } from "#lib/i18n/index.ts";

  let { children } = $props();

  // Keep the document language in step with the interface language.
  $effect(() => {
    document.documentElement.lang = getLocale();
  });
</script>

{@render children()}
