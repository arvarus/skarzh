<script lang="ts">
  import { t, tn } from "#lib/i18n/index.ts";
  import type { IdenticalState } from "#lib/identical-images.svelte.ts";
  import { MAX_IDENTICAL_IMAGES } from "#lib/library.ts";

  let {
    identical,
  }: {
    /** The copies of the selected image, see {@link IdenticalImages}. */
    identical: IdenticalState;
  } = $props();

  // Only a finished read that found something is shown: no copy, a read in progress and a failure
  // (the information is a bonus) leave the panel as it was.
  const images = $derived(identical.kind === "ready" ? identical.images : []);
  // The backend cuts the list at the maximum without saying so: a full list may be longer.
  const capped = $derived(images.length >= MAX_IDENTICAL_IMAGES);
</script>

{#if images.length > 0}
  <section class="identical" aria-label={t("identical.section")}>
    <p class="summary">
      {capped
        ? t("identical.summary.atLeast", { count: images.length })
        : tn("identical.summary", images.length)}
    </p>
    <p class="muted hint">{t("identical.hint")}</p>
    <ul>
      {#each images as image (image.id)}
        <li>{image.path}</li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  .identical {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-top: 10px;
    border-top: 1px solid var(--border);
  }

  p {
    margin: 0;
  }

  .summary {
    font-weight: 600;
  }

  .hint {
    font-size: 0.85rem;
  }

  ul {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding-left: 18px;
    font-size: 0.85rem;
  }

  li {
    overflow-wrap: anywhere;
  }
</style>
