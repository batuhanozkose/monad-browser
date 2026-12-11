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

export type ActionErrorStage = "pre_dispatch" | "post_dispatch";

export class ActionError extends Error {
  public readonly stage?: ActionErrorStage;
  constructor(public readonly code: ActionErrorCode, message: string, opts?: { stage?: ActionErrorStage }) {
    super(message);
    this.name = "ActionError";
    this.stage = opts?.stage;
  }
}
