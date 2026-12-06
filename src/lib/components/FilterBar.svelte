<script lang="ts">
  import { tick } from "svelte";
  import { t, tn } from "#lib/i18n/index.ts";
  import type { ExtensionCount } from "#lib/library.ts";
  import {
    DATE_TAKEN_OPTIONS,
    SIZE_UNITS,
    type FilterErrorCode,
    type FilterField,
    type FilterForm,
    type SizeUnit,
  } from "#lib/library-filter.svelte.ts";
  import { FILTER_ERROR_KEYS } from "#lib/library-messages.ts";

  let {
    form,
    extensions,
    extensionsFailed = false,
    criteria,
    canClear,
    expanded = $bindable(false),
    onClear,
  }: {
    /** What the user types; the bar only reads it and tells it what changed. */
    form: FilterForm;
    /** The extensions of the library with their number of images (the checkboxes). */
    extensions: readonly ExtensionCount[];
    /** The list of extensions could not be read (it may be empty or out of date). */
    extensionsFailed?: boolean;
    /** How many criteria the filter in force uses (shown on the toggle). */
    criteria: number;
    /** Whether there is anything to clear (a filter in force, or something typed). */
    canClear: boolean;
    /** Whether the fields are shown. */
    expanded?: boolean;
    onClear: () => void;
  } = $props();

  const uid = $props.id();
  const panelId = `${uid}-fields`;
  const dateName = `${uid}-date`;
  const pendingId = `${uid}-pending`;

  let toggle = $state<HTMLButtonElement>();

  /** Gives the keyboard to the toggle of the bar: the one control that is always there. */
  export function focus(): void {
    toggle?.focus();
  }

  async function clear(): Promise<void> {
    onClear();
    // The button that was pressed is disabled once everything is clear: the focus stays in the bar.
    await tick();
    focus();
  }

  const absent = $derived(form.dateTaken === "absent");

  const dateLabels = {
    any: "library.filter.date.any",
    present: "library.filter.date.present",
    absent: "library.filter.date.absent",
  } as const;

  /** The library's extensions, plus the ticked ones it no longer has (kept until unticked). */
  const options = $derived.by(() => {
    const known = new Map(extensions.map((one) => [one.extension, one.count]));
    const all: { extension: string; count: number | null }[] = extensions.map(
      (one) => ({ extension: one.extension, count: one.count }),
    );
    for (const extension of form.extensions) {
      if (!known.has(extension)) all.push({ extension, count: null });
    }
    return all.sort((a, b) =>
      a.extension < b.extension ? -1 : a.extension > b.extension ? 1 : 0,
    );
  });

  function errorOf(field: FilterField): FilterErrorCode | undefined {
    return form.errors[field];
  }

  function describedBy(field: FilterField, ...ids: string[]): string {
    return [...ids, errorOf(field) ? `${uid}-${field}-error` : ""]
      .filter(Boolean)
      .join(" ");
  }
</script>

{#snippet fieldError(field: FilterField)}
  {@const code = errorOf(field)}
  {#if code}
    <p class="error" id="{uid}-{field}-error" role="alert">
      {t(FILTER_ERROR_KEYS[code])}
    </p>
  {/if}
{/snippet}

{#snippet sizeField(
  field: "minSize" | "maxSize",
  label: "library.filter.size.min" | "library.filter.size.max",
  unitLabel: "library.filter.size.unit.min" | "library.filter.size.unit.max",
  value: string,
  unit: SizeUnit,
  onText: (text: string) => void,
  onUnit: (unit: SizeUnit) => void,
)}
  <div class="size">
    <label for="{uid}-{field}">{t(label)}</label>
    <input
      id="{uid}-{field}"
      type="text"
      inputmode="decimal"
      autocomplete="off"
      {value}
      aria-invalid={errorOf(field) ? "true" : undefined}
      aria-describedby={describedBy(field, `${uid}-size-hint`)}
      oninput={(event) => onText(event.currentTarget.value)}
      onchange={() => form.flush()}
    />
    <select
      aria-label={t(unitLabel)}
      value={unit}
      onchange={(event) => onUnit(event.currentTarget.value as SizeUnit)}
    >
      {#each SIZE_UNITS as one (one)}
        <option value={one}>{one}</option>
      {/each}
    </select>
  </div>
  {@render fieldError(field)}
{/snippet}

<section class="filter" aria-label={t("library.filter.region")} data-filter-bar>
  <div class="row">
    <button
      type="button"
      class="toggle"
      bind:this={toggle}
      aria-expanded={expanded}
      aria-controls={panelId}
      onclick={() => (expanded = !expanded)}
    >
      {criteria > 0
        ? tn("library.filter.toggle.active", criteria)
        : t("library.filter.toggle")}
    </button>
    <button type="button" disabled={!canClear} onclick={() => void clear()}>
      {t("library.filter.clear")}
    </button>
  </div>

  <div class="fields" id={panelId} hidden={!expanded}>
    {#if form.invalid}
      <p class="pending" id={pendingId}>{t("library.filter.pending")}</p>
    {/if}

    <div class="groups">
      <fieldset>
        <legend>{t("library.filter.date.legend")}</legend>
        <div class="options">
          {#each DATE_TAKEN_OPTIONS as mode (mode)}
            <label class="option">
              <input
                type="radio"
                name={dateName}
                value={mode}
                checked={form.dateTaken === mode}
                aria-describedby={mode === "absent" && absent
                  ? `${uid}-date-absent`
                  : undefined}
                onchange={() => form.setDateTaken(mode)}
              />
              {t(dateLabels[mode])}
            </label>
          {/each}
        </div>
        <!-- A new key empties the fields for good: a date typed in part is not in the state. -->
        {#key form.resets}
          <div class="range">
            <label class="date">
              {t("library.filter.date.from")}
              <input
                type="date"
                value={form.takenFrom}
                disabled={absent}
                aria-invalid={errorOf("takenFrom") ? "true" : undefined}
                aria-describedby={describedBy("takenFrom", `${uid}-date-hint`)}
                oninput={(event) =>
                  form.setTakenFrom(
                    event.currentTarget.value,
                    event.currentTarget.validity.badInput,
                  )}
              />
            </label>
            <label class="date">
              {t("library.filter.date.to")}
              <input
                type="date"
                value={form.takenTo}
                disabled={absent}
                aria-invalid={errorOf("takenTo") ? "true" : undefined}
                aria-describedby={describedBy("takenTo", `${uid}-date-hint`)}
                oninput={(event) =>
                  form.setTakenTo(
                    event.currentTarget.value,
                    event.currentTarget.validity.badInput,
                  )}
              />
            </label>
          </div>
        {/key}
        {@render fieldError("takenFrom")}
        {@render fieldError("takenTo")}
        <p class="hint muted" id="{uid}-date-hint">
          {t("library.filter.date.hint")}
        </p>
        {#if absent}
          <p class="hint muted" id="{uid}-date-absent">
            {t("library.filter.date.absentHint")}
          </p>
        {/if}
      </fieldset>

      <fieldset>
        <legend>{t("library.filter.size.legend")}</legend>
        {@render sizeField(
          "minSize",
          "library.filter.size.min",
          "library.filter.size.unit.min",
          form.minSize,
          form.minUnit,
          (text) => form.setMinSize(text),
          (unit) => form.setMinUnit(unit),
        )}
        {@render sizeField(
          "maxSize",
          "library.filter.size.max",
          "library.filter.size.unit.max",
          form.maxSize,
          form.maxUnit,
          (text) => form.setMaxSize(text),
          (unit) => form.setMaxUnit(unit),
        )}
        <p class="hint muted" id="{uid}-size-hint">
          {t("library.filter.size.hint")}
        </p>
      </fieldset>

      <div class="group">
        <label class="legend" for="{uid}-name">
          {t("library.filter.name.label")}
        </label>
        <input
          id="{uid}-name"
          class="name"
          type="text"
          autocomplete="off"
          spellcheck="false"
          value={form.name}
          aria-invalid={errorOf("name") ? "true" : undefined}
          aria-describedby={describedBy("name", `${uid}-name-hint`)}
          oninput={(event) => form.setName(event.currentTarget.value)}
          onchange={() => form.flush()}
        />
        {@render fieldError("name")}
        <p class="hint muted" id="{uid}-name-hint">
          {t("library.filter.name.hint")}
        </p>
      </div>

      <fieldset>
        <legend>{t("library.filter.extensions.legend")}</legend>
        {#if options.length > 0}
          <div class="options">
            {#each options as option (option.extension)}
              <label class="option">
                <input
                  type="checkbox"
                  checked={form.extensions.includes(option.extension)}
                  aria-describedby={errorOf("extensions")
                    ? `${uid}-extensions-error`
                    : undefined}
                  onchange={(event) =>
                    form.setExtension(
                      option.extension,
                      event.currentTarget.checked,
                    )}
                />
                {option.count === null
                  ? t("library.filter.extensions.gone", {
                      extension: option.extension,
                    })
                  : t("library.filter.extensions.option", {
                      extension: option.extension,
                      count: option.count,
                    })}
              </label>
            {/each}
          </div>
        {:else if !extensionsFailed}
          <p class="hint muted">{t("library.filter.extensions.none")}</p>
        {/if}
        {#if extensionsFailed}
          <p class="hint muted">{t("library.filter.extensions.error")}</p>
        {/if}
        {@render fieldError("extensions")}
      </fieldset>
    </div>
  </div>
</section>

<style>
  .filter {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .row button {
    min-height: 32px;
    padding: 4px 12px;
  }

  .toggle[aria-expanded="true"] {
    background: var(--surface-muted);
  }

  .fields {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .fields[hidden] {
    display: none;
  }

  .groups {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 8px 12px;
  }

  fieldset,
  .group {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
    margin: 0;
    padding: 8px 12px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }

  legend {
    padding: 0 4px;
    font-weight: 600;
  }

  .legend {
    font-weight: 600;
  }

  .options {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 12px;
  }

  .option {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }

  .range {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 12px;
  }

  .date {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .size {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .size label {
    min-width: 5.5em;
  }

  .size input[type="text"] {
    width: 7em;
    min-height: 32px;
  }

  input[type="date"],
  select {
    min-height: 32px;
    padding: 4px 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    font: inherit;
    color: inherit;
  }

  input[type="date"][aria-invalid="true"] {
    border-color: var(--danger);
  }

  input.name {
    width: 18em;
    max-width: 100%;
    min-height: 32px;
  }

  .hint {
    max-width: 38ch;
    font-size: 0.85rem;
  }

  .error {
    max-width: 38ch;
    color: var(--danger);
    font-size: 0.9rem;
  }

  .pending {
    font-size: 0.9rem;
    color: var(--danger);
  }
</style>
