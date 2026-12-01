<script lang="ts">
  import { tick } from "svelte";
  import { t, tn } from "#lib/i18n/index.ts";
  import { MAX_CLUSTER_IMAGES, MAX_CLUSTER_NAME_LENGTH } from "#lib/library.ts";
  import { clusterDisplayName } from "#lib/library-messages.ts";
  import type { AppError } from "#lib/session.ts";
  import ErrorAlert from "./ErrorAlert.svelte";

  let {
    cluster,
    count,
    showSelect,
    canCreate,
    tooLarge,
    busy,
    error,
    onCreate,
    onSelect,
    onRename,
    onDissolve,
    onFocusLost,
  }: {
    /** The cluster these actions are about; `null` when the selection is in none. */
    cluster: { id: number; name: string | null } | null;
    /** Number of images "Create a cluster" would group (the selection). */
    count: number;
    /** Offer "Select the cluster" (not when the selection already is the cluster). */
    showSelect: boolean;
    /** Offer "Create a cluster" (not when the selection already is exactly one cluster). */
    canCreate: boolean;
    /** The selection is more images than a cluster can hold: "Create" waits, and says why. */
    tooLarge: boolean;
    /** A cluster command is running: the buttons wait. */
    busy: boolean;
    /** The failure of the last cluster command, shown by its code. */
    error: AppError | null;
    /** Each resolves with `true` when the command was done. */
    onCreate: () => Promise<boolean>;
    onSelect: () => Promise<boolean>;
    /** Resolves with `true` when the name was saved (the form closes). */
    onRename: (name: string) => Promise<boolean>;
    onDissolve: () => Promise<boolean>;
    /** Gives the keyboard back to the grid when the panel has no heading to take it. */
    onFocusLost?: () => void;
  } = $props();

  const uid = $props.id();
  const inputId = `${uid}-name`;
  const nameHintId = `${uid}-name-hint`;
  const dissolveHintId = `${uid}-dissolve-hint`;
  const tooLargeId = `${uid}-too-large`;

  let section = $state<HTMLElement>();
  let renameButton = $state<HTMLButtonElement>();
  let input = $state<HTMLInputElement>();
  let editing = $state(false);
  let draft = $state("");
  /** What the live region says after a command that worked. */
  let announcement = $state("");

  const automaticName = $derived(
    cluster ? clusterDisplayName({ id: cluster.id, name: null }) : "",
  );

  /**
   * After a command made the button that was pressed go away: the heading of the panel (it takes
   * the focus for that), else the grid.
   */
  async function focusPanel(): Promise<void> {
    await tick();
    const heading = section
      ?.closest("[data-side-panel]")
      ?.querySelector<HTMLElement>("h2");
    if (heading) heading.focus();
    else onFocusLost?.();
  }

  async function create(): Promise<void> {
    announcement = "";
    if (await onCreate()) {
      announcement = tn("cluster.announce.created", count);
      await focusPanel();
    }
  }

  async function select(): Promise<void> {
    announcement = "";
    await onSelect();
  }

  async function dissolve(): Promise<void> {
    announcement = "";
    if (await onDissolve()) {
      announcement = t("cluster.announce.dissolved");
      await focusPanel();
    }
  }

  async function startRename(): Promise<void> {
    announcement = "";
    draft = cluster?.name ?? "";
    editing = true;
    // The field is there once the form is drawn.
    await tick();
    input?.focus();
    input?.select();
  }

  /** Closes the form; the keyboard goes back to the button that opened it. */
  async function stopRename(): Promise<void> {
    editing = false;
    await tick();
    renameButton?.focus();
  }

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (await onRename(draft)) {
      announcement = t("cluster.announce.renamed");
      await stopRename();
    }
  }

  function onfieldkeydown(event: KeyboardEvent): void {
    if (event.key !== "Escape") return;
    // Cancels the edit only: the panel stays open.
    event.preventDefault();
    void stopRename();
  }

  // Another cluster (the selection moved on): no edit in progress, nothing to announce.
  let editedId: number | null = null;
  $effect(() => {
    const id = cluster?.id ?? null;
    if (id !== editedId) {
      editedId = id;
      editing = false;
    }
  });
</script>

<section class="cluster" aria-label={t("cluster.section")} bind:this={section}>
  {#if cluster}
    <p class="name">{t("cluster.in", { name: clusterDisplayName(cluster) })}</p>
    <div class="actions">
      {#if showSelect}
        <button type="button" disabled={busy} onclick={select}>
          {t("cluster.select")}
        </button>
      {/if}
      <button
        type="button"
        bind:this={renameButton}
        disabled={busy}
        onclick={startRename}
      >
        {t("cluster.rename")}
      </button>
      <button
        type="button"
        disabled={busy}
        aria-describedby={dissolveHintId}
        onclick={dissolve}
      >
        {t("cluster.dissolve")}
      </button>
    </div>
    <span id={dissolveHintId} class="visually-hidden">
      {t("cluster.dissolve.hint")}
    </span>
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
          aria-describedby={nameHintId}
          onkeydown={onfieldkeydown}
        />
        <p id={nameHintId} class="muted hint">
          {t("cluster.name.hint", { name: automaticName })}
        </p>
        <div class="actions">
          <button type="submit" class="primary" disabled={busy}>
            {t("cluster.name.save")}
          </button>
          <button type="button" onclick={stopRename}>
            {t("cluster.name.cancel")}
          </button>
        </div>
      </form>
    {/if}
  {/if}
  {#if canCreate}
    <button
      type="button"
      disabled={busy || tooLarge}
      aria-describedby={tooLarge ? tooLargeId : undefined}
      onclick={create}
    >
      {tn("cluster.create", count)}
    </button>
    {#if tooLarge}
      <p id={tooLargeId} class="muted hint">
        {t("cluster.tooMany", { max: MAX_CLUSTER_IMAGES })}
      </p>
    {/if}
  {/if}
  <!-- Always in the page, so that what is put in it is announced. -->
  <div class="status muted hint" role="status" aria-live="polite">
    {busy ? t("cluster.busy") : announcement}
  </div>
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

  /* Empty, it takes no room but stays in the page: a live region must exist before its text. */
  .status:empty {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }

  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
