// Local zero-dependency site mapper (`mb map`) and LLM corpus crawler (`mb crawl`).
// Discovers URLs via robots.txt, XML sitemaps, llms.txt and HTML links, then extracts
// clean Markdown HTTP-first with automatic isolated-Chrome fallback for JS/SPA shells.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { matchGlob } from "./diff.js";
import { decodeEntities, htmlToText, normalizeUrl } from "./read.js";
import { parseHtml, querySelectorAll } from "./watch-html.js";

const CRAWL_USER_AGENT = "monad-browser-crawl/0.3";
const CRAWL_ACCEPT = "text/markdown, text/html;q=0.9, text/plain;q=0.7, */*;q=0.1";
const TRACKING_PARAMS = new Set([
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "utm_id",
  "fbclid", "gclid", "dclid", "msclkid", "mc_cid", "mc_eid", "ref",
]);
const SKIP_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|mp3|mp4|webm|ogg|wav|avi|mov|woff2?|ttf|eot|otf|css|js|mjs|cjs|map|wasm)$/i;

export type RobotsRules = {
  allow: string[];
  disallow: string[];
  sitemaps: string[];
};

export type MapOptions = {
  maxUrls?: number;
  depth?: number;
  include?: string[];
  exclude?: string[];
  sameOrigin?: boolean;
  respectRobots?: boolean;
  timeoutMs?: number;
  headers?: Record<string, string>;
};

export type MapResult = {
  startUrl: string;
  origin: string;
  sources: {
    robotsSitemaps: number;
    sitemapUrls: number;
    llmsUrls: number;
    crawledUrls: number;
  };
  urls: string[];
  total: number;
  truncated: boolean;
};

export type CrawlRenderMode = "auto" | "always" | "never";

export type CrawlPageResult = {
  url: string;
  finalUrl: string;
  canonicalUrl?: string;
  title: string;
  markdown: string;
  links: string[];
  depth: number;
  tier: "http" | "render";
  status?: number;
  bytes: number;
  ms: number;
  error?: string;
};

export type CrawlOptions = {
  maxPages?: number;
  depth?: number;
  concurrency?: number;
  include?: string[];
  exclude?: string[];
  sameOrigin?: boolean;
  respectRobots?: boolean;
  render?: CrawlRenderMode;
  delayMs?: number;
  timeoutMs?: number;
  maxBytes?: number;
  headers?: Record<string, string>;
  outDir?: string;
  renderHtml?: (url: string) => Promise<{ html: string; finalUrl?: string; status?: number }>;
  onPage?: (page: CrawlPageResult) => void;
};

export type CrawlResult = {
  startUrl: string;
  origin: string;
  pages: CrawlPageResult[];
  totalPages: number;
  succeeded: number;
  failed: number;
  httpCount: number;
  renderCount: number;
  outDir?: string;
  durationMs: number;
};

/** Normalize a URL for deduplication: http(s) only, strip hash & tracking params, normalize path. */
export function normalizeCrawlUrl(raw: string, base?: string): string | null {
  try {
    const trimmed = raw.trim();
    if (!trimmed || /^(?:mailto:|tel:|javascript:|data:|blob:|about:|#)/i.test(trimmed)) return null;
    const u = base ? new URL(trimmed, base) : new URL(normalizeUrl(trimmed));
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase())) u.searchParams.delete(key);
    }
    // Sort remaining search params for canonical deduplication.
    const entries = [...u.searchParams.entries()].sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    u.search = "";
    for (const [k, v] of entries) u.searchParams.append(k, v);
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
      u.pathname = u.pathname.replace(/\/+$/, "");
    }
    return u.href;
  } catch {
    return null;
  }
}

export function isNavigableUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return !SKIP_EXTENSIONS.test(u.pathname);
  } catch {
    return false;
  }
}

export function matchesUrlFilters(
  url: string,
  origin: string,
  opts: { sameOrigin?: boolean; include?: string[]; exclude?: string[] },
): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (opts.sameOrigin !== false && u.origin !== origin) return false;
  if (!isNavigableUrl(url)) return false;
  if (opts.include?.length) {
    const ok = opts.include.some((pat) => matchGlob(url, pat) || matchGlob(u.pathname, pat));
    if (!ok) return false;
  }
  if (opts.exclude?.length) {
    const blocked = opts.exclude.some((pat) => matchGlob(url, pat) || matchGlob(u.pathname, pat));
    if (blocked) return false;
  }
  return true;
}

/** Parse robots.txt for wildcard (`*`) and `monad-browser` agents plus `Sitemap:` URLs. */
export function parseRobotsTxt(text: string): RobotsRules {
  const sitemaps: string[] = [];
  const groups: { agents: string[]; allow: string[]; disallow: string[] }[] = [];
  let current: { agents: string[]; allow: string[]; disallow: string[] } | null = null;
  let seenRule = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "sitemap") {
      if (value) sitemaps.push(value);
      continue;
    }
    if (key === "user-agent") {
      if (!current || seenRule) {
        current = { agents: [], allow: [], disallow: [] };
        groups.push(current);
        seenRule = false;
      }
      current.agents.push(value.toLowerCase());
      continue;
    }
    if (!current) continue;
    if (key === "allow" && value) { current.allow.push(value); seenRule = true; }
    else if (key === "disallow") {
      if (value) current.disallow.push(value);
      seenRule = true;
    }
  }

  const specific = groups.filter((g) => g.agents.some((a) => a === "monad-browser" || a === "monad-browser-crawl"));
  const wildcard = groups.filter((g) => g.agents.includes("*"));
  const chosen = specific.length ? specific : wildcard;

  return {
    allow: chosen.flatMap((g) => g.allow),
    disallow: chosen.flatMap((g) => g.disallow),
    sitemaps: [...new Set(sitemaps)],
  };
}

function robotsRuleMatches(pathWithQuery: string, rule: string): boolean {
  if (!rule) return false;
  const anchoredEnd = rule.endsWith("$");
  const core = anchoredEnd ? rule.slice(0, -1) : rule;
  const escaped = core.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  const re = new RegExp(`^${escaped}${anchoredEnd ? "$" : ""}`);
  return re.test(pathWithQuery);
}

export function isAllowedByRobots(url: string, rules: RobotsRules | null): boolean {
  if (!rules || (!rules.allow.length && !rules.disallow.length)) return true;
  let pathWithQuery = "/";
  try {
    const u = new URL(url);
    pathWithQuery = u.pathname + u.search;
  } catch {
    return true;
  }
  let bestAllow = -1;
  for (const r of rules.allow) {
    if (robotsRuleMatches(pathWithQuery, r)) bestAllow = Math.max(bestAllow, r.length);
  }
  let bestDisallow = -1;
  for (const r of rules.disallow) {
    if (robotsRuleMatches(pathWithQuery, r)) bestDisallow = Math.max(bestDisallow, r.length);
  }
  if (bestDisallow < 0) return true;
  return bestAllow >= bestDisallow;
}

/** Parse XML `<urlset>` or `<sitemapindex>` without dependencies. */
export function parseSitemapXml(xml: string): { urls: string[]; childSitemaps: string[] } {
  const isIndex = /<sitemapindex\b/i.test(xml);
  const locs: string[] = [];
  for (const m of xml.matchAll(/<loc\b[^>]*>([\s\S]*?)<\/loc>/gi)) {
    const raw = decodeEntities(m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")).trim();
    if (raw) locs.push(raw);
  }
  return isIndex ? { urls: [], childSitemaps: locs } : { urls: locs, childSitemaps: [] };
}

/** Extract http(s) links from llms.txt markdown references. */
export function extractLlmsLinks(text: string, baseUrl: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)) {
    const n = normalizeCrawlUrl(m[1], baseUrl);
    if (n) out.add(n);
  }
  for (const m of text.matchAll(/(?:^|\s)(https?:\/\/[^\s)>"']+)/g)) {
    const n = normalizeCrawlUrl(m[1]);
    if (n) out.add(n);
  }
  return [...out];
}

/** Extract page title, canonical URL, and outgoing href links from HTML. */
export function extractHtmlMetadata(html: string, pageUrl: string): {
  title: string;
  canonicalUrl?: string;
  links: string[];
} {
  const doc = parseHtml(html);
  let effectiveBase = pageUrl;
  const baseEl = querySelectorAll(doc, "base")[0];
  if (baseEl?.attrs.href) {
    const resolvedBase = normalizeCrawlUrl(baseEl.attrs.href, pageUrl);
    if (resolvedBase) effectiveBase = resolvedBase;
  }

  let title = "";
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (titleMatch) title = decodeEntities(titleMatch[1].replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();

  let canonicalUrl: string | undefined;
  for (const link of querySelectorAll(doc, "link")) {
    const rel = (link.attrs.rel ?? "").toLowerCase().split(/\s+/);
    if (rel.includes("canonical") && link.attrs.href) {
      canonicalUrl = normalizeCrawlUrl(link.attrs.href, effectiveBase) ?? undefined;
      break;
    }
  }

  const links = new Set<string>();
  for (const a of querySelectorAll(doc, "a")) {
    const href = a.attrs.href;
    if (!href) continue;
    const n = normalizeCrawlUrl(href, effectiveBase);
    if (n) links.add(n);
  }

  return { title, canonicalUrl, links: [...links] };
}

/** Heuristic: detect empty JS/SPA shells that need headless Chrome rendering. */
export function looksLikeSpaShell(html: string, extractedText: string): boolean {
  const clean = extractedText.replace(/\s+/g, " ").trim();
  if (clean.length >= 160) return false;
  const hasScript = /<script\b/i.test(html);
  if (!hasScript) return false;
  const hasAppRoot = /<div\b[^>]*\bid=["'](?:root|app|__next|__nuxt|svelte|gatsby|ember)["'][^>]*>\s*<\/div>/i.test(html)
    || /id=["']__NEXT_DATA__["']/i.test(html)
    || /enable javascript|requires javascript|javascript is required/i.test(clean);
  if (hasAppRoot) return true;
  return clean.length < 40 && /<script\b[^>]+src=/i.test(html);
}

async function fetchRaw(
  url: string,
  opts: { timeoutMs?: number; maxBytes?: number; headers?: Record<string, string>; accept?: string } = {},
): Promise<{ ok: boolean; status: number; body: string; contentType: string; finalUrl: string }> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        Accept: opts.accept ?? CRAWL_ACCEPT,
        "User-Agent": CRAWL_USER_AGENT,
        ...(opts.headers ?? {}),
      },
      redirect: "follow",
      signal: ac.signal,
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const sliced = buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf;
    return {
      ok: res.ok,
      status: res.status,
      body: sliced.toString("utf8"),
      contentType: (res.headers.get("content-type") ?? "").toLowerCase(),
      finalUrl: res.url || url,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRobots(origin: string, opts: { timeoutMs?: number; headers?: Record<string, string> }): Promise<RobotsRules | null> {
  try {
    const r = await fetchRaw(`${origin}/robots.txt`, { ...opts, accept: "text/plain, */*;q=0.1", timeoutMs: Math.min(opts.timeoutMs ?? 10_000, 5000) });
    if (!r.ok || r.contentType.includes("text/html")) return null;
    return parseRobotsTxt(r.body);
  } catch {
    return null;
  }
}

async function discoverSitemapUrls(
  sitemapUrls: string[],
  opts: { timeoutMs?: number; headers?: Record<string, string>; maxUrls: number },
): Promise<string[]> {
  const seenSitemaps = new Set<string>();
  const discovered: string[] = [];
  const queue: { url: string; depth: number }[] = sitemapUrls.map((url) => ({ url, depth: 0 }));

  while (queue.length && discovered.length < opts.maxUrls && seenSitemaps.size < 20) {
    const next = queue.shift()!;
    if (seenSitemaps.has(next.url)) continue;
    seenSitemaps.add(next.url);
    try {
      const r = await fetchRaw(next.url, { ...opts, accept: "application/xml, text/xml, */*;q=0.1", timeoutMs: Math.min(opts.timeoutMs ?? 10_000, 6000) });
      if (!r.ok || (!r.body.includes("<urlset") && !r.body.includes("<sitemapindex"))) continue;
      const parsed = parseSitemapXml(r.body);
      for (const u of parsed.urls) {
        discovered.push(u);
        if (discovered.length >= opts.maxUrls) break;
      }
      if (next.depth < 2) {
        for (const child of parsed.childSitemaps) {
          if (!seenSitemaps.has(child)) queue.push({ url: child, depth: next.depth + 1 });
        }
      }
    } catch { /* ignore unreachable sitemaps */ }
  }
  return discovered;
}

/** Discover a site's URL map via robots.txt, XML sitemaps, llms.txt, and fast HTTP BFS. */
export async function mapSite(inputUrl: string, opts: MapOptions = {}): Promise<MapResult> {
  const startUrl = normalizeCrawlUrl(inputUrl);
  if (!startUrl) throw new Error(`invalid URL: ${inputUrl}`);
  const origin = new URL(startUrl).origin;
  const maxUrls = Math.max(1, Math.min(5000, Math.floor(opts.maxUrls ?? 500)));
  const maxDepth = Math.max(0, Math.min(8, Math.floor(opts.depth ?? 2)));
  const respectRobots = opts.respectRobots !== false;
  const filterOpts = { sameOrigin: opts.sameOrigin !== false, include: opts.include, exclude: opts.exclude };

  const robots = await fetchRobots(origin, opts);
  const canVisit = (u: string) => matchesUrlFilters(u, origin, filterOpts) && (!respectRobots || isAllowedByRobots(u, robots));

  const urls = new Set<string>();
  let truncated = false;
  const addUrl = (raw: string): boolean => {
    const n = normalizeCrawlUrl(raw);
    if (!n || urls.has(n) || !canVisit(n)) return false;
    if (urls.size >= maxUrls) { truncated = true; return false; }
    urls.add(n);
    return true;
  };

  addUrl(startUrl);

  // 1. Sitemaps from robots.txt + /sitemap.xml
  const sitemapSeeds = [...new Set([...(robots?.sitemaps ?? []), `${origin}/sitemap.xml`])];
  const rawSitemapUrls = await discoverSitemapUrls(sitemapSeeds, { ...opts, maxUrls });
  let sitemapAdded = 0;
  for (const u of rawSitemapUrls) {
    if (addUrl(u)) sitemapAdded++;
  }

  // 2. /llms.txt links
  let llmsAdded = 0;
  try {
    const llms = await fetchRaw(`${origin}/llms.txt`, { ...opts, accept: "text/plain, text/markdown;q=0.9, */*;q=0.1", timeoutMs: Math.min(opts.timeoutMs ?? 10_000, 4000) });
    if (llms.ok && !llms.contentType.includes("text/html")) {
      for (const u of extractLlmsLinks(llms.body, `${origin}/llms.txt`)) {
        if (addUrl(u)) llmsAdded++;
      }
    }
  } catch { /* optional */ }

  // 3. Fast HTTP BFS link walk starting from startUrl up to depth
  let crawledAdded = 0;
  const visited = new Set<string>();
  const queue: { url: string; depth: number }[] = [{ url: startUrl, depth: 0 }];
  while (queue.length && urls.size < maxUrls) {
    const cur = queue.shift()!;
    if (visited.has(cur.url)) continue;
    visited.add(cur.url);
    if (cur.depth >= maxDepth) continue;
    try {
      const res = await fetchRaw(cur.url, opts);
      if (!res.ok || !res.contentType.includes("text/html")) continue;
      const meta = extractHtmlMetadata(res.body, res.finalUrl);
      for (const link of meta.links) {
        if (addUrl(link)) {
          crawledAdded++;
          if (cur.depth + 1 < maxDepth) queue.push({ url: link, depth: cur.depth + 1 });
        }
      }
    } catch { /* skip broken page */ }
  }

  return {
    startUrl,
    origin,
    sources: {
      robotsSitemaps: robots?.sitemaps.length ?? 0,
      sitemapUrls: sitemapAdded,
      llmsUrls: llmsAdded,
      crawledUrls: crawledAdded,
    },
    urls: [...urls],
    total: urls.size,
    truncated,
  };
}

function slugifyUrlForFile(url: string, index: number): string {
  const u = new URL(url);
  let raw = (u.pathname === "/" ? "index" : u.pathname.replace(/^\/+|\/+$/g, ""));
  if (u.search) raw += "_" + u.search.slice(1);
  const safe = raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "").slice(0, 100) || `page_${index}`;
  return `${String(index + 1).padStart(4, "0")}-${safe}.md`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Crawl a site in parallel, producing clean Markdown pages (HTTP-first with automatic
 * Chrome fallback for SPA shells). Optionally writes a corpus directory with index.json.
 */
export async function crawlSite(inputUrl: string, opts: CrawlOptions = {}): Promise<CrawlResult> {
  const startedAt = Date.now();
  const startUrl = normalizeCrawlUrl(inputUrl);
  if (!startUrl) throw new Error(`invalid URL: ${inputUrl}`);
  const origin = new URL(startUrl).origin;
  const maxPages = Math.max(1, Math.min(1000, Math.floor(opts.maxPages ?? 25)));
  const maxDepth = Math.max(0, Math.min(8, Math.floor(opts.depth ?? 2)));
  const concurrency = Math.max(1, Math.min(16, Math.floor(opts.concurrency ?? 4)));
  const renderMode: CrawlRenderMode = opts.render ?? "auto";
  const delayMs = Math.max(0, Math.floor(opts.delayMs ?? 0));
  const respectRobots = opts.respectRobots !== false;
  const filterOpts = { sameOrigin: opts.sameOrigin !== false, include: opts.include, exclude: opts.exclude };

  const robots = respectRobots ? await fetchRobots(origin, opts) : null;
  const canVisit = (u: string) => matchesUrlFilters(u, origin, filterOpts) && (!respectRobots || isAllowedByRobots(u, robots));

  const seenUrls = new Set<string>([startUrl]);
  const seenCanonical = new Set<string>();
  const queue: { url: string; depth: number }[] = [{ url: startUrl, depth: 0 }];
  const pages: CrawlPageResult[] = [];
  let scheduled = 0;

  const processOne = async (item: { url: string; depth: number }): Promise<CrawlPageResult> => {
    const t0 = Date.now();
    try {
      let html = "";
      let markdown = "";
      let finalUrl = item.url;
      let status: number | undefined;
      let tier: "http" | "render" = "http";
      let contentType = "text/html";

      if (renderMode === "always") {
        if (!opts.renderHtml) throw new Error("--render always requires a browser renderer");
        const rendered = await opts.renderHtml(item.url);
        html = rendered.html;
        finalUrl = rendered.finalUrl ?? item.url;
        status = rendered.status ?? 200;
        tier = "render";
      } else {
        const res = await fetchRaw(item.url, opts);
        status = res.status;
        finalUrl = res.finalUrl;
        contentType = res.contentType;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (contentType.includes("text/markdown") || (contentType.includes("text/plain") && !contentType.includes("text/html"))) {
          markdown = res.body.trim();
        } else {
          html = res.body;
          markdown = htmlToText(html);
          if (renderMode === "auto" && opts.renderHtml && looksLikeSpaShell(html, markdown)) {
            const rendered = await opts.renderHtml(finalUrl);
            html = rendered.html;
            finalUrl = rendered.finalUrl ?? finalUrl;
            status = rendered.status ?? status;
            tier = "render";
            markdown = htmlToText(html);
          }
        }
      }

      let title = "";
      let canonicalUrl: string | undefined;
      let links: string[] = [];
      if (html) {
        const meta = extractHtmlMetadata(html, finalUrl);
        title = meta.title;
        canonicalUrl = meta.canonicalUrl;
        links = meta.links;
        if (!markdown) markdown = htmlToText(html);
      } else {
        const h1 = /^#\s+(.+)$/m.exec(markdown);
        title = h1 ? h1[1].trim() : new URL(finalUrl).pathname;
      }

      return {
        url: item.url,
        finalUrl,
        canonicalUrl,
        title,
        markdown,
        links,
        depth: item.depth,
        tier,
        status,
        bytes: Buffer.byteLength(markdown, "utf8"),
        ms: Date.now() - t0,
      };
    } catch (e: any) {
      return {
        url: item.url,
        finalUrl: item.url,
        title: "",
        markdown: "",
        links: [],
        depth: item.depth,
        tier: renderMode === "always" ? "render" : "http",
        bytes: 0,
        ms: Date.now() - t0,
        error: e?.message ?? String(e),
      };
    }
  };

  let active = 0;
  const waiters = new Set<() => void>();
  const waitTurn = () => new Promise<void>((r) => { waiters.add(r); });
  const notify = () => {
    for (const r of [...waiters]) { waiters.delete(r); r(); }
  };

  const worker = async () => {
    while (true) {
      if (scheduled >= maxPages) return;
      const item = queue.shift();
      if (!item) {
        if (active === 0) return;
        await waitTurn();
        continue;
      }
      scheduled++;
      active++;
      try {
        if (delayMs > 0 && scheduled > 1) await sleep(delayMs);
        const page = await processOne(item);
        const canonKey = page.canonicalUrl ?? normalizeCrawlUrl(page.finalUrl) ?? page.url;
        const isDuplicateCanonical = !page.error && seenCanonical.has(canonKey);
        if (!page.error) seenCanonical.add(canonKey);

        if (!isDuplicateCanonical) {
          pages.push(page);
          opts.onPage?.(page);
        }

        if (!page.error && item.depth < maxDepth) {
          for (const link of page.links) {
            if (seenUrls.size + queue.length >= maxPages * 4) break;
            if (seenUrls.has(link) || !canVisit(link)) continue;
            seenUrls.add(link);
            queue.push({ url: link, depth: item.depth + 1 });
          }
          notify();
        }
      } finally {
        active--;
        notify();
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  let resolvedOutDir: string | undefined;
  if (opts.outDir) {
    resolvedOutDir = resolve(opts.outDir);
    mkdirSync(resolvedOutDir, { recursive: true });
    const manifest: {
      file: string | null;
      url: string;
      finalUrl: string;
      title: string;
      depth: number;
      tier: "http" | "render";
      status?: number;
      bytes: number;
      ms: number;
      error?: string;
    }[] = [];
    const fetchedAt = new Date().toISOString();
    pages.forEach((p, idx) => {
      if (p.error) {
        manifest.push({ file: null, url: p.url, finalUrl: p.finalUrl, title: p.title, depth: p.depth, tier: p.tier, status: p.status, bytes: 0, ms: p.ms, error: p.error });
        return;
      }
      const file = slugifyUrlForFile(p.finalUrl, idx);
      const frontmatter = [
        "---",
        `url: ${JSON.stringify(p.finalUrl)}`,
        `title: ${JSON.stringify(p.title)}`,
        `fetchedAt: ${JSON.stringify(fetchedAt)}`,
        `tier: ${JSON.stringify(p.tier)}`,
        `depth: ${p.depth}`,
        "---",
        "",
      ].join("\n");
      writeFileSync(join(resolvedOutDir!, file), frontmatter + p.markdown + "\n", "utf8");
      manifest.push({ file, url: p.url, finalUrl: p.finalUrl, title: p.title, depth: p.depth, tier: p.tier, status: p.status, bytes: p.bytes, ms: p.ms });
    });
    writeFileSync(
      join(resolvedOutDir, "index.json"),
      JSON.stringify({ startUrl, origin, crawledAt: fetchedAt, totalPages: pages.length, pages: manifest }, null, 2) + "\n",
      "utf8",
    );
  }

  const succeeded = pages.filter((p) => !p.error).length;
  const failed = pages.length - succeeded;
  const httpCount = pages.filter((p) => p.tier === "http").length;
  const renderCount = pages.filter((p) => p.tier === "render").length;

  return {
    startUrl,
    origin,
    pages,
    totalPages: pages.length,
    succeeded,
    failed,
    httpCount,
    renderCount,
    outDir: resolvedOutDir,
    durationMs: Date.now() - startedAt,
  };
}

export function formatCrawlSummary(res: CrawlResult): string {
  const lines = [
    `ok crawled ${res.totalPages} page(s) from ${res.origin} (${res.succeeded} ok, ${res.failed} failed; http=${res.httpCount}, render=${res.renderCount}; ${res.durationMs}ms)`,
  ];
  if (res.outDir) lines.push(`  output: ${res.outDir} (index.json + ${res.succeeded} .md files)`);
  for (const p of res.pages) {
    if (p.error) lines.push(`  FAIL [${p.depth}] ${p.url} — ${p.error}`);
    else lines.push(`  ok   [${p.depth}] [${p.tier}] ${p.finalUrl} (${p.bytes} B, ${p.ms}ms)${p.title ? ` — ${p.title}` : ""}`);
  }
  return lines.join("\n");
}
