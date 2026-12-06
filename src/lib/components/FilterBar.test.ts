// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionCount, ImageFilter } from "#lib/library.ts";
import { FilterForm } from "#lib/library-filter.svelte.ts";
import FilterBar from "./FilterBar.svelte";

afterEach(cleanup);

const EXTENSIONS: ExtensionCount[] = [
  { extension: "jpg", count: 1234 },
  { extension: "png", count: 5 },
];

function setup(
  props: Partial<{
    extensions: ExtensionCount[];
    extensionsFailed: boolean;
    criteria: number;
    canClear: boolean;
    expanded: boolean;
  }> = {},
) {
  const applied: ImageFilter[] = [];
  const form = new FilterForm({
    onApply: (filter) => applied.push(filter),
    debounceMs: 20,
  });
  const onClear = vi.fn(() => form.reset());
  render(FilterBar, {
    form,
    extensions: EXTENSIONS,
    criteria: 0,
    canClear: false,
    expanded: true,
    ...props,
    onClear,
  });
  return { form, applied, onClear };
}

const toggle = () => screen.getByRole("button", { name: /^Filters/ });
const clearButton = () => screen.getByRole("button", { name: "Clear filters" });
const nameField = () => screen.getByRole("textbox", { name: "File name" });
const minField = () => screen.getByRole("textbox", { name: "At least" });
const maxField = () => screen.getByRole("textbox", { name: "At most" });

describe("FilterBar: the bar and its toggle", () => {
  it("is a labelled region with a toggle that tells whether the fields are shown", async () => {
    setup({ expanded: false });
    expect(screen.getByRole("region", { name: "Filters" })).toBeInTheDocument();
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(toggle()).toHaveAttribute("aria-controls");
    // The fields are in the page but hidden, so a screen reader does not meet them.
    expect(screen.queryByRole("textbox", { name: "File name" })).toBeNull();

    await fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
    expect(nameField()).toBeVisible();
    const controlled = document.getElementById(
      toggle().getAttribute("aria-controls")!,
    );
    expect(controlled).toContainElement(nameField());

    await fireEvent.click(toggle());
    expect(screen.queryByRole("textbox", { name: "File name" })).toBeNull();
  });

  it("says how many criteria are in force", () => {
    setup({ criteria: 2 });
    expect(toggle()).toHaveTextContent("Filters (2 active)");
  });

  it("has a Clear filters button that waits until there is something to clear", async () => {
    const { onClear } = setup({ canClear: false });
    expect(clearButton()).toBeDisabled();
    cleanup();
    const second = setup({ canClear: true });
    await fireEvent.click(clearButton());
    expect(second.onClear).toHaveBeenCalledTimes(1);
    expect(onClear).not.toHaveBeenCalled();
  });

  it("keeps the keyboard in the bar after Clear filters (on the toggle, which stays)", async () => {
    setup({ canClear: true });
    clearButton().focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(toggle()).toHaveFocus());
  });
});

describe("FilterBar: the fields", () => {
  it("groups the criteria, every input with a label", () => {
    setup();
    const date = screen.getByRole("group", { name: "Date taken" });
    expect(
      within(date).getByRole("radio", { name: "All images" }),
    ).toBeChecked();
    expect(
      within(date).getByRole("radio", { name: "With a date" }),
    ).toBeInTheDocument();
    expect(
      within(date).getByRole("radio", { name: "Without a date" }),
    ).toBeInTheDocument();
    expect(within(date).getByLabelText("From")).toHaveAttribute("type", "date");
    expect(within(date).getByLabelText("To")).toHaveAttribute("type", "date");

    const size = screen.getByRole("group", { name: "File size" });
    expect(
      within(size).getByRole("textbox", { name: "At least" }),
    ).toBeInTheDocument();
    expect(
      within(size).getByRole("combobox", { name: "Unit of the minimum size" }),
    ).toHaveValue("MB");
    expect(
      within(size).getByRole("combobox", { name: "Unit of the maximum size" }),
    ).toHaveValue("MB");

    const extension = screen.getByRole("group", { name: "Extension" });
    expect(
      within(extension).getByRole("checkbox", { name: ".jpg (1,234)" }),
    ).not.toBeChecked();
    expect(
      within(extension).getByRole("checkbox", { name: ".png (5)" }),
    ).toBeInTheDocument();
  });

  it("explains the name pattern and the size unit, linked to their fields", () => {
    setup();
    expect(nameField()).toHaveAccessibleDescription(
      /Use \* for any characters and \? for one character, for example IMG\*WA\*jpg/,
    );
    expect(minField()).toHaveAccessibleDescription(/1 KB is 1,024 bytes/);
    expect(maxField()).toHaveAccessibleDescription(/1 KB is 1,024 bytes/);
    expect(screen.getByLabelText("From")).toHaveAccessibleDescription(
      /keeps only the images that have a date taken/,
    );
  });
});

describe("FilterBar: applying", () => {
  it("applies the date taken option and the range at once", async () => {
    const { applied } = setup();
    await fireEvent.click(screen.getByRole("radio", { name: "With a date" }));
    expect(applied.at(-1)).toEqual({ dateTaken: "present" });
    await fireEvent.input(screen.getByLabelText("From"), {
      target: { value: "2024-03-01" },
    });
    await fireEvent.input(screen.getByLabelText("To"), {
      target: { value: "2024-03-31" },
    });
    expect(applied.at(-1)).toEqual({
      dateTaken: "present",
      takenFrom: "2024-03-01",
      takenTo: "2024-03-31",
    });
  });

  it("ignores the range, and says so, while 'Without a date' is chosen", async () => {
    const { applied, form } = setup();
    await fireEvent.input(screen.getByLabelText("From"), {
      target: { value: "2024-03-01" },
    });
    await fireEvent.click(
      screen.getByRole("radio", { name: "Without a date" }),
    );
    expect(applied.at(-1)).toEqual({ dateTaken: "absent" });
    expect(screen.getByLabelText("From")).toBeDisabled();
    expect(screen.getByLabelText("To")).toBeDisabled();
    expect(
      screen.getByRole("radio", { name: "Without a date" }),
    ).toHaveAccessibleDescription(/ignored while “Without a date” is chosen/);
    // What was typed is kept.
    expect(form.takenFrom).toBe("2024-03-01");
    expect(screen.getByLabelText("From")).toHaveValue("2024-03-01");

    await fireEvent.click(screen.getByRole("radio", { name: "All images" }));
    expect(screen.getByLabelText("From")).toBeEnabled();
    expect(applied.at(-1)).toEqual({ takenFrom: "2024-03-01" });
  });

  it("applies the name once the typing pauses, and at once when the field is left", async () => {
    const { applied } = setup();
    await userEvent.type(nameField(), "IMG*WA*jpg");
    expect(applied).toEqual([]);
    await waitFor(() => expect(applied).toEqual([{ name: "IMG*WA*jpg" }]));

    await userEvent.type(nameField(), "x");
    await userEvent.tab();
    expect(applied.at(-1)).toEqual({ name: "IMG*WA*jpgx" });
  });

  it("applies the sizes in the unit of each field", async () => {
    const { applied } = setup();
    await userEvent.type(minField(), "500");
    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "Unit of the minimum size" }),
      "KB",
    );
    expect(applied.at(-1)).toEqual({ minSize: 512_000 });
    await userEvent.type(maxField(), "1,5");
    await userEvent.tab();
    expect(applied.at(-1)).toEqual({ minSize: 512_000, maxSize: 1_572_864 });
  });

  it("applies an extension tick at once", async () => {
    const { applied } = setup();
    await fireEvent.click(screen.getByRole("checkbox", { name: ".png (5)" }));
    expect(applied.at(-1)).toEqual({ extensions: ["png"] });
    await fireEvent.click(
      screen.getByRole("checkbox", { name: ".jpg (1,234)" }),
    );
    expect(applied.at(-1)).toEqual({ extensions: ["jpg", "png"] });
    await fireEvent.click(screen.getByRole("checkbox", { name: ".png (5)" }));
    expect(applied.at(-1)).toEqual({ extensions: ["jpg"] });
  });

  it("does not move the focus while typing", async () => {
    setup();
    await userEvent.type(nameField(), "abc");
    await waitFor(() => expect(nameField()).toHaveValue("abc"));
    expect(nameField()).toHaveFocus();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(nameField()).toHaveFocus();
  });
});

describe("FilterBar: invalid input", () => {
  it("flags a size that is not a number, links the message, and says nothing is applied", async () => {
    const { applied } = setup();
    await userEvent.type(nameField(), "a");
    await userEvent.type(minField(), "abc");
    await userEvent.tab();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Enter a number, for example 1.5.");
    expect(minField()).toHaveAttribute("aria-invalid", "true");
    expect(minField().getAttribute("aria-describedby")).toContain(alert.id);
    expect(minField()).toHaveAccessibleDescription(/Enter a number/);
    expect(
      screen.getByText(/The filters are not applied until they are corrected/),
    ).toBeInTheDocument();
    // Only what was valid before went out: the size never did.
    expect(applied.every((filter) => filter.minSize === undefined)).toBe(true);

    await userEvent.clear(minField());
    await userEvent.type(minField(), "2");
    await userEvent.tab();
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(minField()).not.toHaveAttribute("aria-invalid");
    expect(applied.at(-1)).toEqual({ name: "a", minSize: 2_097_152 });
  });

  it("flags a maximum under the minimum on the maximum", async () => {
    setup();
    await userEvent.type(minField(), "5");
    await userEvent.type(maxField(), "1");
    await userEvent.tab();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The maximum is smaller than the minimum.",
    );
    expect(maxField()).toHaveAttribute("aria-invalid", "true");
    expect(minField()).not.toHaveAttribute("aria-invalid");
  });

  it("flags an end date before the start", async () => {
    setup();
    await fireEvent.input(screen.getByLabelText("From"), {
      target: { value: "2024-03-10" },
    });
    await fireEvent.input(screen.getByLabelText("To"), {
      target: { value: "2024-03-01" },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The end date is before the start date.",
    );
    expect(screen.getByLabelText("To")).toHaveAttribute("aria-invalid", "true");
  });

  it("flags a date that is only partly filled", async () => {
    const { applied } = setup();
    const from = screen.getByLabelText("From");
    Object.defineProperty(from, "validity", { value: { badInput: true } });
    await fireEvent.input(from, { target: { value: "" } });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Finish the date (day, month and year).",
    );
    expect(applied).toEqual([]);
  });

  it("flags a pattern that is too long", async () => {
    setup();
    await fireEvent.input(nameField(), { target: { value: "a".repeat(256) } });
    await fireEvent.change(nameField());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The pattern is too long (255 characters at most).",
    );
    expect(nameField()).toHaveAttribute("aria-invalid", "true");
  });
});

describe("FilterBar: clearing and the extensions", () => {
  it("empties every field when the form is reset, a date typed in part included", async () => {
    const { form } = setup({ canClear: true });
    await fireEvent.click(screen.getByRole("radio", { name: "With a date" }));
    await fireEvent.input(screen.getByLabelText("From"), {
      target: { value: "2024-03-01" },
    });
    await userEvent.type(nameField(), "abc");
    await userEvent.type(minField(), "2");
    await fireEvent.click(screen.getByRole("checkbox", { name: ".png (5)" }));

    await fireEvent.click(clearButton());

    expect(screen.getByRole("radio", { name: "All images" })).toBeChecked();
    expect(screen.getByLabelText("From")).toHaveValue("");
    expect(nameField()).toHaveValue("");
    expect(minField()).toHaveValue("");
    expect(
      screen.getByRole("checkbox", { name: ".png (5)" }),
    ).not.toBeChecked();
    expect(form.dirty).toBe(false);
  });

  it("keeps a ticked extension the library no longer has, until it is unticked", async () => {
    const { form, applied } = setup({
      extensions: [{ extension: "jpg", count: 3 }],
    });
    form.setExtension("tif", true);
    const gone = await screen.findByRole("checkbox", {
      name: ".tif (no image left)",
    });
    expect(gone).toBeChecked();

    await fireEvent.click(gone);
    expect(applied.at(-1)).toEqual({});
    await waitFor(() =>
      expect(
        screen.queryByRole("checkbox", { name: ".tif (no image left)" }),
      ).toBeNull(),
    );
  });

  it("says so when there is no extension to choose from, or the list could not be read", () => {
    setup({ extensions: [] });
    expect(
      screen.getByText("No extension to choose from yet."),
    ).toBeInTheDocument();
    cleanup();
    setup({ extensions: [], extensionsFailed: true });
    expect(
      screen.getByText("The list of extensions could not be read."),
    ).toBeInTheDocument();
    expect(screen.queryByText("No extension to choose from yet.")).toBeNull();
  });
});
