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

  // Library screen
  "library.title": "Library",
  "library.count": { one: "{count} image", other: "{count} images" },
  "library.sort.label": "Sort by",
  "library.sort.path": "Path",
  "library.sort.dateTaken": "Date taken",
  "library.sort.similarity": "Similarity",
  "library.sort.cluster": "Cluster",
  "library.display.label": "Display",
  "library.display.grid": "Grid",
  "library.display.image": "Image",
  "library.similarity.label": "Similarity level",
  "library.similarity.strict": "Strict",
  "library.similarity.standard": "Standard",
  "library.similarity.wide": "Wide",
  "library.similarity.strict.hint":
    "Groups only images that are almost identical.",
  "library.similarity.standard.hint":
    "Also groups resized or recompressed copies of the same picture.",
  "library.similarity.wide.hint":
    "Also groups lightly edited or cropped copies; some groups may be unrelated images.",
  "library.session.details": "Session details",
  "library.session.restartHint":
    "The next time you open skarzh, you can continue this session or start a new one.",
  "library.empty.loading": "Looking for images…",
  "library.empty.title": "No image found",
  "library.empty.hint":
    "skarzh found no JPEG, PNG, WebP or TIFF image in your input folders. Check that they are the right folders and that they contain photos, then scan again.",
  "library.empty.failed": "There is nothing to show yet.",
  "library.statsError": "The number of images could not be read.",
  "library.pagesError": "Some images could not be loaded.",
  "library.count.filtered": {
    one: "{count} of {libraryTotal} images",
    other: "{count} of {libraryTotal} images",
  },

  // Library screen: the filter bar
  "library.filter.region": "Filters",
  "library.filter.toggle": "Filters",
  "library.filter.toggle.active": {
    one: "Filters ({count} active)",
    other: "Filters ({count} active)",
  },
  "library.filter.clear": "Clear filters",
  "library.filter.pending":
    "Some fields are not valid. The filters are not applied until they are corrected.",
  "library.filter.date.legend": "Date taken",
  "library.filter.date.any": "All images",
  "library.filter.date.present": "With a date",
  "library.filter.date.absent": "Without a date",
  "library.filter.date.from": "From",
  "library.filter.date.to": "To",
  "library.filter.date.hint":
    "A date range keeps only the images that have a date taken, both days included.",
  "library.filter.date.absentHint":
    "The date range is ignored while “Without a date” is chosen.",
  "library.filter.size.legend": "File size",
  "library.filter.size.min": "At least",
  "library.filter.size.max": "At most",
  "library.filter.size.unit.min": "Unit of the minimum size",
  "library.filter.size.unit.max": "Unit of the maximum size",
  "library.filter.size.hint":
    "1 KB is 1,024 bytes, like the sizes shown elsewhere. Leave a field empty for no limit.",
  "library.filter.name.label": "File name",
  "library.filter.name.hint":
    "Use * for any characters and ? for one character, for example IMG*WA*jpg. The whole name counts, extension included, and the case does not matter.",
  "library.filter.extensions.legend": "Extension",
  "library.filter.extensions.option": ".{extension} ({count})",
  "library.filter.extensions.gone": ".{extension} (no image left)",
  "library.filter.extensions.none": "No extension to choose from yet.",
  "library.filter.extensions.error":
    "The list of extensions could not be read.",
  "library.filter.error.date": "Enter a real date.",
  "library.filter.error.dateIncomplete":
    "Finish the date (day, month and year).",
  "library.filter.error.dateOrder": "The end date is before the start date.",
  "library.filter.error.size": "Enter a number, for example 1.5.",
  "library.filter.error.sizeOrder": "The maximum is smaller than the minimum.",
  "library.filter.error.nameTooLong":
    "The pattern is too long (255 characters at most).",
  "library.filter.error.nameControl":
    "The pattern cannot contain control characters.",
  "library.filter.error.tooManyExtensions": "Choose 64 extensions at most.",
  "library.filter.announce.all": {
    one: "Showing the {count} image of the library",
    other: "Showing all {count} images of the library",
  },
  "library.filter.announce.some": {
    one: "Showing {count} of {libraryTotal} images",
    other: "Showing {count} of {libraryTotal} images",
  },
  "library.filter.announce.none": "No image matches the filters.",
  "library.filter.empty.title": "No image matches the filters",
  "library.filter.empty.hint":
    "Change the filters, or clear them to see the images again.",

  // Scan progress and result
  "scan.checking": "Checking the library…",
  "scan.starting": "Starting the scan…",
  "scan.running.scanning": "Looking for images…",
  "scan.running.indexing": "Reading the images…",
  "scan.running.cancelling": "Stopping the scan…",
  "scan.progress.label": "Scan progress",
  "scan.progress.found": {
    one: "{count} image found so far",
    other: "{count} images found so far",
  },
  "scan.progress.done": "{done} of {total}",
  "scan.cancel": "Cancel",
  "scan.cancelling": "Stopping…",
  "scan.again": "Scan again",
  "scan.finished": "Scan finished",
  "scan.cancelled": "Scan cancelled",
  "scan.cancelled.hint": "The images found so far are kept.",
  "scan.failed": "The scan failed",
  "scan.cancelFailed": "The scan could not be stopped.",
  "scan.summary.found": {
    one: "{count} image found",
    other: "{count} images found",
  },
  "scan.summary.new": { one: "{count} new", other: "{count} new" },
  "scan.summary.failed": {
    one: "{count} could not be read",
    other: "{count} could not be read",
  },
  "scan.summary.removed": {
    one: "{count} removed (file gone)",
    other: "{count} removed (files gone)",
  },
  "scan.warnings": { one: "{count} warning", other: "{count} warnings" },
  "scan.warning.input_missing": "This input folder does not exist (any more).",
  "scan.warning.input_not_a_directory":
    "This input path is a file, not a folder.",
  "scan.warning.unreadable":
    "This folder could not be read. Check that you may open it.",
  "scan.warning.non_unicode_path":
    "A file or folder below this one has a name skarzh cannot read, and was skipped.",
  "scan.warning.unknown": "Something could not be read here.",

  // Thumbnail grid
  "grid.label": "Image thumbnails",
  "grid.cell.loading": "Loading",
  "image.noThumbnail": "No thumbnail available",
  "image.unreadable": "Unreadable image",
  "image.label": "{name}: {reason}",
  "image.error.io": "The file could not be read.",
  "image.error.unsupported_format": "This file format is not supported.",
  "image.error.too_large": "The image is too large to be processed.",
  "image.error.decode": "The image is damaged and could not be decoded.",
  "image.error.thumbnail": "The thumbnail could not be created.",
  "image.error.unknown": "The image could not be processed.",

  // Side panel: large preview and image details
  "panel.label": "Selected image",
  "panel.close": "Close the panel",
  "panel.loadingDetails": "Loading the image…",
  "panel.preview.loading": "Loading the preview…",
  "panel.preview.displayFailed": "The preview could not be displayed.",
  "panel.preview.unavailable": "No preview available",
  "preview.error.io":
    "The preview could not be created. Check that the photo is still there and that the application data folder is accessible.",
  "panel.details": "Image details",

  // Images with exactly the same bytes as the selected one (information only)
  "identical.section": "Identical images",
  "identical.summary": {
    one: "Identical to {count} other image",
    other: "Identical to {count} other images",
  },
  "identical.summary.atLeast": "Identical to at least {count} other images",
  "identical.hint":
    "These files hold exactly the same bytes, whatever their name or folder.",

  // Several images selected: summary in the side panel, announcement of the grid
  "selection.count": {
    one: "{count} image selected",
    other: "{count} images selected",
  },
  "selection.panelLabel": "Selected images",
  "selection.clear": "Clear the selection",
  "selection.totalSize": "Total size: {size}",
  "selection.hint":
    "Ctrl+click adds or removes an image, Shift+click selects a range, Ctrl+A selects them all and Escape clears the selection.",

  // Clusters: groups of images made by hand
  "cluster.auto": "Cluster {n}",
  "cluster.badge.label": "In {name}",
  "cluster.section": "Cluster",
  "cluster.in": "In {name}",
  "cluster.create": {
    one: "Create a cluster from this image",
    other: "Create a cluster from these {count} images",
  },
  "cluster.select": "Select the cluster",
  "cluster.rename": "Rename",
  "cluster.dissolve": "Dissolve",
  "cluster.dissolve.hint":
    "The images stay in the library; only the grouping goes.",
  "cluster.name.label": "Cluster name",
  "cluster.name.hint": "Leave it empty to use the automatic name ({name}).",
  "cluster.name.save": "Save",
  "cluster.name.cancel": "Cancel",
  "cluster.busy": "Working…",
  "cluster.tooMany":
    "A cluster holds at most {max} images: select fewer images to create one.",
  "cluster.announce.created": {
    one: "Cluster created from {count} image.",
    other: "Cluster created from {count} images.",
  },
  "cluster.announce.renamed": "Cluster renamed.",
  "cluster.announce.dissolved":
    "Cluster dissolved. The images stay in the library.",
  "cluster.error.title": "The cluster could not be changed",
  "cluster.selected": "This cluster is selected.",

  // Removing images from the session (the files are never touched)
  "remove.section": "Remove from the session",
  "remove.action": {
    one: "Remove this image from the session",
    other: "Remove these {count} images from the session",
  },
  "remove.hint": "The files stay on disk. You can undo it right after.",
  "remove.tooMany":
    "At most {max} images can be removed at once: select fewer images.",
  "remove.confirm.title": {
    one: "Remove this image from the session?",
    other: "Remove these {count} images from the session?",
  },
  "remove.confirm.body": {
    one: "{count} image will disappear from the library, the clusters and the counts.",
    other:
      "{count} images will disappear from the library, the clusters and the counts.",
  },
  "remove.confirm.safe":
    "The files stay on disk: nothing is deleted or moved in the input and output folders.",
  "remove.confirm.undo":
    "You can undo this right after, until you remove other images or start a new session.",
  "remove.confirm.submit": "Remove from the session",
  "remove.confirm.pending": "Removing…",
  "remove.done": {
    one: "{count} image removed from the session.",
    other: "{count} images removed from the session.",
  },
  "remove.undo": "Undo",
  "remove.undone": {
    one: "{count} image restored.",
    other: "{count} images restored.",
  },
  "remove.undone.nothing":
    "Nothing was restored: that removal can no longer be undone.",
  "remove.dismiss": "Dismiss",
  "remove.error.remove": "The images could not be removed",
  "remove.error.restore": "The images could not be restored",

  // Moving images to the Windows Recycle Bin (a restore is done from Explorer)
  "delete.section": "Move to the Recycle Bin",
  "delete.action": {
    one: "Move this image to the Recycle Bin",
    other: "Move these {count} images to the Recycle Bin",
  },
  "delete.hint":
    "The files go to the Windows Recycle Bin, from where you can restore them.",
  "delete.hint.steps":
    "The files go to the Windows Recycle Bin. This is done in {steps} steps of at most {max} images.",
  "delete.confirm.title": {
    one: "Move this image to the Recycle Bin?",
    other: "Move these {count} images to the Recycle Bin?",
  },
  "delete.confirm.body": {
    one: "The file of this image will be moved to the Windows Recycle Bin, and the image will disappear from the library, the clusters and the counts.",
    other:
      "The {count} files of these images will be moved to the Windows Recycle Bin, and the images will disappear from the library, the clusters and the counts.",
  },
  "delete.confirm.restore": {
    one: "You can restore the file from the Recycle Bin in Windows Explorer.",
    other:
      "You can restore the files from the Recycle Bin in Windows Explorer.",
  },
  "delete.confirm.noUndo":
    "skarzh cannot undo this: there is no Undo for it in the application.",
  "delete.confirm.steps":
    "It is done in {steps} steps of at most {max} images, one after the other. You can stop between two steps.",
  "delete.confirm.progress": "{done} of {total} images handled…",
  "delete.confirm.submit": "Move to the Recycle Bin",
  "delete.confirm.pending": "Moving…",
  "delete.confirm.stop": "Stop after this step",
  "delete.confirm.stopping": "Stopping…",
  "delete.done": {
    one: "{count} image moved to the Recycle Bin.",
    other: "{count} images moved to the Recycle Bin.",
  },
  "delete.stopped": {
    one: "Stopped: {count} image was left untouched.",
    other: "Stopped: {count} images were left untouched.",
  },
  "delete.failed.title": {
    one: "{count} image could not be moved. It was left as it was and is still selected:",
    other:
      "{count} images could not be moved. They were left as they were and are still selected:",
  },
  "delete.failed.reason": {
    one: "{count} image: {reason}",
    other: "{count} images: {reason}",
  },
  "delete.failed.rescan":
    "Some files are not where the library thinks they are: scan again to update it.",
  "delete.error.title": "The images could not be moved to the Recycle Bin",
  "delete.notProcessed": {
    one: "{count} image was not handled.",
    other: "{count} images were not handled.",
  },
  "delete.dismiss": "Dismiss",

  // Sending images to the destination folder: copy, or move (the original goes to the Recycle Bin)
  "transfer.section": "Send to the destination",
  "transfer.operation.label": "What to do with the files",
  "transfer.operation.copy": "Copy",
  "transfer.operation.move": "Move",
  "transfer.operation.copy.hint": "The originals stay where they are.",
  "transfer.operation.move.hint":
    "The originals go to the Windows Recycle Bin, from where you can restore them, and the images leave the library.",
  "transfer.action.copy": {
    one: "Copy this image to the destination",
    other: "Copy these {count} images to the destination",
  },
  "transfer.action.move": {
    one: "Move this image to the destination",
    other: "Move these {count} images to the destination",
  },
  "transfer.hint.steps":
    "This is done in {steps} steps of at most {max} images.",
  "transfer.confirm.title.copy": {
    one: "Copy this image to the destination?",
    other: "Copy these {count} images to the destination?",
  },
  "transfer.confirm.title.move": {
    one: "Move this image to the destination?",
    other: "Move these {count} images to the destination?",
  },
  "transfer.confirm.checking":
    "Checking the destination: {done} of {total} images…",
  "transfer.confirm.checked": "The destination was checked.",
  "transfer.confirm.planError": "The destination could not be checked",
  "transfer.confirm.retry": "Try again",
  "transfer.confirm.summary.ready": {
    one: "{count} image will be written to the destination.",
    other: "{count} images will be written to the destination.",
  },
  "transfer.confirm.summary.alreadyThere.copy": {
    one: "{count} image is already there (the very same file): nothing will be written for it.",
    other:
      "{count} images are already there (the very same files): nothing will be written for them.",
  },
  "transfer.confirm.summary.alreadyThere.move": {
    one: "{count} image is already there (the very same file): nothing will be written for it, and its original goes to the Recycle Bin.",
    other:
      "{count} images are already there (the very same files): nothing will be written for them, and their originals go to the Recycle Bin.",
  },
  "transfer.confirm.summary.conflicts": {
    one: "{count} image has another file at its place.",
    other: "{count} images have another file at their place.",
  },
  "transfer.confirm.summary.errors": {
    one: "{count} image cannot be sent. It will be left as it is:",
    other: "{count} images cannot be sent. They will be left as they are:",
  },
  "transfer.confirm.example": "For example: {path}",
  "transfer.confirm.dateFallback": {
    one: "{count} image has no date taken: the modification date of its file (in UTC) gives the date in its path.",
    other:
      "{count} images have no date taken: the modification date of their files (in UTC) gives the date in their paths.",
  },
  "transfer.confirm.nothing":
    "There is nothing to send with these choices: no image would be written.",
  "transfer.confirm.noOverwrite":
    "Nothing in the destination is ever overwritten, replaced or deleted.",
  "transfer.confirm.copy": "The originals are not touched.",
  "transfer.confirm.move": {
    one: "The original goes to the Windows Recycle Bin once its copy is verified, and the image leaves the library. You can restore the file from the Recycle Bin in Windows Explorer.",
    other:
      "The originals go to the Windows Recycle Bin once their copies are verified, and the images leave the library. You can restore the files from the Recycle Bin in Windows Explorer.",
  },
  "transfer.confirm.noUndo":
    "skarzh cannot undo this: there is no Undo for it in the application.",
  "transfer.confirm.steps":
    "It is done in {steps} steps of at most {max} images, one after the other. You can stop between two steps.",
  "transfer.confirm.progress": "{done} of {total} images handled…",
  "transfer.confirm.submit.copy": "Copy to the destination",
  "transfer.confirm.submit.move": "Move to the destination",
  "transfer.confirm.pending": "Sending…",
  "transfer.confirm.stop": "Stop after this step",
  "transfer.confirm.stopping": "Stopping…",
  "transfer.reason": {
    one: "{count} image: {reason}",
    other: "{count} images: {reason}",
  },
  "transfer.conflicts.label": "Images with another file at their place",
  "transfer.conflicts.intro":
    "Choose what to do with each one. Skip leaves the image alone; Keep both writes the copy next to the other file, as “name (1).jpg”. Nothing is overwritten.",
  "transfer.conflicts.all": "For all of them",
  "transfer.conflicts.skipAll": "Skip all",
  "transfer.conflicts.keepBothAll": "Keep both for all",
  "transfer.conflicts.skip": "Skip",
  "transfer.conflicts.keepBoth": "Keep both",
  "transfer.conflicts.more": {
    one: "{count} more image follows the choice for all of them.",
    other: "{count} more images follow the choice for all of them.",
  },
  "transfer.done.copy": {
    one: "{count} image copied to the destination.",
    other: "{count} images copied to the destination.",
  },
  "transfer.done.move": {
    one: "{count} image moved to the destination.",
    other: "{count} images moved to the destination.",
  },
  "transfer.existing": {
    one: "{count} image was already at the destination.",
    other: "{count} images were already at the destination.",
  },
  "transfer.skipped": {
    one: "{count} image skipped: another file is at its place.",
    other: "{count} images skipped: another file is at their place.",
  },
  "transfer.cancelled": {
    one: "{count} image was not handled: the session was reset.",
    other: "{count} images were not handled: the session was reset.",
  },
  "transfer.stopped": {
    one: "Stopped: {count} image was left untouched.",
    other: "Stopped: {count} images were left untouched.",
  },
  "transfer.failed.title": {
    one: "{count} image could not be sent. It was left as it was and is still selected:",
    other:
      "{count} images could not be sent. They were left as they were and are still selected:",
  },
  "transfer.failed.rescan":
    "Some files are not where the library thinks they are: scan again to update it.",
  "transfer.sourceKept.title": {
    one: "{count} image was copied, but its original could not go to the Recycle Bin. It stays in the library and in the destination:",
    other:
      "{count} images were copied, but their originals could not go to the Recycle Bin. They stay in the library and in the destination:",
  },
  "transfer.sourceKept.changed":
    "The original changed after it was copied, so it was kept.",
  "transfer.error.title": "The images could not be sent",
  "transfer.notProcessed": {
    one: "{count} image was not handled.",
    other: "{count} images were not handled.",
  },
  "transfer.dismiss": "Dismiss",

  // Image display: one large image with a strip of all the images under it
  "imageDisplay.label": "Image view",
  "imageDisplay.previous": "Previous image",
  "imageDisplay.next": "Next image",
  "imageDisplay.position": "{position} / {total}",
  "imageDisplay.preview.loading": "Loading the preview…",
  "imageDisplay.preview.displayFailed": "The preview could not be displayed.",
  "filmstrip.label": "Image strip",

  // Full screen view
  "viewer.close": "Close the full screen view",
  "viewer.previous": "Previous image",
  "viewer.next": "Next image",
  "viewer.delete": "Move this image to the Recycle Bin",
  "viewer.loadingImage": "Loading the image…",
  "viewer.position": "{position} / {total}",
  "viewer.preview.loading": "Loading the preview…",
  "viewer.preview.displayFailed": "The preview could not be displayed.",
  "details.location": "Location",
  "details.size": "Size",
  "details.size.value": "{size} ({bytes})",
  "details.dimensions": "Dimensions",
  "details.dimensions.value": "{width} × {height} pixels",
  "details.format": "Format",
  "details.dateTaken": "Date taken",
  "details.camera": "Camera",
  "details.orientation": "Orientation",
  "details.modified": "Modified",
  "details.unknown": "Not available",
  "details.orientation.1": "Normal",
  "details.orientation.2": "Mirrored horizontally",
  "details.orientation.3": "Rotated 180°",
  "details.orientation.4": "Mirrored vertically",
  "details.orientation.5": "Mirrored, rotated 90° counter-clockwise",
  "details.orientation.6": "Rotated 90° clockwise",
  "details.orientation.7": "Mirrored, rotated 90° clockwise",
  "details.orientation.8": "Rotated 90° counter-clockwise",

  // Backend error codes (see "Error codes" in the README)
  "error.generic": "Something went wrong. Please try again.",
  "error.no_input_folders": "Add at least one input folder.",
  "error.path_not_absolute":
    "A folder path is not complete. Choose the folders again with the folder picker.",
  "error.path_not_absolute.named":
    "This folder path is not complete: {path}. Choose the folders again with the folder picker.",
  "error.input_not_found":
    "An input folder does not exist (any more). Remove it from the list or choose another one.",
  "error.input_not_found.named":
    "Input folder not found: {path}. Remove it from the list or choose another one.",
  "error.input_not_a_directory":
    "An input path is a file, not a folder. Remove it and choose a folder.",
  "error.input_not_a_directory.named":
    "This input path is a file, not a folder: {path}. Remove it and choose a folder.",
  "error.duplicate_input":
    "The same input folder is in the list more than once. Remove the duplicate.",
  "error.duplicate_input.named":
    "This input folder is in the list more than once: {path}. Remove the duplicate.",
  "error.nested_inputs":
    "An input folder is inside another input folder. Keep only the outer one.",
  "error.nested_inputs.named":
    "The input folder {path} is inside the input folder {otherPath}. Keep only the outer one.",
  "error.output_inside_input":
    "The output folder is inside an input folder (or is the same folder). Choose an output folder outside the input folders.",
  "error.output_inside_input.named":
    "The output folder {path} is inside the input folder {otherPath} (or is the same folder). Choose an output folder outside the input folders.",
  "error.input_inside_output":
    "An input folder is inside the output folder. Choose an output folder that does not contain the input folders.",
  "error.input_inside_output.named":
    "The input folder {path} is inside the output folder {otherPath}. Choose an output folder that does not contain the input folders.",
  "error.output_not_a_directory":
    "The output path is a file, not a folder. Choose another output folder.",
  "error.output_not_a_directory.named":
    "The output path is a file, not a folder: {path}. Choose another output folder.",
  "error.output_create_failed":
    "The output folder could not be created. Check that you may write there, or choose another location.",
  "error.output_create_failed.named":
    "The output folder could not be created: {path}. Check that you may write there, or choose another location.",
  "error.session_dir_conflict":
    "One of the folders overlaps the data skarzh keeps for its own use. Choose another folder.",
  "error.session_dir_conflict.named":
    "The folder {path} overlaps the data skarzh keeps for its own use. Choose another folder.",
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
  "error.image_not_found": "This image is not in the library any more.",
  "error.cluster_not_found": "This cluster does not exist any more.",
  "error.preview_cancelled": "The preview was interrupted. Try again.",
  "error.file_not_found": "The file is not at its place any more.",
  "error.outside_input_folders":
    "The file is not in one of your input folders, so it was not touched.",
  "error.not_a_regular_file":
    "This is a link or a folder, not a regular file, so it was not touched.",
  "error.permission_denied":
    "Windows does not allow moving this file to the Recycle Bin.",
  "error.file_in_use":
    "Another program is using this file. Close it, then try again.",
  "error.recycle_bin_unavailable":
    "This file cannot go to the Recycle Bin (a network or removable drive, for example). It was not deleted.",
  "error.trash_failed":
    "The file could not be moved to the Recycle Bin. It was not deleted.",
  "error.delete_cancelled":
    "The session was reset while the files were being moved. The files already moved are in the Recycle Bin.",
  "error.copy_failed":
    "The file could not be copied to the destination folder. Nothing was left there.",
  "error.copy_verification_failed":
    "The copy could not be checked against the original (it did not match, or the original changed while it was copied). The original was not touched.",
  "error.copy_permission_denied":
    "Windows does not allow reading this file or writing in the destination folder.",
  "error.disk_full":
    "There is no space left in the destination folder. Nothing was left there.",
  "error.outside_output_folder":
    "The destination of this file is not inside the output folder (or the output folder overlaps an input folder), so nothing was written.",
  "error.transfer_cancelled":
    "The session was reset before the files were sent. Nothing was written.",
  "error.unsupported_format": "This file format is not supported.",
  "error.too_large": "The image is too large to be previewed.",
  "error.decode": "The image is damaged and could not be decoded.",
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
