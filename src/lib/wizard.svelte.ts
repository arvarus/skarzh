import { errorField, type ErrorField } from "./errors";
import {
  createSession,
  pickFolders,
  previewPathTemplate,
  toAppError,
  validatePathTemplate,
  type AppError,
  type Session,
} from "./session";

/** Suggested template for a new session. */
export const DEFAULT_PATH_TEMPLATE = "{year}/{month}/{filename}";

/** The tokens a path template accepts (see "Path template" in the README). */
export const TEMPLATE_TOKENS = [
  "year",
  "month",
  "day",
  "camera",
  "original_folder",
  "filename",
] as const;

export type TemplateToken = (typeof TEMPLATE_TOKENS)[number];

/** How long to wait after the last keystroke before asking the backend about the template. */
export const TEMPLATE_DEBOUNCE_MS = 300;

/** Result of the validation of the current path template. */
export type TemplateCheck =
  | { status: "checking" }
  | { status: "valid"; normalized: string; preview: string }
  | { status: "invalid"; error: AppError };

/** What is still missing before the session can be created. */
export type MissingField = "inputs" | "output" | "template";

/**
 * Comparison key of a folder path, to spot the same folder entered twice: separators and case do
 * not matter on Windows, nor does a trailing separator.
 */
export function folderKey(path: string): string {
  const key = path.trim().replaceAll("\\", "/").toLowerCase();
  return key.length > 1 ? key.replace(/\/+$/, "") : key;
}

/**
 * State of the first-run wizard: the folders, the path template with its live validation, and the
 * submission. Plain logic, driven by thin components.
 */
export class WizardState {
  inputFolders = $state<string[]>([]);
  outputFolder = $state("");
  pathTemplate = $state(DEFAULT_PATH_TEMPLATE);
  templateCheck = $state.raw<TemplateCheck>({ status: "checking" });
  submitting = $state(false);
  /** Error of the last `session_create` call, until the user changes something. */
  submitError = $state.raw<AppError | null>(null);
  /** Error of the last folder picker call, until the next one. */
  pickError = $state.raw<AppError | null>(null);

  private timer: ReturnType<typeof setTimeout> | undefined;
  private checkId = 0;

  /** Fields that still block the submission, in display order. */
  missing = $derived.by<MissingField[]>(() => {
    const missing: MissingField[] = [];
    if (this.inputFolders.length === 0) missing.push("inputs");
    if (this.outputFolder === "") missing.push("output");
    if (this.templateCheck.status !== "valid") missing.push("template");
    return missing;
  });

  canSubmit = $derived(this.missing.length === 0 && !this.submitting);

  /** The field a `session_create` error belongs to, if there is one. */
  submitErrorField = $derived<ErrorField | null>(
    this.submitError ? errorField(this.submitError) : null,
  );

  constructor() {
    void this.checkTemplate(this.pathTemplate);
  }

  /** Adds folders to the inputs, ignoring the ones already there. */
  addInputs(paths: string[]): void {
    const known = this.inputFolders.map(folderKey);
    const added: string[] = [];
    for (const path of paths) {
      const key = folderKey(path);
      if (key === "" || known.includes(key)) continue;
      known.push(key);
      added.push(path);
    }
    if (added.length > 0) {
      this.inputFolders = [...this.inputFolders, ...added];
      this.submitError = null;
    }
  }

  removeInput(path: string): void {
    const key = folderKey(path);
    this.inputFolders = this.inputFolders.filter((p) => folderKey(p) !== key);
    this.submitError = null;
  }

  setOutput(path: string): void {
    this.outputFolder = path;
    this.submitError = null;
  }

  /** Opens the folder picker (several folders) and adds the choice to the inputs. */
  async pickInputs(title?: string): Promise<void> {
    const paths = await this.pick(true, title);
    this.addInputs(paths);
  }

  /** Opens the folder picker (one folder) and sets the output folder. */
  async pickOutput(title?: string): Promise<void> {
    const [path] = await this.pick(false, title);
    if (path !== undefined) this.setOutput(path);
  }

  private async pick(multiple: boolean, title?: string): Promise<string[]> {
    this.pickError = null;
    try {
      return await pickFolders({ multiple, title });
    } catch (error) {
      this.pickError = toAppError(error);
      return [];
    }
  }

  /** Sets the template and validates it after a short pause in the typing. */
  setTemplate(value: string): void {
    this.pathTemplate = value;
    this.submitError = null;
    this.templateCheck = { status: "checking" };
    // Invalidate the check in flight: its answer is about an older text.
    this.checkId++;
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => void this.checkTemplate(value),
      TEMPLATE_DEBOUNCE_MS,
    );
  }

  /**
   * Inserts a token at the given selection of the template and returns the caret position to
   * restore. Without a selection the token goes at the end.
   */
  insertToken(token: TemplateToken, start?: number, end?: number): number {
    const text = this.pathTemplate;
    const from = Math.min(start ?? text.length, text.length);
    const to = Math.min(Math.max(end ?? from, from), text.length);
    const inserted = `{${token}}`;
    this.setTemplate(text.slice(0, from) + inserted + text.slice(to));
    return from + inserted.length;
  }

  /** Asks the backend to validate and preview the template. The latest request wins. */
  private async checkTemplate(template: string): Promise<void> {
    const id = ++this.checkId;
    const [validated, previewed] = await Promise.allSettled([
      validatePathTemplate(template),
      previewPathTemplate(template),
    ]);
    if (id !== this.checkId) return;
    if (validated.status === "rejected") {
      this.templateCheck = {
        status: "invalid",
        error: toAppError(validated.reason),
      };
    } else if (previewed.status === "rejected") {
      this.templateCheck = {
        status: "invalid",
        error: toAppError(previewed.reason),
      };
    } else {
      this.templateCheck = {
        status: "valid",
        normalized: validated.value,
        preview: previewed.value,
      };
    }
  }

  /** Creates the session. Resolves with it on success, with `null` otherwise (see `submitError`). */
  async submit(): Promise<Session | null> {
    if (!this.canSubmit) return null;
    this.submitting = true;
    this.submitError = null;
    try {
      return await createSession({
        inputFolders: [...this.inputFolders],
        outputFolder: this.outputFolder,
        pathTemplate: this.pathTemplate,
      });
    } catch (error) {
      this.submitError = toAppError(error);
      return null;
    } finally {
      this.submitting = false;
    }
  }

  /** Cancels the pending validation; call it when the wizard goes away. */
  dispose(): void {
    clearTimeout(this.timer);
    this.checkId++;
  }
}
