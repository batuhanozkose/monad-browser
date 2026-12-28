// Zero-dependency live web page auditor (`mb audit`): A11y + Security + SEO + Performance.
// Collects DOM, Accessibility tree, response headers, cookies, console & timing metrics in
// one CDP pass, redacts sensitive URLs/cookies, computes 0-100 scores, and gates CI runs.
import type { Browser } from "./browser.js";
import { redactFlightText, redactFlightUrl } from "./flight-recorder.js";
import { normalizeUrl } from "./read.js";

export type AuditCategory = "a11y" | "security" | "seo" | "perf";
export type AuditSeverity = "error" | "warn" | "info";

export const ALL_AUDIT_CATEGORIES: AuditCategory[] = ["a11y", "security", "seo", "perf"];

export type AuditFinding = {
  id: string;
  category: AuditCategory;
  severity: AuditSeverity;
  title: string;
  detail: string;
  count?: number;
  samples?: string[];
};

export type AuditCookieMeta = {
  name: string;
  domain?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
};

export type AuditRequestMeta = {
  url: string;
  method: string;
  type?: string;
  status?: number;
  size?: number;
  failed?: string;
};

export type AuditDomSnapshot = {
  url: string;
  title: string;
  htmlLang: string;
  metaDescription: string;
  canonical: string;
  viewport: string;
  ogTitle: string;
  ogDescription: string;
  h1Texts: string[];
  headingLevels: number[];
  domNodeCount: number;
  missingImgAlt: string[];
  unlabeledControls: string[];
  duplicateIds: string[];
  ariaHiddenFocusables: string[];
  unsafeBlankLinks: string[];
  invalidJsonLdCount: number;
  ttfbMs: number | null;
  domContentLoadedMs: number | null;
  loadMs: number | null;
  cls: number | null;
  lcpMs: number | null;
};

export type AuditRawData = {
  url: string;
  status?: number;
  headers: Record<string, string>;
  cookies: AuditCookieMeta[];
  requests: AuditRequestMeta[];
  consoleErrors: string[];
  axMissingNameCount: number;
  dom: AuditDomSnapshot;
  collectedMs: number;
};

export type AuditCategoryScore = {
  score: number;
  errors: number;
  warnings: number;
  infos: number;
};

export type AuditReport = {
  url: string;
  auditedAt: string;
  status?: number;
  score: number;
  grade: "A" | "B" | "C" | "D" | "F";
  categories: Partial<Record<AuditCategory, AuditCategoryScore>>;
  findings: AuditFinding[];
  metrics: {
    domNodes: number;
    requests: number;
    failedRequests: number;
    transferBytes: number;
    consoleErrors: number;
    ttfbMs: number | null;
    domContentLoadedMs: number | null;
    loadMs: number | null;
    cls: number | null;
    lcpMs: number | null;
    collectedMs: number;
  };
};

export type AuditOptions = {
  url?: string;
  only?: AuditCategory[];
  failUnder?: number;
  failOn?: "error" | "warn";
  timeoutMs?: number;
  headers?: Record<string, string>;
  cookies?: any[];
  origins?: any[];
};

const CATEGORY_WEIGHTS: Record<AuditCategory, number> = {
  a11y: 30,
  security: 30,
  seo: 20,
  perf: 20,
};

export function parseAuditCategories(raw?: string): AuditCategory[] {
  if (!raw || !raw.trim()) return [...ALL_AUDIT_CATEGORIES];
  const parts = raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const out: AuditCategory[] = [];
  for (const p of parts) {
    if (p !== "a11y" && p !== "security" && p !== "seo" && p !== "perf") {
      throw new Error(`unknown audit category "${p}" (expected: a11y, security, seo, perf)`);
    }
    if (!out.includes(p)) out.push(p);
  }
  return out.length ? out : [...ALL_AUDIT_CATEGORIES];
}

function getHeader(headers: Record<string, string>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function letterGrade(score: number): "A" | "B" | "C" | "D" | "F" {
  if (score >= 90) return "A";
  if (score >= 80) return "B";
  if (score >= 70) return "C";
  if (score >= 60) return "D";
  return "F";
}

function penaltyFor(severity: AuditSeverity): number {
  if (severity === "error") return 15;
  if (severity === "warn") return 6;
  return 1;
}

/** Pure, deterministic rule engine turning collected CDP/DOM telemetry into a scored AuditReport. */
export function evaluateAuditData(raw: AuditRawData, opts: { only?: AuditCategory[] } = {}): AuditReport {
  const enabled = new Set<AuditCategory>(opts.only?.length ? opts.only : ALL_AUDIT_CATEGORIES);
  const findings: AuditFinding[] = [];
  const add = (f: AuditFinding) => {
    if (enabled.has(f.category)) findings.push(f);
  };

  const safeUrl = redactFlightUrl(raw.url || raw.dom.url || "");
  let isHttps = false;
  try { isHttps = new URL(raw.url || raw.dom.url).protocol === "https:"; } catch { /* ignore */ }
  const d = raw.dom;

  // ---- 1. Accessibility (a11y) ---------------------------------------------------------------
  if (enabled.has("a11y")) {
    if (!d.htmlLang.trim()) {
      add({ id: "a11y-html-lang", category: "a11y", severity: "warn", title: "Missing <html lang>", detail: "Document root <html> has no lang attribute for screen readers." });
    }
    if (d.missingImgAlt.length > 0) {
      add({
        id: "a11y-img-alt",
        category: "a11y",
        severity: "error",
        title: "Images missing alt attribute",
        detail: `${d.missingImgAlt.length} <img> element(s) lack an alt attribute.`,
        count: d.missingImgAlt.length,
        samples: d.missingImgAlt.slice(0, 5).map((s) => redactFlightUrl(s, 120)),
      });
    }
    const unlabeledCount = Math.max(d.unlabeledControls.length, raw.axMissingNameCount);
    if (unlabeledCount > 0) {
      add({
        id: "a11y-control-name",
        category: "a11y",
        severity: "error",
        title: "Interactive controls without accessible name",
        detail: `${unlabeledCount} button/link/input control(s) have no accessible name.`,
        count: unlabeledCount,
        samples: d.unlabeledControls.slice(0, 5),
      });
    }
    if (d.duplicateIds.length > 0) {
      add({
        id: "a11y-duplicate-id",
        category: "a11y",
        severity: "error",
        title: "Duplicate DOM id attributes",
        detail: `${d.duplicateIds.length} duplicate id value(s) can break aria-labelledby and label associations.`,
        count: d.duplicateIds.length,
        samples: d.duplicateIds.slice(0, 5),
      });
    }
    if (d.ariaHiddenFocusables.length > 0) {
      add({
        id: "a11y-aria-hidden-focusable",
        category: "a11y",
        severity: "error",
        title: "Focusable elements inside aria-hidden='true'",
        detail: `${d.ariaHiddenFocusables.length} focusable element(s) sit inside an aria-hidden subtree.`,
        count: d.ariaHiddenFocusables.length,
        samples: d.ariaHiddenFocusables.slice(0, 5),
      });
    }
    if (d.headingLevels.length > 0) {
      let skipped = false;
      for (let i = 1; i < d.headingLevels.length; i++) {
        if (d.headingLevels[i] > d.headingLevels[i - 1] + 1) { skipped = true; break; }
      }
      if (skipped) {
        add({
          id: "a11y-heading-order",
          category: "a11y",
          severity: "warn",
          title: "Heading hierarchy skips levels",
          detail: `Headings jump levels (${d.headingLevels.slice(0, 12).map((n) => `h${n}`).join(" -> ")}).`,
        });
      }
    }
    if (d.viewport && (/user-scalable\s*=\s*(no|0)/i.test(d.viewport) || /maximum-scale\s*=\s*1(?:\.0+)?(?:\D|$)/i.test(d.viewport))) {
      add({
        id: "a11y-viewport-zoom",
        category: "a11y",
        severity: "warn",
        title: "Viewport restricts pinch-to-zoom",
        detail: `meta[name=viewport] disables or caps scaling ("${d.viewport}").`,
      });
    }
  }

  // ---- 2. Security ---------------------------------------------------------------------------
  if (enabled.has("security")) {
    const hasHttpHeaders = Object.keys(raw.headers).length > 0;
    if (hasHttpHeaders) {
      const csp = getHeader(raw.headers, "content-security-policy");
      const hsts = getHeader(raw.headers, "strict-transport-security");
      const xcto = getHeader(raw.headers, "x-content-type-options");
      const xfo = getHeader(raw.headers, "x-frame-options");
      const refPol = getHeader(raw.headers, "referrer-policy");

      if (!csp) {
        add({ id: "sec-csp", category: "security", severity: "warn", title: "Missing Content-Security-Policy", detail: "No Content-Security-Policy header on the main document." });
      }
      if (isHttps && !hsts) {
        add({ id: "sec-hsts", category: "security", severity: "warn", title: "Missing Strict-Transport-Security", detail: "HTTPS response does not set an HSTS header." });
      }
      if (!xcto || !/nosniff/i.test(xcto)) {
        add({ id: "sec-xcto", category: "security", severity: "warn", title: "Missing X-Content-Type-Options: nosniff", detail: "MIME sniffing protection header is missing or not set to nosniff." });
      }
      const hasFrameAncestors = !!csp && /frame-ancestors\b/i.test(csp);
      if (!xfo && !hasFrameAncestors) {
        add({ id: "sec-clickjacking", category: "security", severity: "warn", title: "Missing clickjacking protection", detail: "Neither X-Frame-Options nor CSP frame-ancestors is configured." });
      }
      if (!refPol) {
        add({ id: "sec-referrer-policy", category: "security", severity: "info", title: "Missing Referrer-Policy", detail: "Consider setting Referrer-Policy (e.g. strict-origin-when-cross-origin)." });
      }
    }

    if (isHttps) {
      const mixed = raw.requests.filter((r) => r.url.startsWith("http://"));
      if (mixed.length > 0) {
        add({
          id: "sec-mixed-content",
          category: "security",
          severity: "error",
          title: "Mixed HTTP content on HTTPS page",
          detail: `${mixed.length} subresource request(s) use insecure http:// URLs.`,
          count: mixed.length,
          samples: mixed.slice(0, 5).map((r) => redactFlightUrl(r.url, 120)),
        });
      }
    }

    const badCookies: string[] = [];
    for (const c of raw.cookies) {
      const sameSite = String(c.sameSite ?? "").toLowerCase();
      if (sameSite === "none" && !c.secure) {
        badCookies.push(`${c.name} (SameSite=None without Secure)`);
      } else if (isHttps && !c.secure && /(sess|token|auth|sid|jwt|csrf)/i.test(c.name)) {
        badCookies.push(`${c.name} (missing Secure)`);
      } else if (!c.httpOnly && /(sess|token|auth|sid|jwt)/i.test(c.name)) {
        badCookies.push(`${c.name} (missing HttpOnly)`);
      }
    }
    if (badCookies.length > 0) {
      add({
        id: "sec-insecure-cookies",
        category: "security",
        severity: "warn",
        title: "Cookies with weak security flags",
        detail: `${badCookies.length} cookie(s) lack recommended Secure/HttpOnly attributes (values omitted).`,
        count: badCookies.length,
        samples: badCookies.slice(0, 5),
      });
    }

    if (d.unsafeBlankLinks.length > 0) {
      add({
        id: "sec-tabnabbing",
        category: "security",
        severity: "info",
        title: "Links with target='_blank' missing rel='noopener'",
        detail: `${d.unsafeBlankLinks.length} external link(s) open in a new tab without rel="noopener".`,
        count: d.unsafeBlankLinks.length,
        samples: d.unsafeBlankLinks.slice(0, 5).map((s) => redactFlightUrl(s, 120)),
      });
    }
  }

  // ---- 3. SEO & Metadata ---------------------------------------------------------------------
  if (enabled.has("seo")) {
    const titleLen = d.title.trim().length;
    if (!titleLen) {
      add({ id: "seo-title", category: "seo", severity: "error", title: "Missing <title>", detail: "Document has an empty or missing <title> element." });
    } else if (titleLen < 10 || titleLen > 70) {
      add({ id: "seo-title-length", category: "seo", severity: "info", title: "Suboptimal <title> length", detail: `Title is ${titleLen} chars (recommended 10–70 chars).` });
    }
    if (!d.metaDescription.trim()) {
      add({ id: "seo-meta-description", category: "seo", severity: "warn", title: "Missing meta description", detail: 'No <meta name="description"> tag found.' });
    }
    if (!d.viewport.trim()) {
      add({ id: "seo-viewport", category: "seo", severity: "warn", title: "Missing viewport meta tag", detail: 'No <meta name="viewport"> tag found for mobile indexing.' });
    }
    if (d.h1Texts.length === 0) {
      add({ id: "seo-h1", category: "seo", severity: "warn", title: "Missing <h1> heading", detail: "Page has no non-empty <h1> heading." });
    }
    if (!d.canonical.trim()) {
      add({ id: "seo-canonical", category: "seo", severity: "info", title: "Missing canonical link", detail: 'No <link rel="canonical"> found.' });
    }
    if (!d.ogTitle.trim() && !d.ogDescription.trim()) {
      add({ id: "seo-opengraph", category: "seo", severity: "info", title: "Missing OpenGraph metadata", detail: "Neither og:title nor og:description meta tags are set." });
    }
    if (d.invalidJsonLdCount > 0) {
      add({
        id: "seo-jsonld-invalid",
        category: "seo",
        severity: "error",
        title: "Invalid JSON-LD structured data",
        detail: `${d.invalidJsonLdCount} <script type="application/ld+json"> block(s) failed JSON.parse.`,
        count: d.invalidJsonLdCount,
      });
    }
  }

  // ---- 4. Performance & Runtime Health -------------------------------------------------------
  const failedReqs = raw.requests.filter((r) => !!r.failed || (typeof r.status === "number" && r.status >= 400));
  const totalBytes = raw.requests.reduce((acc, r) => acc + (typeof r.size === "number" && r.size > 0 ? r.size : 0), 0);

  if (enabled.has("perf")) {
    if (raw.consoleErrors.length > 0) {
      add({
        id: "perf-console-errors",
        category: "perf",
        severity: "error",
        title: "Runtime console errors / exceptions",
        detail: `${raw.consoleErrors.length} console error(s) or uncaught JS exception(s) occurred.`,
        count: raw.consoleErrors.length,
        samples: raw.consoleErrors.slice(0, 5).map((s) => redactFlightText(s).slice(0, 160)),
      });
    }
    const hardFailed = failedReqs.filter((r) => !!r.failed || (typeof r.status === "number" && r.status >= 500));
    const clientFailed = failedReqs.filter((r) => !r.failed && typeof r.status === "number" && r.status >= 400 && r.status < 500);
    if (hardFailed.length > 0) {
      add({
        id: "perf-failed-requests",
        category: "perf",
        severity: "error",
        title: "Failed or 5xx network requests",
        detail: `${hardFailed.length} request(s) failed or returned HTTP 5xx.`,
        count: hardFailed.length,
        samples: hardFailed.slice(0, 5).map((r) => `${r.status ?? r.failed} ${redactFlightUrl(r.url, 120)}`),
      });
    } else if (clientFailed.length > 0) {
      add({
        id: "perf-4xx-requests",
        category: "perf",
        severity: "warn",
        title: "HTTP 4xx subresource responses",
        detail: `${clientFailed.length} request(s) returned HTTP 4xx.`,
        count: clientFailed.length,
        samples: clientFailed.slice(0, 5).map((r) => `${r.status} ${redactFlightUrl(r.url, 120)}`),
      });
    }
    if (d.domNodeCount > 3000) {
      add({ id: "perf-dom-size", category: "perf", severity: "error", title: "Very large DOM size", detail: `DOM contains ${d.domNodeCount} elements (recommended <= 1500).`, count: d.domNodeCount });
    } else if (d.domNodeCount > 1500) {
      add({ id: "perf-dom-size", category: "perf", severity: "warn", title: "Large DOM size", detail: `DOM contains ${d.domNodeCount} elements (recommended <= 1500).`, count: d.domNodeCount });
    }
    if (d.ttfbMs !== null && d.ttfbMs > 1800) {
      add({ id: "perf-ttfb", category: "perf", severity: "error", title: "Slow TTFB", detail: `Time to First Byte is ${Math.round(d.ttfbMs)} ms (> 1800 ms).` });
    } else if (d.ttfbMs !== null && d.ttfbMs > 800) {
      add({ id: "perf-ttfb", category: "perf", severity: "warn", title: "Elevated TTFB", detail: `Time to First Byte is ${Math.round(d.ttfbMs)} ms (> 800 ms).` });
    }
    if (d.loadMs !== null && d.loadMs > 6000) {
      add({ id: "perf-load", category: "perf", severity: "error", title: "Slow page load", detail: `Load event completed in ${Math.round(d.loadMs)} ms (> 6000 ms).` });
    } else if (d.loadMs !== null && d.loadMs > 3000) {
      add({ id: "perf-load", category: "perf", severity: "warn", title: "Moderate page load time", detail: `Load event completed in ${Math.round(d.loadMs)} ms (> 3000 ms).` });
    }
    if (totalBytes > 5 * 1024 * 1024) {
      add({ id: "perf-transfer-size", category: "perf", severity: "error", title: "Heavy network payload", detail: `Total transferred size is ${(totalBytes / (1024 * 1024)).toFixed(2)} MB (> 5 MB).` });
    } else if (totalBytes > 2 * 1024 * 1024) {
      add({ id: "perf-transfer-size", category: "perf", severity: "warn", title: "Large network payload", detail: `Total transferred size is ${(totalBytes / (1024 * 1024)).toFixed(2)} MB (> 2 MB).` });
    }
    if (d.cls !== null && d.cls > 0.25) {
      add({ id: "perf-cls", category: "perf", severity: "error", title: "High Cumulative Layout Shift (CLS)", detail: `CLS is ${d.cls.toFixed(3)} (> 0.25).` });
    } else if (d.cls !== null && d.cls > 0.1) {
      add({ id: "perf-cls", category: "perf", severity: "warn", title: "Elevated Cumulative Layout Shift (CLS)", detail: `CLS is ${d.cls.toFixed(3)} (> 0.10).` });
    }
  }

  // ---- Scoring -------------------------------------------------------------------------------
  const categories: Partial<Record<AuditCategory, AuditCategoryScore>> = {};
  let weightedSum = 0;
  let totalWeight = 0;
  for (const cat of ALL_AUDIT_CATEGORIES) {
    if (!enabled.has(cat)) continue;
    const catFindings = findings.filter((f) => f.category === cat);
    const errors = catFindings.filter((f) => f.severity === "error").length;
    const warnings = catFindings.filter((f) => f.severity === "warn").length;
    const infos = catFindings.filter((f) => f.severity === "info").length;
    const deduction = catFindings.reduce((sum, f) => sum + penaltyFor(f.severity), 0);
    const score = Math.max(0, 100 - deduction);
    categories[cat] = { score, errors, warnings, infos };
    weightedSum += score * CATEGORY_WEIGHTS[cat];
    totalWeight += CATEGORY_WEIGHTS[cat];
  }

  const overallScore = totalWeight > 0 ? Math.round(weightedSum / totalWeight) : 100;
  return {
    url: safeUrl,
    auditedAt: new Date().toISOString(),
    status: raw.status,
    score: overallScore,
    grade: letterGrade(overallScore),
    categories,
    findings,
    metrics: {
      domNodes: d.domNodeCount,
      requests: raw.requests.length,
      failedRequests: failedReqs.length,
      transferBytes: totalBytes,
      consoleErrors: raw.consoleErrors.length,
      ttfbMs: d.ttfbMs !== null ? Math.round(d.ttfbMs) : null,
      domContentLoadedMs: d.domContentLoadedMs !== null ? Math.round(d.domContentLoadedMs) : null,
      loadMs: d.loadMs !== null ? Math.round(d.loadMs) : null,
      cls: d.cls !== null ? Number(d.cls.toFixed(4)) : null,
      lcpMs: d.lcpMs !== null ? Math.round(d.lcpMs) : null,
      collectedMs: raw.collectedMs,
    },
  };
}

export function auditPassesGate(
  report: AuditReport,
  gate: { failUnder?: number; failOn?: "error" | "warn" } = {},
): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (gate.failUnder !== undefined && report.score < gate.failUnder) {
    reasons.push(`score ${report.score} is below --fail-under ${gate.failUnder}`);
  }
  if (gate.failOn === "error") {
    const errors = report.findings.filter((f) => f.severity === "error").length;
    if (errors > 0) reasons.push(`${errors} error finding(s) matched --fail-on error`);
  } else if (gate.failOn === "warn") {
    const count = report.findings.filter((f) => f.severity === "error" || f.severity === "warn").length;
    if (count > 0) reasons.push(`${count} error/warn finding(s) matched --fail-on warn`);
  }
  return { ok: reasons.length === 0, reasons };
}

const DOM_AUDIT_EXPR = `(() => {
  const txt = (el) => ((el && (el.innerText || el.textContent)) || "").replace(/\\s+/g, " ").trim();
  const meta = (name) => {
    const el = document.querySelector('meta[name="' + name + '" i]');
    return el ? (el.getAttribute("content") || "").trim() : "";
  };
  const metaProp = (prop) => {
    const el = document.querySelector('meta[property="' + prop + '" i]');
    return el ? (el.getAttribute("content") || "").trim() : "";
  };

  const missingImgAlt = [];
  for (const img of document.querySelectorAll("img")) {
    if (img.getAttribute("aria-hidden") === "true" || img.getAttribute("role") === "presentation" || img.getAttribute("role") === "none") continue;
    if (!img.hasAttribute("alt")) missingImgAlt.push(img.getAttribute("src") || "<img without src>");
  }

  const hasLabel = (el) => {
    if ((el.getAttribute("aria-label") || "").trim()) return true;
    const labelledBy = (el.getAttribute("aria-labelledby") || "").trim();
    if (labelledBy && labelledBy.split(/\\s+/).some((id) => { const ref = document.getElementById(id); return ref && txt(ref).length > 0; })) return true;
    if ((el.getAttribute("title") || "").trim()) return true;
    const tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "select" || tag === "textarea") {
      if (el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]')) return true;
      if (el.closest("label") && txt(el.closest("label")).length > 0) return true;
      if (tag === "input" && (el.type === "submit" || el.type === "button" || el.type === "reset") && (el.value || "").trim()) return true;
      return false;
    }
    if (txt(el).length > 0) return true;
    const imgWithAlt = el.querySelector("img[alt]:not([alt=''])");
    if (imgWithAlt) return true;
    return false;
  };

  const unlabeledControls = [];
  for (const el of document.querySelectorAll("button, a[href], input:not([type='hidden']), select, textarea")) {
    if (el.getAttribute("aria-hidden") === "true" || el.hasAttribute("disabled")) continue;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;
    if (!hasLabel(el)) {
      const desc = el.tagName.toLowerCase() + (el.id ? "#" + el.id : el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\\s+/)[0] : "");
      unlabeledControls.push(desc);
    }
  }

  const idCounts = new Map();
  for (const el of document.querySelectorAll("[id]")) {
    const id = el.getAttribute("id");
    if (!id) continue;
    idCounts.set(id, (idCounts.get(id) || 0) + 1);
  }
  const duplicateIds = [...idCounts.entries()].filter(([, n]) => n > 1).map(([id]) => id);

  const ariaHiddenFocusables = [];
  for (const el of document.querySelectorAll('[aria-hidden="true"] a[href], [aria-hidden="true"] button, [aria-hidden="true"] input:not([type="hidden"]), [aria-hidden="true"] [tabindex]:not([tabindex="-1"])')) {
    if (el.hasAttribute("disabled")) continue;
    ariaHiddenFocusables.push(el.tagName.toLowerCase() + (el.id ? "#" + el.id : ""));
  }

  const unsafeBlankLinks = [];
  for (const a of document.querySelectorAll('a[target="_blank"][href]')) {
    const rel = (a.getAttribute("rel") || "").toLowerCase().split(/\\s+/);
    if (!rel.includes("noopener") && !rel.includes("noreferrer")) {
      unsafeBlankLinks.push(a.getAttribute("href") || "");
    }
  }

  let invalidJsonLdCount = 0;
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    try { JSON.parse(s.textContent || ""); } catch { invalidJsonLdCount++; }
  }

  const h1Texts = [...document.querySelectorAll("h1")].map(txt).filter(Boolean);
  const headingLevels = [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")].map((h) => Number(h.tagName.slice(1)));

  let ttfbMs = null;
  let domContentLoadedMs = null;
  let loadMs = null;
  const nav = performance.getEntriesByType && performance.getEntriesByType("navigation")[0];
  if (nav) {
    if (typeof nav.responseStart === "number" && nav.responseStart >= 0) ttfbMs = nav.responseStart - (nav.startTime || 0);
    if (typeof nav.domContentLoadedEventEnd === "number" && nav.domContentLoadedEventEnd > 0) domContentLoadedMs = nav.domContentLoadedEventEnd - (nav.startTime || 0);
    if (typeof nav.loadEventEnd === "number" && nav.loadEventEnd > 0) loadMs = nav.loadEventEnd - (nav.startTime || 0);
  }

  let cls = null;
  try {
    const shifts = performance.getEntriesByType("layout-shift");
    if (shifts && shifts.length) {
      cls = shifts.filter((e) => !e.hadRecentInput).reduce((sum, e) => sum + (e.value || 0), 0);
    } else if (typeof window.__mbAuditCls === "number") {
      cls = window.__mbAuditCls;
    }
  } catch {}

  let lcpMs = null;
  try {
    const lcps = performance.getEntriesByType("largest-contentful-paint");
    if (lcps && lcps.length) lcpMs = lcps[lcps.length - 1].startTime;
    else if (typeof window.__mbAuditLcp === "number") lcpMs = window.__mbAuditLcp;
  } catch {}

  const canonicalEl = document.querySelector('link[rel="canonical" i]');
  return {
    url: location.href,
    title: document.title || "",
    htmlLang: (document.documentElement && document.documentElement.getAttribute("lang")) || "",
    metaDescription: meta("description"),
    canonical: canonicalEl ? (canonicalEl.getAttribute("href") || "").trim() : "",
    viewport: meta("viewport"),
    ogTitle: metaProp("og:title"),
    ogDescription: metaProp("og:description"),
    h1Texts,
    headingLevels,
    domNodeCount: document.getElementsByTagName("*").length,
    missingImgAlt,
    unlabeledControls,
    duplicateIds,
    ariaHiddenFocusables,
    unsafeBlankLinks,
    invalidJsonLdCount,
    ttfbMs,
    domContentLoadedMs,
    loadMs,
    cls,
    lcpMs,
  };
})()`;

const PERF_OBSERVER_INIT_SCRIPT = `(() => {
  window.__mbAuditCls = 0;
  window.__mbAuditLcp = null;
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (!e.hadRecentInput) window.__mbAuditCls += (e.value || 0);
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      const entries = list.getEntries();
      if (entries.length) window.__mbAuditLcp = entries[entries.length - 1].startTime;
    }).observe({ type: "largest-contentful-paint", buffered: true });
  } catch {}
})()`;

function countUnnamedAxControls(nodes: any[]): number {
  const INTERACTIVE = new Set(["button", "link", "textbox", "combobox", "listbox", "checkbox", "radio", "switch", "searchbox", "spinbutton", "slider"]);
  let unnamed = 0;
  for (const n of nodes) {
    if (n?.ignored) continue;
    const role = String(n?.role?.value ?? "").toLowerCase();
    if (!INTERACTIVE.has(role)) continue;
    const name = String(n?.name?.value ?? "").trim();
    if (!name) unnamed++;
  }
  return unnamed;
}

/** Audit either the active tab (when `opts.url` is omitted) or a fresh isolated BrowserContext for `opts.url`. */
export async function runPageAudit(browser: Browser, opts: AuditOptions = {}): Promise<AuditReport> {
  const t0 = Date.now();
  if (!opts.url) {
    // Audit current active tab in warm daemon
    const info = await browser.info();
    const dom = (await browser.evaluate(DOM_AUDIT_EXPR)) as AuditDomSnapshot;
    const requests = browser.networkRequests().map((r) => ({
      url: r.url, method: r.method, type: r.type, status: r.status, size: r.size, failed: r.failed,
    }));
    const mainReq = [...browser.networkRequests()].reverse().find((r) => r.type === "Document");
    const rawCookies = await browser.cookies(info.url).catch(() => []);
    const cookies: AuditCookieMeta[] = rawCookies.map((c: any) => ({
      name: String(c.name ?? ""),
      domain: c.domain,
      secure: !!c.secure,
      httpOnly: !!c.httpOnly,
      sameSite: c.sameSite,
    }));
    let axMissingNameCount = 0;
    try {
      const ax: any = await browser.cdp.send("Accessibility.getFullAXTree", {}, (browser.current as any)?.sessionId);
      axMissingNameCount = countUnnamedAxControls(ax?.nodes ?? []);
    } catch { /* fallback to DOM count */ }
    const consoleErrors = browser.console.filter((m) => m.startsWith("error:") || m.startsWith("exception:"));
    return evaluateAuditData({
      url: info.url || dom.url,
      status: mainReq?.status,
      headers: mainReq?.responseHeaders ?? {},
      cookies,
      requests,
      consoleErrors,
      axMissingNameCount,
      dom,
      collectedMs: Date.now() - t0,
    }, { only: opts.only });
  }

  // Isolated BrowserContext audit for a target URL (zero tab/cookie bleed)
  const targetUrl = normalizeUrl(opts.url);
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const { browserContextId } = await browser.cdp.send<{ browserContextId: string }>("Target.createBrowserContext", {});
  let targetId = "";
  let sessionId = "";
  const unsubs: (() => void)[] = [];
  try {
    const created = await browser.cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId });
    targetId = created.targetId;
    const attached = await browser.cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    sessionId = attached.sessionId;
    const send = <T = any>(m: string, p: object = {}) => browser.cdp.send<T>(m, p, sessionId);

    await Promise.all([
      send("Page.enable"),
      send("Runtime.enable"),
      send("Network.enable"),
      send("DOM.enable"),
      send("Accessibility.enable"),
      send("Page.setLifecycleEventsEnabled", { enabled: true }),
      send("Page.addScriptToEvaluateOnNewDocument", { source: PERF_OBSERVER_INIT_SCRIPT }),
    ]);

    if (opts.headers && Object.keys(opts.headers).length) {
      await send("Network.setExtraHTTPHeaders", { headers: opts.headers });
    }
    if (opts.cookies?.length) {
      const sanitized = opts.cookies.map(({ size, session, ...c }: any) => (session || c.expires < 0 ? { ...c, expires: undefined } : c));
      await send("Network.setCookies", { cookies: sanitized }).catch(() => {});
    }
    if (opts.origins?.length) {
      const mapJson = JSON.stringify(Object.fromEntries(opts.origins.filter((o: any) => o.origin && o.origin !== "null").map((o: any) => [o.origin, { local: o.local ?? {}, session: o.session ?? {} }])));
      await send("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => { const m = ${mapJson}; const e = m[location.origin]; if (!e) return; for (const [k,v] of Object.entries(e.local)) try{localStorage.setItem(k,v);}catch{} for (const [k,v] of Object.entries(e.session)) try{sessionStorage.setItem(k,v);}catch{} })()`,
      }).catch(() => {});
    }

    const reqMap = new Map<string, AuditRequestMeta>();
    let mainStatus: number | undefined;
    let mainHeaders: Record<string, string> = {};
    const consoleErrors: string[] = [];
    let loaded = false;
    const waiters = new Set<() => void>();
    const wake = () => { for (const w of [...waiters]) w(); };
    const on = (ev: string, fn: (p: any) => void) => unsubs.push(browser.cdp.on(ev, (p, sid) => { if (sid === sessionId) fn(p); }));

    on("Network.requestWillBeSent", (p) => {
      reqMap.set(p.requestId, { url: p.request.url, method: p.request.method, type: p.type });
    });
    on("Network.responseReceived", (p) => {
      const r = reqMap.get(p.requestId);
      if (r) r.status = p.response.status;
      if (p.type === "Document" && mainStatus === undefined) {
        mainStatus = p.response.status;
        mainHeaders = p.response.headers ?? {};
      }
    });
    on("Network.loadingFinished", (p) => {
      const r = reqMap.get(p.requestId);
      if (r && typeof p.encodedDataLength === "number") r.size = p.encodedDataLength;
    });
    on("Network.loadingFailed", (p) => {
      const r = reqMap.get(p.requestId);
      if (r) r.failed = p.errorText ?? "failed";
    });
    on("Runtime.consoleAPICalled", (p) => {
      if (p.type === "error") {
        const msg = (p.args ?? []).map((a: any) => a.value ?? a.description ?? "").join(" ");
        consoleErrors.push(`error: ${msg}`.slice(0, 300));
      }
    });
    on("Runtime.exceptionThrown", (p) => {
      consoleErrors.push(`exception: ${p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text}`.slice(0, 300));
    });
    on("Page.lifecycleEvent", (p) => {
      if (p.name === "load") { loaded = true; wake(); }
    });

    const navRes: any = await send("Page.navigate", { url: targetUrl });
    if (navRes?.errorText) throw new Error(`navigation failed: ${navRes.errorText} (${targetUrl})`);

    if (!loaded) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { waiters.delete(chk); resolve(); }, timeoutMs);
        const chk = () => { if (loaded) { clearTimeout(timer); waiters.delete(chk); resolve(); } };
        waiters.add(chk);
      });
    }
    // Brief settle for buffered PerformanceObservers and post-load scripts
    await new Promise((r) => setTimeout(r, 150));

    const evalRes: any = await send("Runtime.evaluate", { expression: DOM_AUDIT_EXPR, returnByValue: true });
    if (evalRes?.exceptionDetails) {
      throw new Error(evalRes.exceptionDetails.exception?.description ?? evalRes.exceptionDetails.text ?? "audit DOM evaluation failed");
    }
    const dom = evalRes.result.value as AuditDomSnapshot;
    const rawCookies: any[] = (await send<any>("Network.getAllCookies").catch(() => ({ cookies: [] }))).cookies ?? [];
    const cookies: AuditCookieMeta[] = rawCookies.map((c: any) => ({
      name: String(c.name ?? ""),
      domain: c.domain,
      secure: !!c.secure,
      httpOnly: !!c.httpOnly,
      sameSite: c.sameSite,
    }));
    let axMissingNameCount = 0;
    try {
      const ax: any = await send("Accessibility.getFullAXTree");
      axMissingNameCount = countUnnamedAxControls(ax?.nodes ?? []);
    } catch { /* ignore */ }

    return evaluateAuditData({
      url: dom.url || targetUrl,
      status: mainStatus,
      headers: mainHeaders,
      cookies,
      requests: [...reqMap.values()],
      consoleErrors,
      axMissingNameCount,
      dom,
      collectedMs: Date.now() - t0,
    }, { only: opts.only });
  } finally {
    for (const off of unsubs) { try { off(); } catch { /* ignore */ } }
    if (sessionId) browser.cdp.rejectSession(sessionId);
    if (targetId) await browser.cdp.send("Target.closeTarget", { targetId }).catch(() => {});
    await browser.cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  }
}

export function formatAuditText(report: AuditReport): string {
  const lines: string[] = [
    `monad-browser audit — ${report.score}/100 (Grade ${report.grade})`,
    `url: ${report.url}${report.status ? ` (HTTP ${report.status})` : ""}`,
    "",
  ];
  const catParts: string[] = [];
  for (const cat of ALL_AUDIT_CATEGORIES) {
    const c = report.categories[cat];
    if (c) catParts.push(`${cat}=${c.score}`);
  }
  lines.push(`scores:  ${catParts.join("  ")}`);
  const m = report.metrics;
  lines.push(`metrics: dom=${m.domNodes}  reqs=${m.requests} (failed=${m.failedRequests})  bytes=${m.transferBytes}  consoleErrors=${m.consoleErrors}${m.ttfbMs !== null ? `  ttfb=${m.ttfbMs}ms` : ""}${m.loadMs !== null ? `  load=${m.loadMs}ms` : ""}${m.cls !== null ? `  cls=${m.cls}` : ""}`);
  if (!report.findings.length) {
    lines.push("", "pass  no findings");
    return lines.join("\n");
  }
  lines.push("", "findings:");
  for (const f of report.findings) {
    const tag = f.severity === "error" ? "FAIL" : f.severity === "warn" ? "WARN" : "INFO";
    lines.push(`  [${tag}] [${f.category}] ${f.id}: ${f.title} — ${f.detail}`);
    if (f.samples?.length) lines.push(`         samples: ${f.samples.join(", ")}`);
  }
  return lines.join("\n");
}

export function formatAuditMarkdown(report: AuditReport): string {
  const lines: string[] = [
    `## monad-browser audit: **${report.score}/100** (Grade **${report.grade}**)`,
    "",
    `- **URL:** \`${report.url}\`${report.status ? ` (HTTP ${report.status})` : ""}`,
    `- **DOM Nodes:** ${report.metrics.domNodes} · **Requests:** ${report.metrics.requests} (${report.metrics.failedRequests} failed) · **Console Errors:** ${report.metrics.consoleErrors}`,
    "",
    "| Category | Score | Errors | Warnings | Info |",
    "| --- | ---: | ---: | ---: | ---: |",
  ];
  for (const cat of ALL_AUDIT_CATEGORIES) {
    const c = report.categories[cat];
    if (c) lines.push(`| \`${cat}\` | **${c.score}** | ${c.errors} | ${c.warnings} | ${c.infos} |`);
  }
  if (!report.findings.length) {
    lines.push("", "No findings detected.");
    return lines.join("\n");
  }
  lines.push("", "| Severity | Category | Rule | Detail |", "| --- | --- | --- | --- |");
  for (const f of report.findings) {
    const detail = `${f.title}: ${f.detail}`.replace(/\|/g, "\\|");
    lines.push(`| ${f.severity.toUpperCase()} | \`${f.category}\` | \`${f.id}\` | ${detail} |`);
  }
  return lines.join("\n");
}
