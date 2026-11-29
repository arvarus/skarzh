import type { Mock } from "vitest";
import type {
  AppError,
  Session,
  SessionConfig,
  SessionSummary,
} from "#lib/session.ts";

type Handler = (args: Record<string, unknown> | undefined) => unknown;

/**
 * Makes a mocked `invoke` answer by command name, like the Rust backend. A handler returns the
 * result, or throws an {@link AppError}-shaped object (use {@link backendError}). A command
 * without a handler fails the test loudly.
 */
export function routeInvoke(
  invokeMock: Mock,
  handlers: Record<string, Handler>,
): void {
  invokeMock.mockReset();
  invokeMock.mockImplementation(
    async (command: string, args?: Record<string, unknown>) => {
      const handler = handlers[command];
      if (!handler) throw new Error(`unexpected command: ${command}`);
      return handler(args);
    },
  );
}

/** An error shaped like the ones the backend returns. */
export function backendError(
  code: string,
  message = code,
  context?: Record<string, string>,
): AppError {
  return context ? { code, message, context } : { code, message };
}

export const summary: SessionSummary = {
  inputFolders: ["C:\\photos\\2023", "D:\\camera"],
  outputFolder: "E:\\sorted",
  pathTemplate: "{year}/{month}/{filename}",
  createdAt: "2024-07-14T09:05:00Z",
  updatedAt: "2024-07-15T10:00:00Z",
};

export const config: SessionConfig = {
  inputFolders: summary.inputFolders,
  outputFolder: summary.outputFolder,
  pathTemplate: summary.pathTemplate,
};

export const session: Session = {
  schemaVersion: 1,
  config,
  createdAt: summary.createdAt,
  updatedAt: summary.updatedAt,
};

type Listener = (event: { payload: unknown }) => void;

/**
 * Makes a mocked `listen` (`@tauri-apps/api/event`) keep its listeners, so that a test can emit
 * the backend events with `emit(name, payload)`. `listenerCount(name)` tells how many are active
 * (they go when the function returned by `listen` is called).
 */
export function routeEvents(listenMock: Mock) {
  const listeners = new Map<string, Set<Listener>>();
  listenMock.mockReset();
  listenMock.mockImplementation(async (name: string, handler: Listener) => {
    const set = listeners.get(name) ?? new Set<Listener>();
    listeners.set(name, set);
    set.add(handler);
    return () => set.delete(handler);
  });
  return {
    emit(name: string, payload: unknown): void {
      for (const handler of [...(listeners.get(name) ?? [])]) {
        handler({ payload });
      }
    },
    listenerCount(name: string): number {
      return listeners.get(name)?.size ?? 0;
    },
  };
}
