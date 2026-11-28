import {
  cancelScan,
  getScanStatus,
  onScanFailed,
  onScanFinished,
  onScanProgress,
  startScan,
  type ScanProgress,
  type ScanStatus,
  type ScanSummary,
  type ScanWarning,
} from "./library";
import { toAppError, type AppError } from "./session";

/**
 * Where the scan is, as the screen sees it:
 * - `loading`: the status of the job is being read;
 * - `idle`: no job (it is started automatically, so this is only seen when starting failed);
 * - `starting`: `scan_start` was sent, no report yet;
 * - `running`: the job works (`cancelling` tells that a cancel was requested);
 * - `finished`, `cancelled` (stopped by the user, the index is consistent but partial) and
 *   `failed` (the job failed as a whole).
 */
export type ScanKind =
  | "loading"
  | "idle"
  | "starting"
  | "running"
  | "finished"
  | "cancelled"
  | "failed";

export interface ScanStateOptions {
  /** Called for every progress report (about 10 per second at most). */
  onProgress?: (progress: ScanProgress) => void;
  /** Called when the scan ended, whatever the way (finished, cancelled, failed). */
  onEnd?: (kind: "finished" | "cancelled" | "failed") => void;
}

/** What the scan header shows: the fields of {@link ScanState} that it reads. */
export interface ScanView {
  readonly kind: ScanKind;
  readonly progress: ScanProgress | null;
  readonly summary: ScanSummary | null;
  readonly error: AppError | null;
  readonly actionError: AppError | null;
  readonly cancelling: boolean;
  readonly warnings: readonly ScanWarning[];
}

/**
 * The state of the scan job of the session, kept in step with the backend: it reads `scan_status`
 * once, then follows the `scan://*` events. `attach()` starts a scan when there is none (the
 * incremental scan makes a run on an already indexed session cheap) and only follows a job that is
 * already running; a status that already ended is shown as it is.
 */
export class ScanState implements ScanView {
  kind = $state<ScanKind>("loading");
  progress = $state.raw<ScanProgress | null>(null);
  summary = $state.raw<ScanSummary | null>(null);
  /** Why the scan failed (`kind === "failed"`). */
  error = $state.raw<AppError | null>(null);
  /** Why the last request to cancel failed. */
  actionError = $state.raw<AppError | null>(null);
  cancelling = $state(false);

  readonly #options: ScanStateOptions;
  #unlisten: (() => void)[] = [];
  #attached = false;
  #destroyed = false;

  constructor(options: ScanStateOptions = {}) {
    this.#options = options;
  }

  /** Warnings of the last run (an unreadable input folder...). */
  get warnings(): readonly ScanWarning[] {
    return this.summary?.warnings ?? [];
  }

  get running(): boolean {
    return this.kind === "starting" || this.kind === "running";
  }

  /**
   * Starts following the events and the status, and starts a scan when the job is idle. Call it
   * once, when the screen appears; {@link destroy} when it goes away.
   */
  async attach(): Promise<void> {
    if (this.#attached) return;
    this.#attached = true;
    try {
      // Listen before reading the status, so that no event slips through the gap.
      const unlisten = await Promise.all([
        onScanProgress((progress) => this.#onProgress(progress)),
        onScanFinished((summary) => this.#onFinished(summary)),
        onScanFailed((error) => this.#onFailed(error)),
      ]);
      if (this.#destroyed) {
        unlisten.forEach((stop) => stop());
        return;
      }
      this.#unlisten = unlisten;
    } catch (error) {
      this.#fail(error);
      return;
    }
    await this.#readStatus(true);
  }

  /** Stops listening. The screen calls it when it goes away. */
  destroy(): void {
    this.#destroyed = true;
    this.#unlisten.forEach((stop) => stop());
    this.#unlisten = [];
  }

  /** Starts a scan (the buttons "Scan again" and "Try again"). Does nothing while one runs. */
  async start(): Promise<void> {
    if (this.running || this.kind === "loading") return;
    this.kind = "starting";
    this.summary = null;
    this.error = null;
    this.progress = null;
    this.actionError = null;
    this.cancelling = false;
    try {
      await startScan();
      // The events may have said more than this already (a very short scan).
      if (this.kind === "starting") this.kind = "running";
    } catch (error) {
      const failure = toAppError(error);
      if (failure.code === "scan_already_running") {
        // Another request started it: follow that job.
        await this.#readStatus(false);
      } else {
        this.#fail(failure);
      }
    }
  }

  /** Asks the running scan to stop; it ends with the `cancelled` state. */
  async cancel(): Promise<void> {
    if (this.kind !== "running" || this.cancelling) return;
    this.cancelling = true;
    this.actionError = null;
    try {
      await cancelScan();
    } catch (error) {
      this.cancelling = false;
      this.actionError = toAppError(error);
    }
  }

  /** Reads `scan_status`; with `autoStart`, starts a scan when there is none. */
  async #readStatus(autoStart: boolean): Promise<void> {
    let status: ScanStatus;
    try {
      status = await getScanStatus();
    } catch (error) {
      this.#fail(error);
      return;
    }
    // An event that came in while the status was read is more recent than the status.
    if (
      this.#destroyed ||
      (this.kind !== "loading" && this.kind !== "starting")
    ) {
      return;
    }
    switch (status.state) {
      case "idle":
        this.kind = "idle";
        if (autoStart) await this.start();
        break;
      case "running":
        this.kind = "running";
        this.progress = status.progress;
        this.cancelling = status.cancelling;
        break;
      case "finished":
        this.#end("finished", status.summary);
        break;
      case "cancelled":
        this.#end("cancelled", status.summary);
        break;
      case "failed":
        this.#fail(status.error);
        break;
    }
  }

  #onProgress(progress: ScanProgress): void {
    if (this.#destroyed) return;
    // A report after the end (late event) is dropped: a new run goes through `starting`.
    if (
      this.kind === "finished" ||
      this.kind === "cancelled" ||
      this.kind === "failed"
    ) {
      return;
    }
    this.kind = "running";
    this.progress = progress;
    this.#options.onProgress?.(progress);
  }

  #onFinished(summary: ScanSummary): void {
    if (this.#destroyed) return;
    this.#end(summary.cancelled ? "cancelled" : "finished", summary);
  }

  #onFailed(error: AppError): void {
    if (this.#destroyed) return;
    this.#fail(error);
  }

  #end(kind: "finished" | "cancelled", summary: ScanSummary): void {
    this.kind = kind;
    this.summary = summary;
    this.error = null;
    this.progress = null;
    this.cancelling = false;
    this.#options.onEnd?.(kind);
  }

  #fail(error: unknown): void {
    this.kind = "failed";
    this.error = toAppError(error);
    this.summary = null;
    this.progress = null;
    this.cancelling = false;
    this.#options.onEnd?.("failed");
  }
}
