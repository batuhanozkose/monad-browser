// Structured error codes for deterministic agent recovery.
export type ActionErrorCode =
  | "not_editable"
  | "read_only"
  | "disabled"
  | "not_checkable"
  | "option_not_found"
  | "ambiguous"
  | "not_multiple"
  | "malformed_value"
  | "stale_ref"
  | "covered"
  | "domain_blocked"
  | "page_wedged"
  | "auth_expired"
  | "user_tab_protected"
  | "not_found";

export class ActionError extends Error {
  constructor(public readonly code: ActionErrorCode, message: string) {
    super(message);
    this.name = "ActionError";
  }
}
