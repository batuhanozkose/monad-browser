// Structured single-round-trip field extraction (#23).
// Validates field specs (`name=selector[@attr]`) and passes selectors strictly as JSON data.

export type QueryFieldSpec = {
  name: string;
  selector: string;
  attr?: string;
};

export type QueryOptions = {
  limit?: number;
};

/** Parse `name=selector` or `name=selector@attr` into a validated QueryFieldSpec. */
export function parseFieldSpec(raw: string): QueryFieldSpec {
  const eq = raw.indexOf("=");
  if (eq <= 0) throw new Error(`invalid field spec "${raw}" — expected name=selector[@attr]`);
  const name = raw.slice(0, eq).trim();
  const rhs = raw.slice(eq + 1).trim();
  if (!name || !rhs) throw new Error(`invalid field spec "${raw}" — name and selector are required`);
  const at = rhs.lastIndexOf("@");
  if (at > 0 && /^[a-zA-Z_][a-zA-Z0-9_:-]*$/.test(rhs.slice(at + 1))) {
    const selector = rhs.slice(0, at).trim();
    const attr = rhs.slice(at + 1).trim();
    if (!selector) throw new Error(`invalid field spec "${raw}" — missing selector before @${attr}`);
    return { name, selector, attr };
  }
  return { name, selector: rhs };
}

/**
 * Build a self-contained in-page JS expression that extracts structured records
 * in a single CDP Runtime.evaluate round trip. Selectors are passed as JSON data.
 */
export function buildQueryExpression(
  rootSelector: string,
  fields: QueryFieldSpec[],
  opts: QueryOptions = {},
): string {
  if (!rootSelector.trim()) throw new Error("root selector is required");
  if (!fields.length) throw new Error("at least one field spec is required");
  const limit = Math.max(1, Math.min(10_000, Math.floor(opts.limit ?? 500)));
  const payload = JSON.stringify({ rootSelector, fields, limit });
  return `(() => {
    const cfg = ${payload};
    const roots = Array.from(document.querySelectorAll(cfg.rootSelector)).slice(0, cfg.limit);
    return roots.map((root) => {
      const row = {};
      for (const f of cfg.fields) {
        const el = f.selector === "." || f.selector === ":scope" ? root : root.querySelector(f.selector);
        if (!el) { row[f.name] = null; continue; }
        if (f.attr) {
          const v = el.getAttribute(f.attr);
          row[f.name] = v === null ? null : v;
        } else {
          const text = (el.innerText ?? el.textContent ?? "").replace(/\\s+/g, " ").trim();
          row[f.name] = text;
        }
      }
      return row;
    });
  })()`;
}
