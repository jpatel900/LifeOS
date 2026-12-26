export type PersistenceFailureKind =
  | "server-capability-missing"
  | "invalid-write"
  /**
   * The row does not say which account row it belongs to, and nothing on this
   * device can. Only a tab that still remembers may yet send it.
   */
  | "unlinked"
  | "unknown";

const serverCapabilityCodes = new Set(["PGRST202", "42883", "42703"]);

export function classifyPersistenceFailure(
  error: unknown,
): PersistenceFailureKind {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    serverCapabilityCodes.has(error.code)
  ) {
    return "server-capability-missing";
  }

  return "unknown";
}

/**
 * The database judged the CONTENT of the row, so sending the same row again
 * can only end the same way: a value it cannot store (class 22), a missing
 * required value or a failed check. Sign-in, permission, missing references,
 * outages and missing app updates can all change, so they never count.
 */
function refusedContent(error: unknown): boolean {
  const code =
    error && typeof error === "object" && "code" in error ? error.code : null;
  return typeof code === "string" && /^(22[0-9A-Z]{3}|23502|23514)$/.test(code);
}

export class PersistenceWriteError extends Error {
  readonly failureKind: PersistenceFailureKind;
  /** Kept apart from `failureKind`, which decides what the person is told. */
  readonly refusedForGood: boolean;

  constructor(
    message: string,
    failureKind: PersistenceFailureKind,
    cause?: unknown,
  ) {
    super(message);
    this.name = "PersistenceWriteError";
    this.failureKind = failureKind;
    this.refusedForGood =
      failureKind === "invalid-write" || refusedContent(cause);
  }
}

/** True only when a retry of the same write is proven to be pointless. */
export function isRefusedForGood(error: unknown): boolean {
  return error instanceof PersistenceWriteError && error.refusedForGood;
}

/** Only use for input validation before an account write can begin. */
export function parsePersistenceWriteInput<T>(
  schema: {
    safeParse: (
      input: unknown,
    ) => { success: true; data: T } | { success: false };
  },
  input: unknown,
): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new PersistenceWriteError(
      "This saved change contains invalid information.",
      "invalid-write",
    );
  }
  return result.data;
}

export function getPersistenceFailureKind(
  error: unknown,
): PersistenceFailureKind {
  if (error instanceof PersistenceWriteError) {
    return error.failureKind === "server-capability-missing" ||
      error.failureKind === "invalid-write" ||
      error.failureKind === "unlinked"
      ? error.failureKind
      : "unknown";
  }

  return "unknown";
}
