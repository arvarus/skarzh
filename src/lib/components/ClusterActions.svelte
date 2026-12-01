<script lang="ts">
  import { t, tn } from "#lib/i18n/index.ts";
  import { MAX_CLUSTER_NAME_LENGTH } from "#lib/library.ts";
  import { clusterDisplayName } from "#lib/library-messages.ts";
  import type { AppError } from "#lib/session.ts";
  import ErrorAlert from "./ErrorAlert.svelte";

  let {
    cluster,
    count,
    showSelect,
    canCreate,
    busy,
    error,
    onCreate,
    onSelect,
    onRename,
    onDissolve,
  }: {
    /** The cluster these actions are about; `null` when the selection is in none. */
    cluster: { id: number; name: string | null } | null;
    /** Number of images "Create a cluster" would group (the selection). */
    count: number;
    /** Offer "Select the cluster" (not when the selection already is the cluster). */
    showSelect: boolean;
    /** Offer "Create a cluster". */
    canCreate: boolean;
    /** A cluster command is running: the buttons wait. */
    busy: boolean;
    /** The failure of the last cluster command, shown by its code. */
    error: AppError | null;
    onCreate: () => void;
    onSelect: () => void;
    /** Resolves with `true` when the name was saved (the form closes). */
    onRename: (name: string) => Promise<boolean>;
    onDissolve: () => void;
  } = $props();

  const inputId = $props.id();

  let editing = $state(false);
  let draft = $state("");
  let input = $state<HTMLInputElement>();

  const automaticName = $derived(
    cluster ? clusterDisplayName({ id: cluster.id, name: null }) : "",
  );

  function startRename(): void {
    draft = cluster?.name ?? "";
    editing = true;
    // The field is there once the form is drawn.
    queueMicrotask(() => input?.select());
  }

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (await onRename(draft)) editing = false;
  }

  function onfieldkeydown(event: KeyboardEvent): void {
    if (event.key !== "Escape") return;
    // Cancels the edit only: the panel stays open.
    event.preventDefault();
    editing = false;
  }

  // Another cluster (the selection moved on): no edit in progress.
  let editedId: number | null = null;
  $effect(() => {
    const id = cluster?.id ?? null;
    if (id !== editedId) {
      editedId = id;
      editing = false;
    }
  });
</script>

<section class="cluster" aria-label={t("cluster.section")}>
  {#if cluster}
    <p class="name">{t("cluster.in", { name: clusterDisplayName(cluster) })}</p>
    <div class="actions">
      {#if showSelect}
        <button type="button" disabled={busy} onclick={onSelect}>
          {t("cluster.select")}
        </button>
      {/if}
      <button type="button" disabled={busy} onclick={startRename}>
        {t("cluster.rename")}
      </button>
      <button
        type="button"
        disabled={busy}
        title={t("cluster.dissolve.hint")}
        onclick={onDissolve}
      >
        {t("cluster.dissolve")}
      </button>
    </div>
    {#if editing}
      <form onsubmit={save}>
        <label for={inputId}>{t("cluster.name.label")}</label>
        <input
          id={inputId}
          type="text"
          bind:this={input}
          bind:value={draft}
          maxlength={MAX_CLUSTER_NAME_LENGTH}
          placeholder={automaticName}
          autocomplete="off"
          onkeydown={onfieldkeydown}
        />
        <p class="muted hint">
          {t("cluster.name.hint", { name: automaticName })}
        </p>
        <div class="actions">
          <button type="submit" class="primary" disabled={busy}>
            {t("cluster.name.save")}
          </button>
          <button type="button" onclick={() => (editing = false)}>
            {t("cluster.name.cancel")}
          </button>
        </div>
      </form>
    {/if}
  {/if}
  {#if canCreate}
    <button type="button" disabled={busy} onclick={onCreate}>
      {tn("cluster.create", count)}
    </button>
  {/if}
  {#if busy}
    <p class="muted hint" role="status">{t("cluster.busy")}</p>
  {/if}
  {#if error}
    <ErrorAlert {error} title={t("cluster.error.title")} />
  {/if}
</section>

<style>
  .cluster {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    padding-top: 10px;
    border-top: 1px solid var(--border);
  }

  .cluster > :global(.alert) {
    align-self: stretch;
  }

  p {
    margin: 0;
  }

  .name {
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  form {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 6px;
    align-self: stretch;
  }

  input {
    min-height: 32px;
    padding: 4px 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    font: inherit;
    color: inherit;
  }

  .hint {
    font-size: 0.85rem;
  }
</style>
