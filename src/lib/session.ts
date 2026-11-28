import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";

/** The user's setup: where the photos are, where they go and how they are named. */
export interface SessionConfig {
  inputFolders: string[];
  outputFolder: string;
  pathTemplate: string;
}

/** A saved session (`session.json`). Dates are RFC 3339 UTC strings. */
export interface Session {
  schemaVersion: number;
  config: SessionConfig;
  createdAt: string;
  updatedAt: string;
}

/** What `session_status` tells about an existing, readable session. */
export interface SessionSummary {
  inputFolders: string[];
  outputFolder: string;
  createdAt: string;
  updatedAt: string;
}

/** Error returned by every backend command. Switch on `code`, never display `message`. */
export interface AppError {
  code: string;
  message: string;
}

export type SessionStatus =
  | { state: "none" }
  | { state: "existing"; summary: SessionSummary }
  | { state: "unreadable"; reason: AppError };

/** Code given to failures that did not come from the backend (IPC failure, thrown exception...). */
export const UNKNOWN_ERROR_CODE = "unknown";

/** The `Error` thrown by the wrappers below; carries the normalised {@link AppError}. */
export class AppFailure extends Error implements AppError {
  readonly code: string;

  constructor(error: AppError) {
    super(error.message);
    this.name = "AppFailure";
    this.code = error.code;
  }
}

function isAppError(value: unknown): value is AppError {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { code?: unknown }).code === "string" &&
    typeof (value as { message?: unknown }).message === "string"
  );
}

/**
 * Normalises anything that was thrown or rejected into an {@link AppError}: backend errors are
 * kept as they are, everything else becomes the `unknown` code.
 */
export function toAppError(error: unknown): AppError {
  if (isAppError(error)) {
    return { code: error.code, message: error.message };
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "unknown error";
  return { code: UNKNOWN_ERROR_CODE, message };
}

/**
 * Calls a backend command; a failure is always thrown as an {@link AppFailure}. Shared by the
 * typed wrappers (`session.ts`, `library.ts`): components never call `invoke` themselves.
 */
export async function invokeCommand<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw new AppFailure(toAppError(error));
  }
}

/** Tells whether there is no session, a usable one, or an unreadable one. */
export function getSessionStatus(): Promise<SessionStatus> {
  return invokeCommand<SessionStatus>("session_status");
}

/** Creates the session. Fails with `session_already_exists` when one exists. */
export function createSession(config: SessionConfig): Promise<Session> {
  return invokeCommand<Session>("session_create", { config });
}

/** Returns the saved session (read only). */
export function getSession(): Promise<Session> {
  return invokeCommand<Session>("session_get");
}

/** Returns the saved session to continue it. */
export function resumeSession(): Promise<Session> {
  return invokeCommand<Session>("session_resume");
}

/** Deletes all the application data of the session (never the photos). */
export function resetSession(): Promise<void> {
  return invokeCommand<void>("session_reset");
}

/** Validates a path template; resolves with it normalised to `/` separators. */
export function validatePathTemplate(template: string): Promise<string> {
  return invokeCommand<string>("validate_path_template", { template });
}

/** Validates a path template; resolves with it rendered with a fixed sample. */
export function previewPathTemplate(template: string): Promise<string> {
  return invokeCommand<string>("preview_path_template", { template });
}

/**
 * Opens the native folder picker (directories only). Resolves with the chosen absolute paths, or
 * an empty array when the user cancels.
 */
export async function pickFolders(options: {
  multiple: boolean;
  title?: string;
}): Promise<string[]> {
  try {
    const result = await open({
      directory: true,
      multiple: options.multiple,
      title: options.title,
    });
    if (result === null) return [];
    return Array.isArray(result) ? result : [result];
  } catch (error) {
    throw new AppFailure(toAppError(error));
  }
}
