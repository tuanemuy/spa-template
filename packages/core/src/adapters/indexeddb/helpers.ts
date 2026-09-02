import {
  ApplicationError,
  ConflictError,
  SystemError,
  SystemErrorCode,
} from "@repo/core/application/errors";

function domExceptionName(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const name = (error as { name?: unknown }).name;
  return typeof name === "string" ? name : null;
}

/**
 * Translates IndexedDB failures into the shared error contracts so the
 * application layer never sees a `DOMException`.
 *
 * `ConstraintError` is the only failure with business meaning (a key or
 * unique index collision → `ConflictError`). Everything else — a closed
 * connection, a transaction that auto-committed because the caller
 * awaited a non-IDB promise, quota exhaustion — is a `SystemError`.
 */
export async function mapIdbError<T>(
  message: string,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    const name = domExceptionName(error);
    if (name === "ConstraintError") {
      throw new ConflictError("UNIQUE_VIOLATION", message, error);
    }
    throw new SystemError(SystemErrorCode.DatabaseError, message, error);
  }
}

/**
 * Parses an at-rest row. A shape mismatch is a `DataIntegrityError`: the
 * store holds data this build cannot interpret (a missed migration or a
 * corrupted write), not something the caller can act on.
 */
export function parseRow<T>(
  parse: (raw: unknown) => { success: true; data: T } | { success: false },
  raw: unknown,
  describe: string,
): T {
  const result = parse(raw);
  if (!result.success) {
    throw new SystemError(
      SystemErrorCode.DataIntegrityError,
      `Stored ${describe} has an unexpected shape`,
    );
  }
  return result.data;
}
