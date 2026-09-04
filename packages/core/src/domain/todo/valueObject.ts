import { BusinessRuleError } from "@repo/core/domain/error";
import { TodoErrorCode } from "./errorCode";

declare const todoIdBrand: unique symbol;
declare const todoTitleBrand: unique symbol;

export type TodoId = string & { readonly [todoIdBrand]: true };

// Domain treats the id as an opaque, non-empty string. The choice of id
// format (UUIDv7 in this template) is owned by `IdGenerator` and verified
// by storage adapters on rehydration — keeping the regex out of the
// domain lets the generator be swapped (ULID, KSUID, etc.) without
// touching value-object code.
export const TodoId = {
  create: (id: string): TodoId => {
    const trimmed = id.trim();
    if (trimmed.length === 0) {
      throw new BusinessRuleError(TodoErrorCode.InvalidId, "Invalid todo id");
    }
    return trimmed as TodoId;
  },
};

export type TodoTitle = string & { readonly [todoTitleBrand]: true };

const TODO_TITLE_MAX_LENGTH = 140;

export const TodoTitle = {
  /**
   * The business upper bound. Transport schemas reuse it so the shape
   * check at the boundary and the invariant here cannot drift apart.
   */
  maxLength: TODO_TITLE_MAX_LENGTH,
  create: (raw: string): TodoTitle => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      throw new BusinessRuleError(
        TodoErrorCode.TitleEmpty,
        "Todo title cannot be empty",
      );
    }
    if (trimmed.length > TODO_TITLE_MAX_LENGTH) {
      throw new BusinessRuleError(
        TodoErrorCode.TitleTooLong,
        `Todo title exceeds maximum length (${TODO_TITLE_MAX_LENGTH})`,
      );
    }
    return trimmed as TodoTitle;
  },
};

/**
 * The single source for the status literals. Every schema that carries a
 * status on the wire or at rest (`z.enum(TODO_STATUSES)`) and every type
 * that names it (`TodoStatus`) derives from this tuple.
 */
export const TODO_STATUSES = ["active", "completed"] as const;

export type TodoStatus = (typeof TODO_STATUSES)[number];

export const TodoStatus = {
  create: (raw: string): TodoStatus => {
    if (!(TODO_STATUSES as readonly string[]).includes(raw)) {
      throw new BusinessRuleError(
        TodoErrorCode.InvalidStatus,
        `Invalid todo status: ${raw}`,
      );
    }
    return raw as TodoStatus;
  },
};
