import type { Message } from "../types";

/**
 * English catalogue: the reference of the application. Its keys define the `MessageKey` type, so
 * a key used in a component or missing from another locale is caught by the type checker.
 *
 * - `{name}` is replaced by the parameter of the same name.
 * - A message with plural forms is an object (`one`, `other`, ...) and is read with `tn`.
 */
export const en = {
  // Common
  "common.retry": "Try again",
  "common.cancel": "Cancel",

  // Startup: loading and failure of `session_status`
  "loading.message": "Looking for a previous session…",
  "statusError.title": "skarzh could not check the previous session",
  "statusError.hint":
    "Your photos are not affected. Try again; if the problem remains, check that the application data folder is accessible.",

  // Startup: choice between continuing and starting over
  "startup.title": "Welcome back",
  "startup.intro":
    "A previous session was found. Pick it up where you left it, or start over with a new one.",
  "startup.continue.title": "Continue the previous session",
  "startup.continue.description":
    "Keep the settings above and pick up where you left off.",
  "startup.continue.button": "Continue session",
  "startup.continue.pending": "Opening…",
  "startup.continue.failed": "The previous session could not be opened.",
  "startup.new.title": "New session",
  "startup.new.description":
    "Start over with a new setup. The data of the previous session is deleted.",
  "startup.new.button": "New session…",

  "unreadable.title": "The previous session cannot be resumed",
  "unreadable.body":
    "The saved session is damaged, or was written by a newer version of skarzh, so it cannot be used. Starting a new session deletes it. Your photos are not affected.",
  "unreadable.reason": "Reason: {reason}",

  // Summary of a session
  "summary.inputFolders": { one: "Input folder", other: "Input folders" },
  "summary.outputFolder": "Output folder",
  "summary.pathTemplate": "Path template",
  "summary.createdAt": "Created",

  // Confirmation before a reset
  "reset.title": "Start a new session?",
  "reset.intro":
    "This permanently deletes what skarzh keeps for the current session:",
  "reset.item.settings":
    "the settings (input folders, output folder, path template)",
  "reset.item.thumbnails": "the thumbnails cache",
  "reset.item.hashes": "the computed hashes",
  "reset.item.scan": "the scan data",
  "reset.safe":
    "Your photos are never touched: nothing is deleted or modified in the input and output folders.",
  "reset.confirm": "Delete and start a new session",
  "reset.pending": "Deleting…",
  "reset.failed": "The previous session could not be deleted.",

  // First-run wizard
  "wizard.title": "Set up a session",
  "wizard.intro":
    "Tell skarzh where your photos are, where to put them, and how to organise them.",
  "wizard.inputs.label": "Input folders",
  "wizard.inputs.help": "The folders that contain the photos to sort.",
  "wizard.inputs.add": "Add folders…",
  "wizard.inputs.empty": "No input folder yet.",
  "wizard.inputs.count": {
    one: "{count} input folder selected",
    other: "{count} input folders selected",
  },
  "wizard.inputs.remove": "Remove",
  "wizard.inputs.removeLabel": "Remove the folder {path}",
  "wizard.inputs.picker": "Choose the input folders",
  "wizard.output.label": "Output folder",
  "wizard.output.help":
    "Where the sorted photos go. It is created if it does not exist.",
  "wizard.output.choose": "Choose folder…",
  "wizard.output.change": "Change folder…",
  "wizard.output.empty": "No output folder chosen.",
  "wizard.output.picker": "Choose the output folder",
  "wizard.template.label": "Path template",
  "wizard.template.help":
    "How the photos are organised inside the output folder. Click a token to insert it.",
  "wizard.template.tokens": "Available tokens",
  "wizard.template.checking": "Checking the template…",
  "wizard.template.preview": "Preview: {path}",
  "wizard.template.sample":
    "Based on the photo IMG_0042.jpg, taken on 14 July 2024 with a Canon EOS R6, found in a folder named Holidays.",
  "wizard.template.insertLabel": "Insert {token}",
  "wizard.template.invalid": "This template is not valid.",
  "wizard.submit": "Create session",
  "wizard.submitting": "Creating…",
  "wizard.missing.inputs": "Add at least one input folder.",
  "wizard.missing.output": "Choose the output folder.",
  "wizard.missing.template": "Fix the path template.",
  "wizard.failed": "The session could not be created.",
  "wizard.pickFailed": "The folder picker could not be opened.",

  // Path template tokens
  "token.year": "Year of the photo (4 digits)",
  "token.month": "Month of the photo (2 digits)",
  "token.day": "Day of the photo (2 digits)",
  "token.camera": "Camera model (unknown-camera when it is not known)",
  "token.original_folder": "Name of the folder the photo comes from",
  "token.filename": "File name (required, in the last part of the path)",

  // Session ready (placeholder until the work screens exist)
  "ready.title": "Session ready",
  "ready.intro":
    "Your session is set up. The screens to scan and sort your photos will come in a future version.",
  "ready.restartHint":
    "The next time you open skarzh, you can continue this session or start a new one.",

  // Backend error codes (see "Error codes" in the README)
  "error.generic": "Something went wrong. Please try again.",
  "error.no_input_folders": "Add at least one input folder.",
  "error.path_not_absolute":
    "A folder path is not complete. Choose the folders again with the folder picker.",
  "error.input_not_found":
    "An input folder does not exist (any more). Remove it from the list or choose another one.",
  "error.input_not_a_directory":
    "An input path is a file, not a folder. Remove it and choose a folder.",
  "error.duplicate_input":
    "The same input folder is in the list more than once. Remove the duplicate.",
  "error.nested_inputs":
    "An input folder is inside another input folder. Keep only the outer one.",
  "error.output_inside_input":
    "The output folder is inside an input folder (or is the same folder). Choose an output folder outside the input folders.",
  "error.input_inside_output":
    "An input folder is inside the output folder. Choose an output folder that does not contain the input folders.",
  "error.output_not_a_directory":
    "The output path is a file, not a folder. Choose another output folder.",
  "error.output_create_failed":
    "The output folder could not be created. Check that you may write there, or choose another location.",
  "error.session_dir_conflict":
    "One of the folders overlaps the data skarzh keeps for its own use. Choose another folder.",
  "error.session_already_exists":
    "A session already exists. Restart skarzh to continue it or to start a new one.",
  "error.no_session": "There is no saved session.",
  "error.session_file_missing":
    "The saved session is incomplete: its settings file is missing.",
  "error.session_corrupted": "The saved session data is damaged.",
  "error.session_schema_too_new":
    "The saved session was created by a newer version of skarzh.",
  "error.reset_unsafe":
    "For safety, skarzh refused to delete the session data. Nothing was deleted.",
  "error.io":
    "A file system error occurred. Check that the application data folder is accessible, then try again.",
  "error.scan_already_running": "A scan is already running.",
  "error.scan_cancel_timeout":
    "The running scan did not stop in time. Nothing was deleted: try again in a moment.",
  "error.index_database":
    "The photo index could not be read or written. Try again, or start a new session.",
  "error.index_schema_too_new":
    "The photo index was created by a newer version of skarzh.",
  "error.invalid_argument": "A value sent to the application is out of range.",
  "error.internal_error": "An unexpected error occurred. Please try again.",
  "error.template_invalid": "The path template is not valid.",
  "error.template_empty": "The path template is empty.",
  "error.template_unknown_token":
    "The template contains an unknown token. Use only the tokens listed below.",
  "error.template_unbalanced_braces":
    "The template has an opening or closing brace without its match.",
  "error.template_nested_braces": "Braces cannot be nested inside each other.",
  "error.template_absolute_path":
    "The template must be a relative path: it cannot start with a slash.",
  "error.template_drive_letter":
    "The template must be a relative path: it cannot start with a drive letter.",
  "error.template_unc_path":
    "The template must be a relative path: it cannot be a network path.",
  "error.template_dot_segment":
    "The template cannot contain a part that is only dots (“.” or “..”).",
  "error.template_empty_segment":
    "The template cannot contain an empty part (two slashes in a row, or a slash at the end).",
  "error.template_invalid_character":
    'The template contains a character that Windows does not allow in names: < > : " | ? *',
  "error.template_reserved_name":
    "The template contains a name that Windows reserves (CON, PRN, AUX, NUL, COM1 to COM9, LPT1 to LPT9).",
  "error.template_invalid_segment_end":
    "A folder name in the template cannot end with a dot or a space.",
  "error.template_missing_filename": "The template must contain {filename}.",
  "error.template_duplicate_filename":
    "{filename} can appear only once in the template.",
  "error.template_filename_not_last":
    "{filename} must be in the last part of the path, the one that names the file.",
  "error.template_too_long":
    "The resulting path could be too long for Windows. Shorten the template.",
} satisfies Record<string, Message>;
