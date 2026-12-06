<script lang="ts">
  import { t, tn } from "#lib/i18n/index.ts";
  import type { ConflictChoice } from "#lib/library.ts";
  import {
    choiceFor,
    type ConflictLine,
    type TransferChoices,
  } from "#lib/transfer.ts";

  let {
    conflicts,
    total,
    choices,
    disabled,
    onChoose,
    onChooseAll,
  }: {
    /** The conflicts listed one by one (the first ones of the plan). */
    conflicts: ConflictLine[];
    /** How many images conflict in all (the others follow the choice for all). */
    total: number;
    choices: TransferChoices;
    /** A run is under way: the choices are final. */
    disabled: boolean;
    onChoose: (id: number, choice: ConflictChoice) => void;
    onChooseAll: (choice: ConflictChoice) => void;
  } = $props();

  const uid = $props.id();
  const titleId = `${uid}-title`;
  const introId = `${uid}-intro`;

  const allPressed = (choice: ConflictChoice) =>
    choices.all === choice && choices.overrides.size === 0;
</script>

<section class="conflicts" aria-labelledby={titleId} aria-describedby={introId}>
  <h3 id={titleId}>{t("transfer.conflicts.label")} ({total})</h3>
  <p id={introId} class="muted">{t("transfer.conflicts.intro")}</p>

  <div class="all" role="group" aria-label={t("transfer.conflicts.all")}>
    <button
      type="button"
      {disabled}
      aria-pressed={allPressed("skip")}
      onclick={() => onChooseAll("skip")}
    >
      {t("transfer.conflicts.skipAll")}
    </button>
    <button
      type="button"
      {disabled}
      aria-pressed={allPressed("keepBoth")}
      onclick={() => onChooseAll("keepBoth")}
    >
      {t("transfer.conflicts.keepBothAll")}
    </button>
  </div>

  <ul>
    {#each conflicts as line (line.id)}
      {@const chosen = choiceFor(choices, line.id)}
      <li>
        <fieldset {disabled}>
          <legend class="path">{line.target}</legend>
          <div class="choices">
            <label>
              <input
                type="radio"
                name="{uid}-{line.id}"
                value="skip"
                checked={chosen === "skip"}
                onchange={() => onChoose(line.id, "skip")}
              />
              {t("transfer.conflicts.skip")}
            </label>
            <label>
              <input
                type="radio"
                name="{uid}-{line.id}"
                value="keepBoth"
                checked={chosen === "keepBoth"}
                onchange={() => onChoose(line.id, "keepBoth")}
              />
              {t("transfer.conflicts.keepBoth")}
            </label>
          </div>
        </fieldset>
      </li>
    {/each}
  </ul>
  {#if total > conflicts.length}
    <p class="muted">
      {tn("transfer.conflicts.more", total - conflicts.length)}
    </p>
  {/if}
</section>

<style>
  .conflicts {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  h3 {
    margin: 0;
    font-size: 1rem;
  }

  p {
    margin: 0;
    font-size: 0.9rem;
  }

  .all {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .all button[aria-pressed="true"] {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
  }

  ul {
    margin: 0;
    padding: 0;
    list-style: none;
    max-height: 30vh;
    overflow-y: auto;
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }

  li + li {
    border-top: 1px solid var(--border);
  }

  fieldset {
    margin: 0;
    padding: 6px 10px;
    border: 0;
    min-inline-size: 0;
  }

  .choices {
    display: flex;
    flex-wrap: wrap;
    gap: 2px 16px;
  }

  .path {
    padding: 0;
    overflow-wrap: anywhere;
    font-size: 0.85rem;
  }

  label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
</style>
