import test from "node:test";
import assert from "node:assert/strict";
import { recoverLocator } from "../dist/locator-recovery.js";

test("recoverLocator: recovers unambiguous match, blocks wrong origin, ambiguity, and destructive actions (#26)", () => {
  const fp = { role: "button", label: "Export CSV", testId: "export-btn", landmark: "main" };
  const candidates = [
    { selector: "button.new-class-1", role: "button", label: "Export CSV", testId: "export-btn", landmark: "main" },
    { selector: "button.other", role: "button", label: "Cancel", landmark: "main" },
  ];

  const ok = recoverLocator(fp, candidates, { expectedOrigin: "https://app.example", currentOrigin: "https://app.example" });
  assert.equal(ok.recovered, true);
  assert.equal(ok.candidate?.selector, "button.new-class-1");

  const wrongOrigin = recoverLocator(fp, candidates, { expectedOrigin: "https://app.example", currentOrigin: "https://evil.example" });
  assert.equal(wrongOrigin.recovered, false);
  assert.equal(wrongOrigin.reason, "origin_mismatch");

  const destructive = recoverLocator(
    { role: "button", label: "Delete Account", testId: "del-acct" },
    [{ selector: "#del", role: "button", label: "Delete Account", testId: "del-acct" }],
    { expectedOrigin: "https://app.example", currentOrigin: "https://app.example" },
  );
  assert.equal(destructive.recovered, false);
  assert.equal(destructive.reason, "destructive_blocked");

  const ambiguous = recoverLocator(
    { role: "button", label: "Save" },
    [
      { selector: "#s1", role: "button", label: "Save" },
      { selector: "#s2", role: "button", label: "Save" },
    ],
    { expectedOrigin: "https://app.example", currentOrigin: "https://app.example" },
  );
  assert.equal(ambiguous.recovered, false);
  assert.equal(ambiguous.reason, "ambiguous");
});
