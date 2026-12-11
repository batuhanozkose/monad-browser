import test from "node:test";
import assert from "node:assert/strict";
import { recoverLocator } from "../dist/locator-recovery.js";

test("recoverLocator: blocks benign->destructive match, conflicting labels, localized destructive, wrong origin/frame (#26)", () => {
  // Reproducer from review: benign saved control ("View") must NEVER match destructive candidate ("Delete") even with same id
  const repro = recoverLocator(
    { id: "a", label: "View" },
    [{ id: "a", label: "Delete", selector: "#a" }],
    { expectedOrigin: "https://app.example", currentOrigin: "https://app.example" },
  );
  assert.equal(repro.recovered, false);
  assert.equal(repro.reason, "destructive_candidate_blocked");

  // Conflicting non-destructive label also fails closed even when id matches
  const conflict = recoverLocator(
    { id: "a", label: "View Details" },
    [{ id: "a", label: "Cancel", selector: "#a" }],
    { expectedOrigin: "https://app.example", currentOrigin: "https://app.example" },
  );
  assert.equal(conflict.recovered, false);
  assert.equal(conflict.reason, "conflicting_semantics");

  // Turkish localized destructive action ("Sil", "Öde") blocked
  const trDestructive = recoverLocator(
    { id: "btn1", label: "Devam" },
    [{ id: "btn1", label: "Öde", selector: "#btn1" }],
    { expectedOrigin: "https://app.example", currentOrigin: "https://app.example" },
  );
  assert.equal(trDestructive.recovered, false);

  // Frame mismatch blocked
  const badFrame = recoverLocator(
    { role: "button", label: "Export CSV", testId: "export-btn" },
    [{ selector: "button.new", role: "button", label: "Export CSV", testId: "export-btn" }],
    { expectedOrigin: "https://app.example", currentOrigin: "https://app.example", expectedFrame: "main", currentFrame: "child" },
  );
  assert.equal(badFrame.recovered, false);
  assert.equal(badFrame.reason, "frame_mismatch");

  // Valid unambiguous benign recovery succeeds
  const ok = recoverLocator(
    { role: "button", label: "Export CSV", testId: "export-btn", landmark: "main" },
    [
      { selector: "button.new-class-1", role: "button", label: "Export CSV", testId: "export-btn", landmark: "main" },
      { selector: "button.other", role: "button", label: "Cancel", landmark: "main" },
    ],
    { expectedOrigin: "https://app.example", currentOrigin: "https://app.example" },
  );
  assert.equal(ok.recovered, true);
  assert.equal(ok.candidate?.selector, "button.new-class-1");
});
