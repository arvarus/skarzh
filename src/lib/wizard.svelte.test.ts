import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
const openMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openMock }));

import { backendError, routeInvoke, session } from "../test/backend";
import {
  DEFAULT_PATH_TEMPLATE,
  folderKey,
  TEMPLATE_DEBOUNCE_MS,
  WizardState,
} from "./wizard.svelte";

/** A template engine good enough for the tests: it knows two rules of the real one. */
function templateBackend(extra: Record<string, () => unknown> = {}) {
  const check = (template: string): void => {
    if (template === "") throw backendError("template_empty");
    if (!template.includes("{filename}")) {
      throw backendError("template_missing_filename");
    }
  };
  routeInvoke(invokeMock, {
    validate_path_template: (args) => {
      const template = String(args?.template);
      check(template);
      return template.replaceAll("\\", "/");
    },
    preview_path_template: (args) => {
      const template = String(args?.template);
      check(template);
      return template
        .replace("{year}", "2024")
        .replace("{filename}", "IMG_0042.jpg");
    },
    ...extra,
  });
}

/** Builds a wizard and waits for the validation of the default template. */
async function newWizard(): Promise<WizardState> {
  const wizard = new WizardState();
  await vi.advanceTimersByTimeAsync(0);
  return wizard;
}

async function fillValid(wizard: WizardState): Promise<void> {
  wizard.addInputs(["C:\\photos"]);
  wizard.setOutput("D:\\sorted");
  await vi.advanceTimersByTimeAsync(TEMPLATE_DEBOUNCE_MS);
}

beforeEach(() => {
  vi.useFakeTimers();
  openMock.mockReset();
  templateBackend();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("folderKey", () => {
  it("ignores case, separator style and trailing separators", () => {
    expect(folderKey("C:\\Photos\\")).toBe(folderKey("c:/photos"));
    expect(folderKey("C:\\")).toBe("c:");
  });
});

describe("initial state", () => {
  it("suggests the default template and validates it at once", async () => {
    const wizard = await newWizard();

    expect(wizard.pathTemplate).toBe("{year}/{month}/{filename}");
    expect(DEFAULT_PATH_TEMPLATE).toBe("{year}/{month}/{filename}");
    expect(wizard.templateCheck.status).toBe("valid");
    expect(wizard.missing).toEqual(["inputs", "output"]);
    expect(wizard.canSubmit).toBe(false);
  });
});

describe("input folders", () => {
  it("adds, removes and dedupes folders", async () => {
    const wizard = await newWizard();

    wizard.addInputs(["C:\\a", "D:\\b"]);
    wizard.addInputs(["c:/A/", "E:\\c", "E:\\c", "  "]);
    expect(wizard.inputFolders).toEqual(["C:\\a", "D:\\b", "E:\\c"]);

    wizard.removeInput("d:\\B");
    expect(wizard.inputFolders).toEqual(["C:\\a", "E:\\c"]);
  });

  it("adds the folders chosen in the picker, directory only and multiple", async () => {
    const wizard = await newWizard();
    openMock.mockResolvedValue(["C:\\a", "C:\\b"]);

    await wizard.pickInputs("Pick");

    expect(openMock).toHaveBeenCalledWith({
      directory: true,
      multiple: true,
      title: "Pick",
    });
    expect(wizard.inputFolders).toEqual(["C:\\a", "C:\\b"]);
  });

  it("changes nothing when the picker is cancelled", async () => {
    const wizard = await newWizard();
    openMock.mockResolvedValue(null);

    await wizard.pickInputs();

    expect(wizard.inputFolders).toEqual([]);
    expect(wizard.pickError).toBeNull();
  });

  it("reports a picker failure", async () => {
    const wizard = await newWizard();
    openMock.mockRejectedValue("denied");

    await wizard.pickInputs();

    expect(wizard.pickError?.message).toBe("denied");
    expect(wizard.inputFolders).toEqual([]);
  });
});

describe("output folder", () => {
  it("takes the single folder chosen in the picker", async () => {
    const wizard = await newWizard();
    openMock.mockResolvedValue("D:\\sorted");

    await wizard.pickOutput();

    expect(openMock).toHaveBeenCalledWith({
      directory: true,
      multiple: false,
      title: undefined,
    });
    expect(wizard.outputFolder).toBe("D:\\sorted");
  });

  it("keeps the previous choice when the picker is cancelled", async () => {
    const wizard = await newWizard();
    wizard.setOutput("D:\\sorted");
    openMock.mockResolvedValue(null);

    await wizard.pickOutput();

    expect(wizard.outputFolder).toBe("D:\\sorted");
  });
});

describe("template validation", () => {
  it("validates after a pause in the typing, once", async () => {
    const wizard = await newWizard();
    invokeMock.mockClear();

    wizard.setTemplate("{y");
    wizard.setTemplate("{year}/{filename}");
    expect(wizard.templateCheck).toEqual({ status: "checking" });
    expect(invokeMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(TEMPLATE_DEBOUNCE_MS);

    expect(invokeMock.mock.calls.map(([c]) => c).sort()).toEqual([
      "preview_path_template",
      "validate_path_template",
    ]);
    expect(wizard.templateCheck).toEqual({
      status: "valid",
      normalized: "{year}/{filename}",
      preview: "2024/IMG_0042.jpg",
    });
  });

  it("exposes the error code of an invalid template", async () => {
    const wizard = await newWizard();

    wizard.setTemplate("{year}");
    await vi.advanceTimersByTimeAsync(TEMPLATE_DEBOUNCE_MS);

    expect(wizard.templateCheck).toMatchObject({
      status: "invalid",
      error: { code: "template_missing_filename" },
    });
    expect(wizard.missing).toContain("template");

    wizard.setTemplate("");
    await vi.advanceTimersByTimeAsync(TEMPLATE_DEBOUNCE_MS);
    expect(wizard.templateCheck).toMatchObject({
      status: "invalid",
      error: { code: "template_empty" },
    });
  });

  it("ignores the answer for an older text", async () => {
    const resolvers: Record<string, (value: unknown) => void> = {};
    routeInvoke(invokeMock, {
      validate_path_template: (args) =>
        new Promise((resolve) => (resolvers[String(args?.template)] = resolve)),
      preview_path_template: () => "preview",
    });
    const wizard = new WizardState();
    await vi.advanceTimersByTimeAsync(0);

    wizard.setTemplate("{filename}");
    await vi.advanceTimersByTimeAsync(TEMPLATE_DEBOUNCE_MS);
    resolvers["{year}/{month}/{filename}"]("stale");
    await vi.advanceTimersByTimeAsync(0);
    expect(wizard.templateCheck).toEqual({ status: "checking" });

    resolvers["{filename}"]("{filename}");
    await vi.advanceTimersByTimeAsync(0);
    expect(wizard.templateCheck).toMatchObject({
      status: "valid",
      normalized: "{filename}",
    });
  });

  it("does not validate any more once disposed", async () => {
    const wizard = await newWizard();
    invokeMock.mockClear();

    wizard.setTemplate("{filename}");
    wizard.dispose();
    await vi.advanceTimersByTimeAsync(TEMPLATE_DEBOUNCE_MS);

    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("inserts a token at the caret and returns the new caret position", async () => {
    const wizard = await newWizard();
    wizard.setTemplate("a/b");

    expect(wizard.insertToken("year", 2, 2)).toBe(8);
    expect(wizard.pathTemplate).toBe("a/{year}b");

    wizard.insertToken("day", 0, 1);
    expect(wizard.pathTemplate).toBe("{day}/{year}b");

    const caret = wizard.insertToken("filename");
    expect(wizard.pathTemplate.endsWith("b{filename}")).toBe(true);
    expect(caret).toBe(wizard.pathTemplate.length);
  });
});

describe("submit", () => {
  it("is disabled while an input, the output or the template is missing", async () => {
    const wizard = await newWizard();
    expect(wizard.missing).toEqual(["inputs", "output"]);

    wizard.addInputs(["C:\\photos"]);
    expect(wizard.missing).toEqual(["output"]);

    wizard.setOutput("D:\\sorted");
    expect(wizard.missing).toEqual([]);
    expect(wizard.canSubmit).toBe(true);

    wizard.setTemplate("{year}");
    expect(wizard.canSubmit).toBe(false);
    await vi.advanceTimersByTimeAsync(TEMPLATE_DEBOUNCE_MS);
    expect(wizard.canSubmit).toBe(false);
    expect(await wizard.submit()).toBeNull();
    expect(invokeMock.mock.calls.map(([c]) => c)).not.toContain(
      "session_create",
    );
  });

  it("creates the session with the chosen setup", async () => {
    templateBackend({ session_create: () => session });
    const wizard = await newWizard();
    await fillValid(wizard);

    const created = await wizard.submit();

    expect(created).toEqual(session);
    expect(invokeMock).toHaveBeenCalledWith("session_create", {
      config: {
        inputFolders: ["C:\\photos"],
        outputFolder: "D:\\sorted",
        pathTemplate: "{year}/{month}/{filename}",
      },
    });
    expect(wizard.submitError).toBeNull();
    expect(wizard.submitting).toBe(false);
  });

  it("is disabled while the creation is pending and cannot run twice", async () => {
    let finish: (value: unknown) => void = () => {};
    templateBackend({
      session_create: () => new Promise((resolve) => (finish = resolve)),
    });
    const wizard = await newWizard();
    await fillValid(wizard);

    const first = wizard.submit();
    expect(wizard.submitting).toBe(true);
    expect(wizard.canSubmit).toBe(false);
    expect(await wizard.submit()).toBeNull();

    finish(session);
    expect(await first).toEqual(session);
    expect(
      invokeMock.mock.calls.filter(([c]) => c === "session_create"),
    ).toHaveLength(1);
  });

  it.each([
    ["input_not_found", "inputs"],
    ["nested_inputs", "inputs"],
    ["duplicate_input", "inputs"],
    ["output_inside_input", "output"],
    ["output_not_a_directory", "output"],
    ["template_too_long", "template"],
    ["session_already_exists", "form"],
    ["io", "form"],
  ])("maps the %s error to the %s field", async (code, field) => {
    templateBackend({
      session_create: () => {
        throw backendError(code, "raw backend text");
      },
    });
    const wizard = await newWizard();
    await fillValid(wizard);

    expect(await wizard.submit()).toBeNull();

    expect(wizard.submitError?.code).toBe(code);
    expect(wizard.submitErrorField).toBe(field);
    expect(wizard.submitting).toBe(false);
    expect(wizard.canSubmit).toBe(true);
  });

  it("keeps the folder context of a creation error", async () => {
    templateBackend({
      session_create: () => {
        throw backendError("input_not_found", "raw", { path: "C:\\photos" });
      },
    });
    const wizard = await newWizard();
    await fillValid(wizard);

    await wizard.submit();

    expect(wizard.submitError).toEqual({
      code: "input_not_found",
      message: "raw",
      context: { path: "C:\\photos" },
    });
  });

  it("clears the creation error as soon as the setup changes", async () => {
    templateBackend({
      session_create: () => {
        throw backendError("nested_inputs");
      },
    });
    const wizard = await newWizard();
    await fillValid(wizard);
    await wizard.submit();
    expect(wizard.submitError).not.toBeNull();

    wizard.removeInput("C:\\photos");

    expect(wizard.submitError).toBeNull();
  });
});
