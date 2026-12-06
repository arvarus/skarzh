import { t, type SimpleKey } from "#lib/i18n/index.ts";
import type { AppError } from "./session";

/**
 * Every error code the backend can return (see "Error codes" and "Library error codes" in the README). Adding a code to the
 * backend means adding it here, with a message in the catalogue: the type below enforces it, and
 * a test checks the list against the README.
 */
export type KnownErrorCode =
  | "no_input_folders"
  | "path_not_absolute"
  | "input_not_found"
  | "input_not_a_directory"
  | "duplicate_input"
  | "nested_inputs"
  | "output_inside_input"
  | "input_inside_output"
  | "output_not_a_directory"
  | "output_create_failed"
  | "session_dir_conflict"
  | "session_already_exists"
  | "no_session"
  | "session_file_missing"
  | "session_corrupted"
  | "session_schema_too_new"
  | "reset_unsafe"
  | "io"
  | "scan_already_running"
  | "scan_cancel_timeout"
  | "index_database"
  | "index_schema_too_new"
  | "invalid_argument"
  | "image_not_found"
  | "cluster_not_found"
  | "preview_cancelled"
  | "file_not_found"
  | "outside_input_folders"
  | "not_a_regular_file"
  | "permission_denied"
  | "file_in_use"
  | "recycle_bin_unavailable"
  | "trash_failed"
  | "delete_cancelled"
  | "copy_failed"
  | "copy_verification_failed"
  | "copy_permission_denied"
  | "disk_full"
  | "outside_output_folder"
  | "transfer_cancelled"
  | "unsupported_format"
  | "too_large"
  | "decode"
  | "internal_error"
  | "template_empty"
  | "template_unknown_token"
  | "template_unbalanced_braces"
  | "template_nested_braces"
  | "template_absolute_path"
  | "template_drive_letter"
  | "template_unc_path"
  | "template_dot_segment"
  | "template_empty_segment"
  | "template_invalid_character"
  | "template_reserved_name"
  | "template_invalid_segment_end"
  | "template_missing_filename"
  | "template_duplicate_filename"
  | "template_filename_not_last"
  | "template_too_long";

/** Message of each backend error code. */
export const ERROR_MESSAGE_KEYS: Record<KnownErrorCode, SimpleKey> = {
  no_input_folders: "error.no_input_folders",
  path_not_absolute: "error.path_not_absolute",
  input_not_found: "error.input_not_found",
  input_not_a_directory: "error.input_not_a_directory",
  duplicate_input: "error.duplicate_input",
  nested_inputs: "error.nested_inputs",
  output_inside_input: "error.output_inside_input",
  input_inside_output: "error.input_inside_output",
  output_not_a_directory: "error.output_not_a_directory",
  output_create_failed: "error.output_create_failed",
  session_dir_conflict: "error.session_dir_conflict",
  session_already_exists: "error.session_already_exists",
  no_session: "error.no_session",
  session_file_missing: "error.session_file_missing",
  session_corrupted: "error.session_corrupted",
  session_schema_too_new: "error.session_schema_too_new",
  reset_unsafe: "error.reset_unsafe",
  io: "error.io",
  scan_already_running: "error.scan_already_running",
  scan_cancel_timeout: "error.scan_cancel_timeout",
  index_database: "error.index_database",
  index_schema_too_new: "error.index_schema_too_new",
  invalid_argument: "error.invalid_argument",
  image_not_found: "error.image_not_found",
  cluster_not_found: "error.cluster_not_found",
  preview_cancelled: "error.preview_cancelled",
  file_not_found: "error.file_not_found",
  outside_input_folders: "error.outside_input_folders",
  not_a_regular_file: "error.not_a_regular_file",
  permission_denied: "error.permission_denied",
  file_in_use: "error.file_in_use",
  recycle_bin_unavailable: "error.recycle_bin_unavailable",
  trash_failed: "error.trash_failed",
  delete_cancelled: "error.delete_cancelled",
  copy_failed: "error.copy_failed",
  copy_verification_failed: "error.copy_verification_failed",
  copy_permission_denied: "error.copy_permission_denied",
  disk_full: "error.disk_full",
  outside_output_folder: "error.outside_output_folder",
  transfer_cancelled: "error.transfer_cancelled",
  unsupported_format: "error.unsupported_format",
  too_large: "error.too_large",
  decode: "error.decode",
  internal_error: "error.internal_error",
  template_empty: "error.template_empty",
  template_unknown_token: "error.template_unknown_token",
  template_unbalanced_braces: "error.template_unbalanced_braces",
  template_nested_braces: "error.template_nested_braces",
  template_absolute_path: "error.template_absolute_path",
  template_drive_letter: "error.template_drive_letter",
  template_unc_path: "error.template_unc_path",
  template_dot_segment: "error.template_dot_segment",
  template_empty_segment: "error.template_empty_segment",
  template_invalid_character: "error.template_invalid_character",
  template_reserved_name: "error.template_reserved_name",
  template_invalid_segment_end: "error.template_invalid_segment_end",
  template_missing_filename: "error.template_missing_filename",
  template_duplicate_filename: "error.template_duplicate_filename",
  template_filename_not_last: "error.template_filename_not_last",
  template_too_long: "error.template_too_long",
};

/**
 * Codes whose message can name the folder(s) of the error `context`: the catalogue key of the
 * message with its `{param}` placeholders, and the context keys it needs. The backend sets them
 * for the folder validation errors (see "Error codes" in the README); without them (an older
 * backend, a context that lacks a key) the plain message of {@link ERROR_MESSAGE_KEYS} is shown.
 */
export const CONTEXT_MESSAGES: Partial<
  Record<KnownErrorCode, { key: SimpleKey; params: readonly string[] }>
> = {
  path_not_absolute: {
    key: "error.path_not_absolute.named",
    params: ["path"],
  },
  input_not_found: { key: "error.input_not_found.named", params: ["path"] },
  input_not_a_directory: {
    key: "error.input_not_a_directory.named",
    params: ["path"],
  },
  duplicate_input: { key: "error.duplicate_input.named", params: ["path"] },
  nested_inputs: {
    key: "error.nested_inputs.named",
    params: ["path", "otherPath"],
  },
  output_inside_input: {
    key: "error.output_inside_input.named",
    params: ["path", "otherPath"],
  },
  input_inside_output: {
    key: "error.input_inside_output.named",
    params: ["path", "otherPath"],
  },
  output_not_a_directory: {
    key: "error.output_not_a_directory.named",
    params: ["path"],
  },
  output_create_failed: {
    key: "error.output_create_failed.named",
    params: ["path"],
  },
  session_dir_conflict: {
    key: "error.session_dir_conflict.named",
    params: ["path"],
  },
};

function isKnownCode(code: string): code is KnownErrorCode {
  return Object.hasOwn(ERROR_MESSAGE_KEYS, code);
}

/**
 * Message key of an error: the one of its code, `error.template_invalid` for a template code the
 * front end does not know yet, the generic one for anything else.
 */
export function errorMessageKey(error: AppError): SimpleKey {
  if (isKnownCode(error.code)) return ERROR_MESSAGE_KEYS[error.code];
  if (error.code.startsWith("template_")) return "error.template_invalid";
  return "error.generic";
}

/**
 * The localised text shown for an error. It names the folder(s) of the error `context` when the
 * code has such a message and the backend gave them. The raw backend `message` is never
 * displayed.
 */
export function errorMessage(error: AppError): string {
  const named = isKnownCode(error.code)
    ? CONTEXT_MESSAGES[error.code]
    : undefined;
  const context = error.context;
  if (
    named &&
    context &&
    named.params.every((name) => Object.hasOwn(context, name))
  ) {
    return t(
      named.key,
      Object.fromEntries(named.params.map((name) => [name, context[name]])),
    );
  }
  return t(errorMessageKey(error));
}

/** Part of the setup form an error is about. */
export type ErrorField = "inputs" | "output" | "template" | "form";

/** Tells which field of the wizard shows a `session_create` error. */
export function errorField(error: AppError): ErrorField {
  switch (error.code) {
    case "no_input_folders":
    case "input_not_found":
    case "input_not_a_directory":
    case "duplicate_input":
    case "nested_inputs":
      return "inputs";
    case "output_inside_input":
    case "input_inside_output":
    case "output_not_a_directory":
    case "output_create_failed":
      return "output";
    default:
      return error.code.startsWith("template_") ? "template" : "form";
  }
}
