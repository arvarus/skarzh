import type { Mock } from "vitest";
import type {
  AppError,
  Session,
  SessionConfig,
  SessionSummary,
} from "$lib/session";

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
export function backendError(code: string, message = code): AppError {
  return { code, message };
}

export const summary: SessionSummary = {
  inputFolders: ["C:\\photos\\2023", "D:\\camera"],
  outputFolder: "E:\\sorted",
  createdAt: "2024-07-14T09:05:00Z",
  updatedAt: "2024-07-15T10:00:00Z",
};

export const config: SessionConfig = {
  inputFolders: summary.inputFolders,
  outputFolder: summary.outputFolder,
  pathTemplate: "{year}/{month}/{filename}",
};

export const session: Session = {
  schemaVersion: 1,
  config,
  createdAt: summary.createdAt,
  updatedAt: summary.updatedAt,
};
