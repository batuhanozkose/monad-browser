// Zero-install declarative browser smoke-test & CI assertion runner (`mb assert`).
// Supports single-page inline CLI assertions and multi-step JSON spec files with
// Auth Vault integration, screenshot-on-fail, JSON reports, and JUnit XML export.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { loginWithVault } from "./auth.js";
import type { Browser } from "./browser.js";
import { matchGlob } from "./diff.js";
import { redactFlightText, redactFlightUrl } from "./flight-recorder.js";
import { normalizeUrl } from "./read.js";

export type CountExpectation = number | string;

export type AssertChecks = {
  status?: number;
  urlMatches?: string;
  titleContains?: string;
  titleEquals?: string;
  visible?: string | string[];
  hidden?: string | string[];
  textContains?: string | string[];
  textNotContains?: string | string[];
  count?: Record<string, CountExpectation>;
  noConsoleErrors?: boolean;
  noFailedRequests?: boolean;
  maxMs?: number;
};

export type AssertStep =
  | { open: string; name?: string }
  | { click: string; name?: string }
  | { fill: { target: string; value: string; submit?: boolean }; name?: string }
  | { type: string; name?: string }
  | { press: string; name?: string }
  | { select: { target: string; value: string }; name?: string }
  | { wait: { ms?: number; selector?: string; text?: string; url?: string; idle?: boolean; timeoutMs?: number }; name?: string }
  | { eval: string; name?: string }
  | { assert: AssertChecks; name?: string };

export type AssertSpec = {
  name: string;
  baseUrl?: string;
  auth?: string;
  timeoutMs?: number;
  steps: AssertStep[];
};

export type AssertCheckResult = {
  name: string;
  passed: boolean;
  expected: string;
  actual: string;
  message?: string;
};

export type AssertStepResult = {
  index: number;
  action: string;
  name: string;
  passed: boolean;
  ms: number;
  checks?: AssertCheckResult[];
  error?: string;
  screenshotPath?: string;
};

export type AssertRunResult = {
  name: string;
  passed: boolean;
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  durationMs: number;
  url: string;
  steps: AssertStepResult[];
  screenshotPath?: string;
};

function toArray<T>(v: T | T[] | undefined): T[] {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

/** Parse `--count 'css=N'` or `'css>=2'` CLI syntax into `{ selector, expected }`. */
export function parseCountFlag(raw: string): { selector: string; expected: CountExpectation } {
  const m = /^(.*?)\s*(>=|<=|!=|==|=|>|<)\s*(\d+)\s*$/.exec(raw.trim());
  if (!m || !m[1].trim()) {
    throw new Error(`invalid --count spec "${raw}" (expected e.g. ".card=3" or ".item>=1")`);
  }
  const selector = m[1].trim();
  const op = m[2];
  const n = Number(m[3]);
  return { selector, expected: op === "=" || op === "==" ? n : `${op} ${n}` };
}

/** Evaluate a numeric count against an exact number or comparator string (`>= 2`, `< 5`, `!= 0`, `== 3`). */
export function compareCount(actual: number, expected: CountExpectation): { ok: boolean; label: string } {
  if (typeof expected === "number") {
    return { ok: actual === expected, label: `== ${expected}` };
  }
  const m = /^(>=|<=|!=|==|=|>|<)?\s*(\d+)$/.exec(expected.trim());
  if (!m) throw new Error(`invalid count expectation "${expected}"`);
  const op = m[1] || "==";
  const n = Number(m[2]);
  const ok = op === ">=" ? actual >= n
    : op === "<=" ? actual <= n
    : op === ">" ? actual > n
    : op === "<" ? actual < n
    : op === "!=" ? actual !== n
    : actual === n;
  return { ok, label: `${op === "=" ? "==" : op} ${n}` };
}

export function loadAssertSpec(filePath: string): AssertSpec {
  const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<AssertSpec>;
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.steps) || !raw.steps.length) {
    throw new Error(`invalid assert spec "${filePath}" (expected JSON object with non-empty "steps" array)`);
  }
  return {
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : filePath,
    baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl : undefined,
    auth: typeof raw.auth === "string" ? raw.auth : undefined,
    timeoutMs: typeof raw.timeoutMs === "number" ? raw.timeoutMs : undefined,
    steps: raw.steps as AssertStep[],
  };
}

function resolveStepUrl(target: string, baseUrl?: string): string {
  if (/^([a-z][a-z0-9+.-]*:\/\/|data:|file:|about:)/i.test(target)) return target;
  if (baseUrl) return new URL(target, normalizeUrl(baseUrl)).href;
  return normalizeUrl(target);
}

async function isSelectorVisible(browser: Browser, selector: string): Promise<boolean> {
  const ok = await browser.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  })()`);
  return Boolean(ok);
}

async function countSelector(browser: Browser, selector: string): Promise<number> {
  const n = await browser.evaluate(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
  return typeof n === "number" ? n : 0;
}

async function evaluateChecks(
  browser: Browser,
  checks: AssertChecks,
  ctx: { lastNavMs: number; consoleStartIdx: number },
): Promise<AssertCheckResult[]> {
  const results: AssertCheckResult[] = [];
  const info = await browser.info();
  const requests = browser.networkRequests();
  const mainDoc = [...requests].reverse().find((r) => r.type === "Document");

  if (checks.status !== undefined) {
    const actualStatus = mainDoc?.status;
    results.push({
      name: `status == ${checks.status}`,
      passed: actualStatus === checks.status,
      expected: String(checks.status),
      actual: actualStatus !== undefined ? String(actualStatus) : "(none)",
      ...(actualStatus !== checks.status ? { message: `expected HTTP ${checks.status}, got ${actualStatus ?? "none"}` } : {}),
    });
  }

  if (checks.urlMatches !== undefined) {
    const ok = matchGlob(info.url, checks.urlMatches);
    const safeUrl = redactFlightUrl(info.url);
    results.push({
      name: `url matches ${checks.urlMatches}`,
      passed: ok,
      expected: checks.urlMatches,
      actual: safeUrl,
      ...(!ok ? { message: `URL "${safeUrl}" did not match "${checks.urlMatches}"` } : {}),
    });
  }

  if (checks.titleEquals !== undefined) {
    const ok = info.title === checks.titleEquals;
    results.push({
      name: `title == "${checks.titleEquals}"`,
      passed: ok,
      expected: checks.titleEquals,
      actual: info.title,
      ...(!ok ? { message: `expected title "${checks.titleEquals}", got "${info.title}"` } : {}),
    });
  }

  if (checks.titleContains !== undefined) {
    const ok = info.title.includes(checks.titleContains);
    results.push({
      name: `title contains "${checks.titleContains}"`,
      passed: ok,
      expected: checks.titleContains,
      actual: info.title,
      ...(!ok ? { message: `title "${info.title}" does not contain "${checks.titleContains}"` } : {}),
    });
  }

  for (const sel of toArray(checks.visible)) {
    const vis = await isSelectorVisible(browser, sel);
    results.push({
      name: `visible ${sel}`,
      passed: vis,
      expected: "visible",
      actual: vis ? "visible" : "not visible",
      ...(!vis ? { message: `selector "${sel}" is not visible` } : {}),
    });
  }

  for (const sel of toArray(checks.hidden)) {
    const vis = await isSelectorVisible(browser, sel);
    results.push({
      name: `hidden ${sel}`,
      passed: !vis,
      expected: "hidden",
      actual: vis ? "visible" : "hidden",
      ...(vis ? { message: `selector "${sel}" is visible (expected hidden)` } : {}),
    });
  }

  const wantContains = toArray(checks.textContains);
  const wantNotContains = toArray(checks.textNotContains);
  if (wantContains.length || wantNotContains.length) {
    const bodyText = String(await browser.evaluate("document.body ? document.body.innerText : ''") ?? "");
    for (const needle of wantContains) {
      const ok = bodyText.includes(needle);
      results.push({
        name: `text contains "${needle}"`,
        passed: ok,
        expected: `contains "${needle}"`,
        actual: ok ? "found" : "not found",
        ...(!ok ? { message: `page text does not contain "${needle}"` } : {}),
      });
    }
    for (const needle of wantNotContains) {
      const ok = !bodyText.includes(needle);
      results.push({
        name: `text not-contains "${needle}"`,
        passed: ok,
        expected: `not contains "${needle}"`,
        actual: ok ? "absent" : "present",
        ...(!ok ? { message: `page text unexpectedly contains "${needle}"` } : {}),
      });
    }
  }

  if (checks.count) {
    for (const [sel, expected] of Object.entries(checks.count)) {
      const actual = await countSelector(browser, sel);
      const cmp = compareCount(actual, expected);
      results.push({
        name: `count(${sel}) ${cmp.label}`,
        passed: cmp.ok,
        expected: cmp.label,
        actual: String(actual),
        ...(!cmp.ok ? { message: `expected count(${sel}) ${cmp.label}, got ${actual}` } : {}),
      });
    }
  }

  if (checks.noConsoleErrors) {
    const errs = browser.console.slice(ctx.consoleStartIdx).filter((m) => m.startsWith("error:") || m.startsWith("exception:"));
    results.push({
      name: "no console errors",
      passed: errs.length === 0,
      expected: "0 errors",
      actual: `${errs.length} error(s)`,
      ...(errs.length ? { message: errs.slice(0, 3).map((e) => redactFlightText(e)).join(" | ") } : {}),
    });
  }

  if (checks.noFailedRequests) {
    const failed = requests.filter((r) => !!r.failed || (typeof r.status === "number" && r.status >= 400));
    results.push({
      name: "no failed requests",
      passed: failed.length === 0,
      expected: "0 failed requests",
      actual: `${failed.length} failed`,
      ...(failed.length ? { message: failed.slice(0, 3).map((r) => `${r.status ?? r.failed} ${redactFlightUrl(r.url, 120)}`).join(" | ") } : {}),
    });
  }

  if (checks.maxMs !== undefined) {
    const ok = ctx.lastNavMs <= checks.maxMs;
    results.push({
      name: `duration <= ${checks.maxMs}ms`,
      passed: ok,
      expected: `<= ${checks.maxMs}ms`,
      actual: `${ctx.lastNavMs}ms`,
      ...(!ok ? { message: `navigation took ${ctx.lastNavMs}ms (limit ${checks.maxMs}ms)` } : {}),
    });
  }

  return results;
}

/** Execute a declarative AssertSpec against a Browser instance and collect structured results. */
export async function runAssertSpec(
  browser: Browser,
  spec: AssertSpec,
  opts: { baseUrl?: string; auth?: string; screenshotOnFail?: string; cwd?: string } = {},
): Promise<AssertRunResult> {
  const startedAt = Date.now();
  const baseUrl = opts.baseUrl ?? spec.baseUrl;
  const authName = opts.auth ?? spec.auth;
  const cwd = opts.cwd ?? process.cwd();
  const prevTimeout = browser.actionTimeout;
  if (spec.timeoutMs) browser.actionTimeout = spec.timeoutMs;

  const stepResults: AssertStepResult[] = [];
  let totalChecks = 0;
  let passedChecks = 0;
  let failedChecks = 0;
  let lastNavMs = 0;
  let consoleStartIdx = browser.console.length;
  let failureShot: string | undefined;

  const captureFailShot = async (): Promise<string | undefined> => {
    if (!opts.screenshotOnFail || failureShot) return failureShot;
    const out = resolve(cwd, opts.screenshotOnFail);
    mkdirSync(dirname(out), { recursive: true });
    const buf = await browser.screenshot({ format: "png" }).catch(() => null);
    if (buf) {
      writeFileSync(out, buf);
      failureShot = out;
    }
    return failureShot;
  };

  const runWaitStep = async (w: { ms?: number; selector?: string; text?: string; url?: string; idle?: boolean; timeoutMs?: number }) => {
    const timeout = w.timeoutMs ?? spec.timeoutMs ?? 10_000;
    const deadline = Date.now() + timeout;
    if (w.ms !== undefined && w.ms > 0) await new Promise((r) => setTimeout(r, w.ms));
    if (w.idle) {
      const ok = await browser.networkIdle(400, Math.max(200, deadline - Date.now()));
      if (!ok) throw new Error(`wait idle timed out after ${timeout}ms`);
    }
    if (w.selector) {
      while (Date.now() < deadline) {
        if (await isSelectorVisible(browser, w.selector).catch(() => false)) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      if (!(await isSelectorVisible(browser, w.selector).catch(() => false))) {
        throw new Error(`wait selector "${w.selector}" timed out after ${timeout}ms`);
      }
    }
    if (w.text) {
      while (Date.now() < deadline) {
        const hit = await browser.evaluate(`document.body ? document.body.innerText.includes(${JSON.stringify(w.text)}) : false`).catch(() => false);
        if (hit) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      const hit = await browser.evaluate(`document.body ? document.body.innerText.includes(${JSON.stringify(w.text)}) : false`).catch(() => false);
      if (!hit) throw new Error(`wait text "${w.text}" timed out after ${timeout}ms`);
    }
    if (w.url) {
      while (Date.now() < deadline) {
        const info = await browser.info().catch(() => ({ url: "" }));
        if (matchGlob(info.url, w.url)) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      const info = await browser.info().catch(() => ({ url: "" }));
      if (!matchGlob(info.url, w.url)) throw new Error(`wait url "${w.url}" timed out after ${timeout}ms (at ${redactFlightUrl(info.url)})`);
    }
  };

  try {
    if (authName) {
      await loginWithVault(browser, authName, { timeoutMs: spec.timeoutMs ?? 15_000 });
    }

    for (let i = 0; i < spec.steps.length; i++) {
      const step = spec.steps[i];
      const t0 = Date.now();
      const action = Object.keys(step).find((k) => k !== "name") ?? "step";
      const label = step.name ?? `${action} #${i + 1}`;
      try {
        if ("open" in step) {
          browser.clearNetwork();
          consoleStartIdx = browser.console.length;
          await browser.goto(resolveStepUrl(step.open, baseUrl));
          lastNavMs = Date.now() - t0;
          stepResults.push({ index: i, action: "open", name: label, passed: true, ms: lastNavMs });
        } else if ("click" in step) {
          await browser.click(step.click);
          stepResults.push({ index: i, action: "click", name: label, passed: true, ms: Date.now() - t0 });
        } else if ("fill" in step) {
          await browser.fill(step.fill.target, step.fill.value);
          if (step.fill.submit) await browser.press("Enter");
          stepResults.push({ index: i, action: "fill", name: label, passed: true, ms: Date.now() - t0 });
        } else if ("type" in step) {
          await browser.type(step.type);
          stepResults.push({ index: i, action: "type", name: label, passed: true, ms: Date.now() - t0 });
        } else if ("press" in step) {
          await browser.press(step.press);
          stepResults.push({ index: i, action: "press", name: label, passed: true, ms: Date.now() - t0 });
        } else if ("select" in step) {
          await browser.select(step.select.target, [step.select.value]);
          stepResults.push({ index: i, action: "select", name: label, passed: true, ms: Date.now() - t0 });
        } else if ("wait" in step) {
          await runWaitStep(step.wait);
          stepResults.push({ index: i, action: "wait", name: label, passed: true, ms: Date.now() - t0 });
        } else if ("eval" in step) {
          await browser.evaluate(step.eval);
          stepResults.push({ index: i, action: "eval", name: label, passed: true, ms: Date.now() - t0 });
        } else if ("assert" in step) {
          const checks = await evaluateChecks(browser, step.assert, { lastNavMs, consoleStartIdx });
          totalChecks += checks.length;
          const stepFailed = checks.filter((c) => !c.passed);
          passedChecks += checks.length - stepFailed.length;
          failedChecks += stepFailed.length;
          const shot = stepFailed.length ? await captureFailShot() : undefined;
          stepResults.push({
            index: i,
            action: "assert",
            name: label,
            passed: stepFailed.length === 0,
            ms: Date.now() - t0,
            checks,
            ...(shot ? { screenshotPath: shot } : {}),
          });
        } else {
          throw new Error(`unknown assert step at index ${i}`);
        }
      } catch (e: any) {
        totalChecks++;
        failedChecks++;
        const shot = await captureFailShot();
        stepResults.push({
          index: i,
          action,
          name: label,
          passed: false,
          ms: Date.now() - t0,
          error: e?.message ?? String(e),
          ...(shot ? { screenshotPath: shot } : {}),
        });
        break;
      }
    }
  } finally {
    browser.actionTimeout = prevTimeout;
  }

  const finalInfo = await browser.info().catch(() => ({ url: "" }));
  return {
    name: spec.name,
    passed: failedChecks === 0 && stepResults.every((s) => s.passed),
    totalChecks,
    passedChecks,
    failedChecks,
    durationMs: Date.now() - startedAt,
    url: redactFlightUrl(finalInfo.url || ""),
    steps: stepResults,
    ...(failureShot ? { screenshotPath: failureShot } : {}),
  };
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Serialize an AssertRunResult into standard CI-compatible JUnit XML (zero dependencies). */
export function formatJunitXml(result: AssertRunResult): string {
  const cases: { classname: string; name: string; time: number; failure?: string }[] = [];
  for (const step of result.steps) {
    if (step.checks?.length) {
      for (const c of step.checks) {
        cases.push({
          classname: result.name,
          name: `${step.name}: ${c.name}`,
          time: step.ms / 1000 / step.checks.length,
          ...(c.passed ? {} : { failure: c.message ?? `expected ${c.expected}, got ${c.actual}` }),
        });
      }
    } else {
      cases.push({
        classname: result.name,
        name: step.name,
        time: step.ms / 1000,
        ...(step.passed ? {} : { failure: step.error ?? "step failed" }),
      });
    }
  }
  const failures = cases.filter((c) => c.failure !== undefined).length;
  const totalTime = (result.durationMs / 1000).toFixed(3);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites tests="${cases.length}" failures="${failures}" time="${totalTime}">`,
    `  <testsuite name="${escapeXml(result.name)}" tests="${cases.length}" failures="${failures}" time="${totalTime}">`,
  ];
  for (const tc of cases) {
    const attrs = `classname="${escapeXml(tc.classname)}" name="${escapeXml(tc.name)}" time="${tc.time.toFixed(3)}"`;
    if (tc.failure !== undefined) {
      lines.push(`    <testcase ${attrs}>`);
      lines.push(`      <failure message="${escapeXml(tc.failure)}">${escapeXml(tc.failure)}</failure>`);
      lines.push("    </testcase>");
    } else {
      lines.push(`    <testcase ${attrs}/>`);
    }
  }
  lines.push("  </testsuite>", "</testsuites>", "");
  return lines.join("\n");
}

export function writeJunitXml(filePath: string, result: AssertRunResult): string {
  const out = resolve(filePath);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, formatJunitXml(result), "utf8");
  return out;
}

export function formatAssertText(result: AssertRunResult): string {
  const tag = result.passed ? "PASS" : "FAIL";
  const lines: string[] = [
    `${tag}  ${result.name} (${result.passedChecks}/${result.totalChecks} checks passed, ${result.durationMs}ms)`,
  ];
  if (result.url) lines.push(`url:   ${result.url}`);
  for (const step of result.steps) {
    if (step.checks?.length) {
      for (const c of step.checks) {
        lines.push(`  ${c.passed ? "pass" : "FAIL"}  ${c.name}${c.passed ? "" : ` — ${c.message ?? `expected ${c.expected}, got ${c.actual}`}`}`);
      }
    } else {
      lines.push(`  ${step.passed ? "pass" : "FAIL"}  ${step.action}: ${step.name} (${step.ms}ms)${step.error ? ` — ${step.error}` : ""}`);
    }
  }
  if (result.screenshotPath) lines.push(`screenshot: ${result.screenshotPath}`);
  return lines.join("\n");
}
