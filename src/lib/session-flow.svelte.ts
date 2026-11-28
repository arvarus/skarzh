import {
  getSession,
  getSessionStatus,
  resetSession,
  resumeSession,
  toAppError,
  type AppError,
  type Session,
  type SessionSummary,
} from "./session";

/** What the window shows. A full reload always starts again from `loading`. */
export type Screen =
  /** `session_status` is being read. */
  | { kind: "loading" }
  /** `session_status` (or reading the session behind it) failed: show it with a retry. */
  | { kind: "error"; error: AppError }
  /** No session: the first-run wizard. */
  | { kind: "wizard" }
  /** A readable session exists: continue it or start a new one. */
  | { kind: "startup"; summary: SessionSummary; pathTemplate: string }
  /** The previous session cannot be read: the only way out is a new session. */
  | { kind: "unreadable"; reason: AppError }
  /** A session is open (placeholder until the work screens exist). */
  | { kind: "ready"; session: Session };

/**
 * The startup state machine: loading, error, wizard, startup, unreadable, ready, plus the reset
 * confirmation dialog that can open over `startup` and `unreadable`.
 */
export class SessionFlow {
  screen = $state.raw<Screen>({ kind: "loading" });

  /** The failure of the last attempt to continue the session, shown on the startup screen. */
  resumeError = $state.raw<AppError | null>(null);
  resuming = $state(false);

  /** Whether the "start a new session?" confirmation is open. */
  confirmingReset = $state(false);
  resetting = $state(false);
  resetError = $state.raw<AppError | null>(null);

  /** Reads the session status and routes to the matching screen. */
  async start(): Promise<void> {
    this.screen = { kind: "loading" };
    this.resumeError = null;
    this.confirmingReset = false;
    try {
      const status = await getSessionStatus();
      switch (status.state) {
        case "none":
          this.screen = { kind: "wizard" };
          break;
        case "existing": {
          // The summary does not carry the path template, which the startup screen shows.
          const session = await getSession();
          this.screen = {
            kind: "startup",
            summary: status.summary,
            pathTemplate: session.config.pathTemplate,
          };
          break;
        }
        case "unreadable":
          this.screen = { kind: "unreadable", reason: status.reason };
          break;
      }
    } catch (error) {
      this.screen = { kind: "error", error: toAppError(error) };
    }
  }

  /** Same as `start`, for the retry button of the error screen. */
  retry(): Promise<void> {
    return this.start();
  }

  /** Continues the previous session. */
  async resume(): Promise<void> {
    if (this.screen.kind !== "startup" || this.resuming) return;
    this.resuming = true;
    this.resumeError = null;
    try {
      this.screen = { kind: "ready", session: await resumeSession() };
    } catch (error) {
      this.resumeError = toAppError(error);
    } finally {
      this.resuming = false;
    }
  }

  /** The wizard created the session. */
  sessionCreated(session: Session): void {
    this.screen = { kind: "ready", session };
  }

  /** Opens the confirmation of a new session. */
  requestReset(): void {
    if (this.screen.kind !== "startup" && this.screen.kind !== "unreadable") {
      return;
    }
    this.resetError = null;
    this.confirmingReset = true;
  }

  /** Closes the confirmation and keeps the session (ignored while the reset runs). */
  cancelReset(): void {
    if (this.resetting) return;
    this.confirmingReset = false;
    this.resetError = null;
  }

  /** Deletes the session data, then goes to the wizard. A failure keeps the dialog open. */
  async confirmReset(): Promise<void> {
    if (!this.confirmingReset || this.resetting) return;
    this.resetting = true;
    this.resetError = null;
    try {
      await resetSession();
      this.confirmingReset = false;
      this.resumeError = null;
      this.screen = { kind: "wizard" };
    } catch (error) {
      this.resetError = toAppError(error);
    } finally {
      this.resetting = false;
    }
  }
}
