// Compact page snapshot: Accessibility tree merged with DOMSnapshot layout/cursor data.
// Interactive nodes get stable `@N` refs (stable per backend DOM node for the life of the tab).
import type { CDP } from "./cdp.js";
import type { SnapshotIndex } from "./snapshot-index.js";

export const INTERACTIVE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "slider",
  "spinbutton", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "option", "treeitem",
  "listbox", "textarea", "ListBoxOption", "MenuListOption", "colorwell", "date", "time",
]);
const SKIP_ROLES = new Set(["none", "presentation", "InlineTextBox", "LineBreak", "ignored"]);
const TRANSPARENT_ROLES = new Set(["generic", "GenericContainer", "group", "Section", "paragraph", "div", "Pre", "LayoutTable", "LayoutTableRow", "LayoutTableCell", "Iframe", "IframePresentational", "RootWebArea", "WebArea", "main", "article", "region"]);
const STRUCTURAL_KEEP = new Set(["heading", "navigation", "main", "form", "dialog", "alertdialog", "alert", "list", "table", "row", "banner", "contentinfo", "search", "complementary", "menu", "menubar", "tablist", "tree", "grid", "img", "image", "status"]);
const STATE_PROPS = new Set(["checked", "selected", "expanded", "pressed", "disabled", "required", "invalid", "readonly", "focused", "level", "valuetext"]);
const BLOCK_ROLES = new Set(["heading", "list", "table", "form", "dialog", "alertdialog", "navigation", "banner", "contentinfo", "main", "article", "region", "complementary", "search", "menu", "menubar", "tablist", "tree", "grid", "listbox", "combobox", "radiogroup", "toolbar", "Iframe", "RootWebArea", "WebArea", "figure", "rowgroup"]);
const PROSE_ROLES = new Set(["paragraph", "listitem", "cell", "gridcell", "blockquote", "LabelText", "caption", "definition", "term", "DescriptionListDetail", "DescriptionListTerm", "figcaption"]);
const COMPOSITE_ROLES = new Set(["listbox", "combobox", "menu", "tablist", "tree", "radiogroup"]);
const DROP_EMPTY_WRAPPERS = new Set(["list", "row", "group"]);

/** A DOM node: the CDP session that owns it, its backend id, and the <iframe> hosting its document (none = top document). */
export type El = { sid: string; bid: number; owner?: El };
export const elKey = (e: El) => `${e.sid}:${e.bid}`;

export type RefEntry = {
  el: El;
  role: string;
  name: string;
  ord?: number;
  count?: number;
  hint?: string;
  epoch?: number;
};

export type RefTable = {
  byBackend: Map<string, number>;
  byRef: Map<number, RefEntry>;
  next: number;
};
export const newRefTable = (): RefTable => ({ byBackend: new Map(), byRef: new Map(), next: 1 });

type AXNode = {
  nodeId: string; parentId?: string; childIds?: string[]; ignored?: boolean;
  role?: { value?: string }; name?: { value?: string }; value?: { value?: unknown };
  properties?: { name: string; value: { value?: unknown } }[]; backendDOMNodeId?: number;
};

type DomInfo = {
  visible: boolean;
  pointer: boolean;
  tag?: string;
  box?: [number, number, number, number];
  inViewport?: boolean;
  hint?: string;
};

/** High enough that real pages (Wikipedia ~660 lines, MDN ~1060) are never cut; only runaway pages are. */
export const DEFAULT_MAX_LINES = 2000;
export type SnapshotOptions = {
  interactive?: boolean;
  maxText?: number;
  maxLines?: number;
  compact?: boolean;
  maxInline?: number;
  maxProse?: number;
  viewportOnly?: boolean;
  viewportSize?: { width: number; height: number };
  roots?: Set<number>;
  docEpoch?: number;
  /** Optional per-tab accessibility index populated from the captured AX tree (#19). */
  axIndex?: SnapshotIndex;
  hints?: boolean;
};

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const norm = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim();

function extractAttrHint(attrs: number[] | undefined, strings: string[]): string | undefined {
  if (!attrs?.length) return undefined;
  let testid = "", id = "", name = "", aria = "", src = "";
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    const k = strings[attrs[i]];
    if (!k) continue;
    const v = strings[attrs[i + 1]] ?? "";
    if (!v) continue;
    if (k === "data-testid" || k === "data-test-id" || k === "data-cy") testid = v;
    else if (k === "id") id = v;
    else if (k === "name") name = v;
    else if (k === "aria-label" || k === "title") aria = v;
    else if (k === "src" || k === "data-icon") src = v;
  }
  if (testid) return `testid=${clip(testid, 30)}`;
  if (id && !/^:r[0-9a-z]+:$/.test(id) && id.length <= 36) return `#${id}`;
  if (name) return `name=${clip(name, 28)}`;
  if (aria) return clip(aria, 32);
  if (src) {
    const base = src.split(/[?#]/)[0].split("/").pop() ?? "";
    if (base && base.length <= 32) return `icon=${base}`;
  }
  return undefined;
}

async function domInfo(
  cdp: CDP,
  sessionId: string,
  viewport?: { width: number; height: number },
): Promise<Map<number, DomInfo>> {
  const out = new Map<number, DomInfo>();
  const snap: any = await cdp.send("DOMSnapshot.captureSnapshot", {
    computedStyles: ["cursor", "visibility", "opacity"],
    includeDOMRects: false,
  }, sessionId);
  const strings: string[] = snap.strings ?? [];
  const vw = viewport?.width ?? 1280;
  const vh = viewport?.height ?? 800;
  for (const doc of snap.documents ?? []) {
    const nodes = doc.nodes;
    const backend: number[] = nodes.backendNodeId ?? [];
    const names: number[] = nodes.nodeName ?? [];
    const attrList: number[][] = nodes.attributes ?? [];
    const scrollX = typeof doc.scrollOffsetX === "number" ? doc.scrollOffsetX : 0;
    const scrollY = typeof doc.scrollOffsetY === "number" ? doc.scrollOffsetY : 0;
    for (let i = 0; i < backend.length; i++) {
      const hint = extractAttrHint(attrList[i], strings);
      out.set(backend[i], {
        visible: false,
        pointer: false,
        tag: strings[names[i]]?.toLowerCase(),
        ...(hint ? { hint } : {}),
      });
    }
    const layoutIdx: number[] = doc.layout?.nodeIndex ?? [];
    const styles: number[][] = doc.layout?.styles ?? [];
    const bounds: number[][] = doc.layout?.bounds ?? [];
    for (let j = 0; j < layoutIdx.length; j++) {
      const info = out.get(backend[layoutIdx[j]]);
      if (!info) continue;
      const st = styles[j];
      const cursor = st ? strings[st[0]] : undefined;
      const visibility = st ? strings[st[1]] : undefined;
      const opacity = st ? strings[st[2]] : undefined;
      const b = bounds[j];
      const w = b ? b[2] : 0;
      const h = b ? b[3] : 0;
      info.visible = visibility !== "hidden" && opacity !== "0" && w > 0 && h > 0;
      info.pointer = cursor === "pointer";
      if (b && w > 0 && h > 0) {
        const vx = b[0] - scrollX;
        const vy = b[1] - scrollY;
        info.box = [vx, vy, w, h];
        info.inViewport = vx + w > 0 && vx < vw && vy + h > 0 && vy < vh;
      }
    }
  }
  return out;
}

type Doc = { sid: string; owner?: El; nodes: AXNode[]; byId: Map<string, AXNode>; dom: Map<number, DomInfo> };

/**
 * Load the top document plus every visible iframe document, same-process (by frameId) or out-of-process
 * (its own session from `oopifs`), keyed by the hosting <iframe> element. Hidden/0x0 iframes (ads, trackers)
 * are skipped before fetching their AXTree or DOMSnapshot.
 */
async function loadDocs(
  cdp: CDP,
  mainSid: string,
  oopifs: Map<string, string>,
  viewport?: { width: number; height: number },
) {
  const domCache = new Map<string, Promise<Map<number, DomInfo>>>();
  const domFor = (sid: string) => {
    let d = domCache.get(sid);
    if (!d) { d = domInfo(cdp, sid, viewport).catch(() => new Map()); domCache.set(sid, d); }
    return d;
  };
  const load = async (sid: string, frameId: string | undefined, owner?: El): Promise<Doc> => {
    const [{ nodes }, dom] = await Promise.all([
      cdp.send<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", frameId ? { frameId } : {}, sid),
      domFor(sid),
    ]);
    const byId = new Map<string, AXNode>();
    for (let i = 0; i < nodes.length; i++) byId.set(nodes[i].nodeId, nodes[i]);
    return { sid, owner, nodes, byId, dom };
  };
  const isFrameVisible = (parentDom: Map<number, DomInfo>, bid: number): boolean => {
    if (!parentDom.size) return true;
    const info = parentDom.get(bid);
    return !info || info.visible;
  };
  const frames = new Map<string, Doc>();
  const children = async (sid: string, parentDom: Map<number, DomInfo>, node: any, parentOwner: El | undefined, depth: number): Promise<void> => {
    if (depth > 4) return;
    await Promise.all((node.childFrames ?? []).map(async (child: any) => {
      try {
        const { backendNodeId } = await cdp.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId: child.frame.id }, sid);
        if (!isFrameVisible(parentDom, backendNodeId)) return;
        const owner: El = { sid, bid: backendNodeId, owner: parentOwner };
        const oop = oopifs.get(child.frame.id);
        if (oop) {
          const doc = await load(oop, undefined, owner);
          frames.set(elKey(owner), doc);
          const { frameTree } = await cdp.send<any>("Page.getFrameTree", {}, oop);
          await children(oop, doc.dom, frameTree, owner, depth + 1);
        } else {
          const doc = await load(sid, child.frame.id, owner);
          frames.set(elKey(owner), doc);
          await children(sid, parentDom, child, owner, depth + 1);
        }
      } catch { /* frame detached mid-snapshot */ }
    }));
  };
  const [main, { frameTree }] = await Promise.all([load(mainSid, undefined), cdp.send<any>("Page.getFrameTree", {}, mainSid)]);
  await children(mainSid, main.dom, frameTree, undefined, 0);
  // Out-of-process frames are missing from their parent's frame tree: find each one's <iframe> host in an already-loaded session.
  const docs = () => [main, ...frames.values()];
  const loaded = new Set([...frames.values()].map((d) => d.sid));
  for (let pass = 0; pass < 4; pass++) {
    let progress = false;
    for (const [frameId, oop] of oopifs) {
      if (loaded.has(oop)) continue;
      for (const sid of new Set(docs().map((d) => d.sid))) {
        const r = await cdp.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId }, sid).catch(() => null);
        if (!r?.backendNodeId) continue;
        const host = docs().find((d) => d.sid === sid && d.nodes.some((n) => n.backendDOMNodeId === r.backendNodeId));
        if (host && !isFrameVisible(host.dom, r.backendNodeId)) {
          loaded.add(oop);
          continue;
        }
        const owner: El = { sid, bid: r.backendNodeId, owner: host?.owner };
        try {
          const doc = await load(oop, undefined, owner);
          frames.set(elKey(owner), doc);
          const { frameTree: ft } = await cdp.send<any>("Page.getFrameTree", {}, oop);
          await children(oop, doc.dom, ft, owner, 1);
        } catch { /* gone */ }
        loaded.add(oop); progress = true;
        break;
      }
    }
    if (!progress) break;
  }
  return { main, frames };
}

type PendingRef = { bid: number; role: string; name: string; hint?: string; context?: string };
type EmittedRef = { ref: number; lineIdx: number; role: string; name: string; hint?: string; context?: string };

/**
 * Ultra-fast viewport-only snapshot walker: runs in-page to avoid fetching a 20k-node full AXTree
 * when the caller only wants what is currently visible on screen. Falls back to full AXTree if
 * the viewport contains visible iframes.
 */
async function takeFastViewportSnapshot(
  cdp: CDP,
  sessionId: string,
  refs: RefTable,
  opts: SnapshotOptions,
): Promise<{ text: string; refCount: number; lines: number } | null> {
  const maxText = opts.maxText ?? 80;
  const maxLines = opts.maxLines ?? DEFAULT_MAX_LINES;
  const interactiveOnly = !!opts.interactive;
  const expr = `(() => {
    const vw = window.innerWidth || 1280, vh = window.innerHeight || 800;
    const iframes = document.querySelectorAll('iframe');
    for (const f of iframes) {
      const r = f.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw) return { fallback: true };
    }
    const maxText = ${maxText};
    const interactiveOnly = ${interactiveOnly};
    const clip = (s, n) => s.length > n ? s.slice(0, n - 1) + '…' : s;
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const lines = [];
    const els = [];
    const meta = [];
    const INTER_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY']);
    const INTER_ROLES = new Set(['button','link','textbox','searchbox','combobox','checkbox','radio','switch','slider','spinbutton','menuitem','menuitemcheckbox','menuitemradio','tab','option','treeitem','listbox']);
    const roleOf = (el) => {
      const explicit = el.getAttribute('role');
      if (explicit) return explicit;
      const t = el.tagName;
      if (t === 'A' && el.hasAttribute('href')) return 'link';
      if (t === 'BUTTON' || t === 'SUMMARY') return 'button';
      if (t === 'TEXTAREA') return 'textbox';
      if (t === 'SELECT') return 'combobox';
      if (t === 'INPUT') {
        const ty = (el.type || 'text').toLowerCase();
        if (ty === 'checkbox') return 'checkbox';
        if (ty === 'radio') return 'radio';
        if (ty === 'submit' || ty === 'button' || ty === 'reset') return 'button';
        if (ty === 'search') return 'searchbox';
        if (ty === 'range') return 'slider';
        return 'textbox';
      }
      if (/^H[1-6]$/.test(t)) return 'heading';
      if (t === 'NAV') return 'navigation';
      return '';
    };
    const labelOf = (el) => {
      const aria = el.getAttribute('aria-label');
      if (aria) return norm(aria);
      if (el.labels && el.labels.length) return norm([...el.labels].map(l => l.innerText || l.textContent).join(' '));
      if (el.tagName === 'INPUT' && (el.type === 'submit' || el.type === 'button')) return norm(el.value);
      return norm(el.innerText || el.textContent || el.getAttribute('placeholder') || el.getAttribute('title') || '');
    };
    const hintOf = (el) => {
      const tid = el.getAttribute('data-testid') || el.getAttribute('data-test-id') || el.getAttribute('data-cy');
      if (tid) return 'testid=' + clip(tid, 30);
      if (el.id && !/^:r[0-9a-z]+:$/.test(el.id) && el.id.length <= 36) return '#' + el.id;
      const nm = el.getAttribute('name');
      if (nm) return 'name=' + clip(nm, 28);
      return undefined;
    };
    const walk = (node, depth, inPtr) => {
      if (!node || lines.length >= ${maxLines}) return;
      if (node.nodeType === 3) {
        if (interactiveOnly) return;
        const txt = norm(node.nodeValue);
        if (txt) lines.push('  '.repeat(Math.min(depth, 12)) + '- text "' + clip(txt, maxText * 2) + '"');
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return;
      const st = getComputedStyle(node);
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return;
      const r = node.getBoundingClientRect();
      const inView = r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
      // Only prune subtrees with overflow clipping or non-empty offscreen bounds that don't span viewport
      if (r.width > 0 && r.height > 0 && (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw)) {
        if (st.overflow !== 'visible' || (tag !== 'BODY' && tag !== 'HTML' && r.top >= vh + 50)) return;
      }
      const role = roleOf(node);
      const isPtr = !INTER_ROLES.has(role) && !INTER_TAGS.has(tag) && st.cursor === 'pointer';
      const isInter = INTER_ROLES.has(role) || (tag === 'A' && node.hasAttribute('href')) || (INTER_TAGS.has(tag) && tag !== 'A') || (isPtr && !inPtr);
      const pad = '  '.repeat(Math.min(depth, 12));
      if (isInter && inView) {
        const shownRole = isPtr ? 'clickable' : (role || 'button');
        const label = labelOf(node);
        if (isPtr && !label) {
          for (const c of node.childNodes) walk(c, depth, true);
          if (node.shadowRoot) for (const c of node.shadowRoot.childNodes) walk(c, depth, true);
          return;
        }
        const idx = els.length;
        els.push(node);
        const val = (tag === 'INPUT' || tag === 'TEXTAREA') && node.type !== 'checkbox' && node.type !== 'radio' ? norm(node.value) : '';
        meta.push({ role: shownRole, name: label, hint: hintOf(node) });
        let line = pad + '- ' + shownRole + (label ? ' "' + clip(label, maxText) + '"' : '') + ' \\x00V' + idx + '\\x00';
        if (val) line += ' value="' + clip(val, maxText) + '"';
        if (node.disabled) line += ' [disabled]';
        else if (node.checked) line += ' [checked]';
        lines.push(line);
        return;
      }
      if (!interactiveOnly && inView && role === 'heading') {
        const label = norm(node.innerText || node.textContent);
        if (label) { lines.push(pad + '- heading "' + clip(label, maxText) + '" [level=' + tag.slice(1) + ']'); return; }
      }
      const nextDepth = (role === 'navigation' || tag === 'MAIN' || tag === 'FORM' || tag === 'SECTION' || tag === 'LIST' || tag === 'UL' || tag === 'OL' || tag === 'TABLE') ? depth + 1 : depth;
      for (const c of node.childNodes) walk(c, nextDepth, inPtr || isPtr);
      if (node.shadowRoot) for (const c of node.shadowRoot.childNodes) walk(c, nextDepth, inPtr || isPtr);
    };
    if (document.body) walk(document.body, 0, false);
    window.__mbVpEls = els;
    return { fallback: false, lines, meta, count: els.length };
  })()`;

  const evalRes: any = await cdp.send("Runtime.evaluate", { expression: expr, returnByValue: true }, sessionId).catch(() => null);
  const data = evalRes?.result?.value;
  if (!data || data.fallback) return null;

  const lines: string[] = data.lines ?? [];
  const meta: { role: string; name: string; hint?: string }[] = data.meta ?? [];
  const bids = new Array<number>(meta.length).fill(0);

  if (meta.length > 0) {
    const arrRes: any = await cdp.send("Runtime.evaluate", { expression: "window.__mbVpEls", returnByValue: false }, sessionId).catch(() => null);
    const arrObjId = arrRes?.result?.objectId;
    if (arrObjId) {
      try {
        const propsRes: any = await cdp.send("Runtime.getProperties", { objectId: arrObjId, ownProperties: true }, sessionId);
        const tasks: Promise<void>[] = [];
        for (const p of propsRes.result ?? []) {
          if (!/^\d+$/.test(p.name) || !p.value?.objectId) continue;
          const idx = Number(p.name);
          const oid = p.value.objectId;
          tasks.push(
            cdp.send<any>("DOM.describeNode", { objectId: oid }, sessionId)
              .then((r) => { if (r?.node?.backendNodeId) bids[idx] = r.node.backendNodeId; })
              .catch(() => {})
              .finally(() => { cdp.send("Runtime.releaseObject", { objectId: oid }, sessionId).catch(() => {}); }),
          );
        }
        await Promise.all(tasks);
      } finally {
        cdp.send("Runtime.releaseObject", { objectId: arrObjId }, sessionId).catch(() => {});
        cdp.send("Runtime.evaluate", { expression: "delete window.__mbVpEls" }, sessionId).catch(() => {});
      }
    }
  }

  let refCount = 0;
  const ords = new Map<string, number>();
  const counts = new Map<string, number>();
  for (const m of meta) { const rk = `${sessionId}|${m.role}|${m.name}`; counts.set(rk, (counts.get(rk) ?? 0) + 1); }

  for (let i = 0; i < lines.length; i++) {
    lines[i] = lines[i].replace(/\x00V(\d+)\x00/g, (_, idxStr) => {
      const idx = Number(idxStr);
      const bid = bids[idx];
      const m = meta[idx];
      if (!bid || !m) return "";
      const el: El = { sid: sessionId, bid };
      const key = elKey(el);
      let r = refs.byBackend.get(key);
      if (!r) { r = refs.next++; refs.byBackend.set(key, r); }
      const rk = `${sessionId}|${m.role}|${m.name}`;
      const ord = ords.get(rk) ?? 0;
      ords.set(rk, ord + 1);
      const count = counts.get(rk) ?? 1;
      refs.byRef.set(r, { el, role: m.role, name: m.name, ord, count, hint: m.hint, epoch: opts.docEpoch });
      refCount++;
      const hintSuffix = opts.hints !== false && (!m.name || count > 1) && m.hint ? ` (${m.hint})` : "";
      return `@${r}${hintSuffix}`;
    });
  }

  mergeLinkRuns(lines, opts.maxInline ?? 220);
  return { text: lines.join("\n"), refCount, lines: lines.length };
}

export type CapturedSnapshotDoc = {
  main: Doc;
  frames: Map<string, Doc>;
  epoch: number;
};

/**
 * Merge a single-node Accessibility.getPartialAXTree update into a captured Doc without deleting descendants.
 * Returns false if the node is missing, its ignored state flipped, or full rebuild is safer (#19).
 */
export function patchCapturedDocNode(doc: CapturedSnapshotDoc, backendDOMNodeId: number, partialNodes: AXNode[]): boolean {
  const existing = doc.main.nodes.find((n) => n.backendDOMNodeId === backendDOMNodeId);
  if (!existing) return false;
  const fresh = partialNodes.find((n) => n.backendDOMNodeId === backendDOMNodeId);
  if (!fresh) return false;
  // If ignored/structural visibility flipped, fall back to full rebuild to stay exact.
  if (existing.ignored || fresh.ignored || !["textbox", "button"].includes(String(existing.role?.value)) ||
      fresh.role?.value !== existing.role?.value ||
      existing.value?.value !== fresh.value?.value) return false;
  existing.role = fresh.role;
  existing.name = fresh.name;
  existing.value = fresh.value;
  existing.properties = fresh.properties;
  return true;
}

export async function takeSnapshot(
  cdp: CDP,
  sessionId: string,
  refs: RefTable,
  opts: SnapshotOptions = {},
  oopifs = new Map<string, string>(),
): Promise<{ text: string; refCount: number; lines: number; doc?: CapturedSnapshotDoc }> {
  if (opts.viewportOnly && !opts.roots?.size) {
    const fast = await takeFastViewportSnapshot(cdp, sessionId, refs, opts);
    if (fast) return fast;
  }
  const { main, frames } = await loadDocs(cdp, sessionId, oopifs, opts.viewportSize);
  const capturedDoc: CapturedSnapshotDoc = { main, frames, epoch: opts.docEpoch ?? 0 };
  if (opts.axIndex) {
    opts.axIndex.ingestFull(opts.docEpoch ?? 0, main.nodes.map((n) => ({
      nodeId: n.nodeId,
      backendDOMNodeId: n.backendDOMNodeId,
      parentId: n.parentId,
      childIds: n.childIds,
      role: n.role?.value,
      name: n.name?.value === undefined ? undefined : String(n.name.value),
      value: n.value?.value === undefined ? undefined : String(n.value.value),
      ignored: n.ignored,
    })));
  }
  const rendered = renderSnapshotDoc(capturedDoc, refs, opts);
  return { ...rendered, doc: capturedDoc };
}

/** Render a captured (or incrementally patched) Doc through the exact same formatting & ref logic (#19). */
export function renderSnapshotDoc(
  capturedDoc: CapturedSnapshotDoc,
  refs: RefTable,
  opts: SnapshotOptions = {},
): { text: string; refCount: number; lines: number } {
  const maxText = opts.maxText ?? 80;
  const { main, frames } = capturedDoc;
  let { byId, dom, sid: curSid, owner: curOwner } = main;
  const root = main.nodes.find((n) => !n.parentId) ?? main.nodes[0];
  const lines: string[] = [];
  let refCount = 0;

  const ords = new Map<string, number>();
  const seen = new Map<string, number>();
  const emitted: EmittedRef[] = [];
  const roleNameCounts = new Map<string, number>();

  const refFor = (backendNodeId: number, role: string, name: string, hint?: string, context?: string) => {
    const el: El = { sid: curSid, bid: backendNodeId, owner: curOwner };
    const key = elKey(el);
    let r = refs.byBackend.get(key);
    if (!r) { r = refs.next++; refs.byBackend.set(key, r); }
    let ord = seen.get(key);
    const rk = `${curSid}|${role}|${name}`;
    if (ord === undefined) {
      ord = ords.get(rk) ?? 0;
      ords.set(rk, ord + 1);
      seen.set(key, ord);
      roleNameCounts.set(rk, (roleNameCounts.get(rk) ?? 0) + 1);
    }
    refs.byRef.set(r, { el, role, name, ord, hint, epoch: opts.docEpoch });
    refCount++;
    return r;
  };

  // Lazy per-parent set of interactive child accessible names (turns O(children^2) into O(1)).
  let siblingInteractiveNames = new Map<string, Set<string>>();
  const interactiveNamesIn = (parent?: AXNode): Set<string> | undefined => {
    if (!parent?.childIds?.length) return undefined;
    let set = siblingInteractiveNames.get(parent.nodeId);
    if (!set) {
      set = new Set<string>();
      for (const c of parent.childIds) {
        const k = byId.get(c);
        if (k && INTERACTIVE_ROLES.has(k.role?.value ?? "")) {
          const nm = norm(k.name?.value);
          if (nm) set.add(nm);
        }
      }
      siblingInteractiveNames.set(parent.nodeId, set);
    }
    return set;
  };

  const props = (n: AXNode) => {
    const parts: string[] = [];
    for (const p of n.properties ?? []) {
      if (!STATE_PROPS.has(p.name)) continue;
      const v = p.value?.value;
      if (v === false || v === undefined || v === "false") continue;
      if (p.name === "focused") parts.push("focused");
      else parts.push(v === true || v === "true" ? p.name : `${p.name}=${v}`);
    }
    return parts;
  };

  const textOf = (n: AXNode, budget = 120): string => {
    let acc = "";
    const rec = (m: AXNode | undefined) => {
      if (!m || acc.length >= budget) return;
      if (m.role?.value === "StaticText") { const t = norm(m.name?.value); if (t) acc += (acc ? " " : "") + t; return; }
      for (const c of m.childIds ?? []) rec(byId.get(c));
    };
    rec(n);
    return acc;
  };

  const INLINE_MAX = opts.maxInline ?? 220;
  let inlineFailed = new Set<string>();

  /**
   * Pure speculative inline render: does NOT mutate `refs` while traversing.
   * Pending refs are collected and only committed if the entire subtree collapses cleanly.
   */
  const inline = (
    n: AXNode,
    inPointer: boolean,
    pending: PendingRef[],
    top = true,
    max = INLINE_MAX,
    rowCtx?: string,
  ): { s: string; parts: number } | null => {
    if (!top && inlineFailed.has(n.nodeId)) return null;
    const role = n.role?.value ?? "";
    const name = norm(n.name?.value);
    const info = n.backendDOMNodeId ? dom.get(n.backendDOMNodeId) : undefined;
    if (!top && BLOCK_ROLES.has(role)) return null;
    if (n.ignored || SKIP_ROLES.has(role) || (info && !info.visible && dom.size)) {
      return joinKids(n, inPointer, pending, " ", max, rowCtx);
    }
    if (opts.viewportOnly && info && info.inViewport === false && role !== "RootWebArea") {
      return joinKids(n, inPointer, pending, " ", max, rowCtx);
    }
    if (role === "StaticText") return name ? { s: name, parts: 1 } : { s: "", parts: 0 };
    const pointerOnly = !INTERACTIVE_ROLES.has(role) && !!info?.pointer;
    if (!top && n.backendDOMNodeId && (INTERACTIVE_ROLES.has(role) || (pointerOnly && !inPointer))) {
      const label = name || textOf(n);
      if (pointerOnly && !label) return joinKids(n, true, pending, " ", max, rowCtx);
      const shownRole = pointerOnly ? "clickable" : role;
      const idx = pending.length;
      pending.push({ bid: n.backendDOMNodeId, role: shownRole, name: label, hint: info?.hint, context: rowCtx });
      const val = n.value?.value;
      const st = props(n).filter((x) => x !== "focused");
      const kind = role === "link" || pointerOnly ? "" : `${role}${label ? " " : ""}`;
      let body = `${kind}${label ? clip(label, maxText) : role}`;
      if (val !== undefined && val !== "" && role !== "link") body += `="${clip(norm(val), 40)}"`;
      if (st.length) body += ` (${st.join(", ")})`;
      return { s: `[${body}]\x00R${idx}\x00`, parts: 1 };
    }
    if (role === "img" || role === "image") return name ? { s: `(img: ${clip(name, 40)})`, parts: 1 } : { s: "", parts: 0 };
    const sep = role === "row" ? " | " : " ";
    return joinKids(n, inPointer || !!info?.pointer, pending, sep, max, rowCtx);
  };

  const joinKids = (
    n: AXNode,
    inPointer: boolean,
    pending: PendingRef[],
    sep = " ",
    max = INLINE_MAX,
    rowCtx?: string,
  ): { s: string; parts: number } | null => {
    const out: string[] = [];
    let parts = 0;
    let accLen = 0;
    const limit = max * 2;
    for (const c of n.childIds ?? []) {
      const child = byId.get(c);
      if (!child) continue;
      const r = inline(child, inPointer, pending, false, max, rowCtx);
      if (r === null) return null;
      if (r.s) {
        accLen += (out.length ? sep.length : 0) + r.s.length;
        if (accLen > limit) return null;
        out.push(r.s);
        parts += r.parts;
      }
    }
    let joined = out.join(sep);
    // "Name [textbox Name]\x00R0\x00" → "[textbox Name]\x00R0\x00": drop a label text that the next control repeats.
    joined = joined.replace(/(^|\s|\|)([^\[\]\x00|]{1,60}?) \[((?:\w+ )?)\2(\]|=| \()/g, "$1[$3$2$4");
    return { s: joined.replace(/\s+([,.;:!?)])/g, "$1").replace(/\(\s+/g, "("), parts };
  };

  const commitInline = (raw: string, pending: PendingRef[], lineIdx: number): string => {
    if (!pending.length) return raw;
    return raw.replace(/\x00R(\d+)\x00/g, (_, idxStr) => {
      const p = pending[Number(idxStr)];
      const r = refFor(p.bid, p.role, p.name, p.hint, p.context);
      emitted.push({ ref: r, lineIdx, role: p.role, name: p.name, hint: p.hint, context: p.context });
      return `@${r}`;
    });
  };

  const walk = (n: AXNode | undefined, depth: number, parentName: string, inPointer = false, rowCtx?: string) => {
    if (!n) return;
    const role = n.role?.value ?? "";
    const name = norm(n.name?.value);
    const passName = role === "RootWebArea" || role === "WebArea" ? parentName : name || parentName;
    const info = n.backendDOMNodeId ? dom.get(n.backendDOMNodeId) : undefined;
    const nextRowCtx = (role === "row" || role === "listitem") ? (clip(textOf(n, 48), 36) || rowCtx) : rowCtx;
    const kids = (ip = inPointer) => { for (const c of n.childIds ?? []) walk(byId.get(c), depth, passName, ip, nextRowCtx); };
    const kidsDeeper = (ip = inPointer) => { for (const c of n.childIds ?? []) walk(byId.get(c), depth + 1, passName, ip, nextRowCtx); };

    const sub = (role === "Iframe" || role === "IframePresentational") && n.backendDOMNodeId
      ? frames.get(`${curSid}:${n.backendDOMNodeId}`)
      : undefined;
    if (sub) {
      if (info && !info.visible && dom.size) return;
      if (opts.viewportOnly && info && info.inViewport === false) return;
      const subRoot = sub.nodes.find((x) => !x.parentId) ?? sub.nodes[0];
      const title = name || norm(subRoot?.name?.value);
      lines.push(`${"  ".repeat(Math.min(depth, 12))}- iframe${title ? ` "${clip(title, maxText)}"` : ""}`);
      const saved = { byId, dom, curSid, curOwner, siblingInteractiveNames, inlineFailed };
      ({ byId, dom } = sub); curSid = sub.sid; curOwner = sub.owner;
      siblingInteractiveNames = new Map();
      inlineFailed = new Set();
      walk(subRoot, depth + 1, "", false, undefined);
      ({ byId, dom, curSid, curOwner, siblingInteractiveNames, inlineFailed } = saved);
      return;
    }
    if (n.ignored || SKIP_ROLES.has(role)) return kids();
    if (info && !info.visible && dom.size && role !== "RootWebArea") {
      // Hidden subtree: AX may still list it (e.g. visibility toggles). Skip unless a child is visible.
      return kids();
    }
    const inView = !opts.viewportOnly || !info || info.inViewport !== false || role === "RootWebArea";
    if (!inView) return kids();

    const isInteractive = INTERACTIVE_ROLES.has(role) || (!!info?.pointer && !inPointer && n.backendDOMNodeId !== undefined);
    const pointerOnly = !INTERACTIVE_ROLES.has(role) && !!info?.pointer;
    const childInPointer = inPointer || !!info?.pointer;
    const pad = opts.compact === false ? "  ".repeat(depth) : "  ".repeat(Math.min(depth, 12));

    if (role === "StaticText") {
      if (opts.interactive) return;
      if (!name || (parentName && parentName.includes(name))) return;
      const parent = n.parentId ? byId.get(n.parentId) : undefined;
      const grand = parent?.parentId ? byId.get(parent.parentId) : undefined;
      if (interactiveNamesIn(parent)?.has(name) || interactiveNamesIn(grand)?.has(name)) return;
      lines.push(`${pad}- text "${clip(name, maxText * 2)}"`);
      return;
    }

    if (isInteractive && n.backendDOMNodeId) {
      // Pointer-cursor elements inherit the cursor down the tree; only ref the outermost one.
      const shownRole = pointerOnly ? "clickable" : role;
      const label = name || (pointerOnly ? textOf(n) : "");
      if (pointerOnly && !label) return kids(childInPointer);
      const r = refFor(n.backendDOMNodeId, shownRole, label, info?.hint, nextRowCtx);
      const val = n.value?.value;
      let line = `${pad}- ${shownRole}${label ? ` "${clip(label, maxText)}"` : ""} @${r}`;
      if (val !== undefined && val !== "" && role !== "link") line += ` value="${clip(norm(val), maxText)}"`;
      const st = props(n).filter((x) => x !== "focused");
      if (st.length) line += ` [${st.join(", ")}]`;
      const lineIdx = lines.length;
      lines.push(line);
      emitted.push({ ref: r, lineIdx, role: shownRole, name: label, hint: info?.hint, context: nextRowCtx });
      // Children of a named control are usually its label text; skip them unless they are interactive.
      if (label && !COMPOSITE_ROLES.has(role)) {
        for (const c of n.childIds ?? []) walk(byId.get(c), depth + 1, label, childInPointer, nextRowCtx);
        return;
      }
      return kidsDeeper(childInPointer);
    }

    if (opts.interactive) return kids(childInPointer);
    if ((role === "img" || role === "image") && (!name || inPointer || parentName.includes(name))) return; // decorative or inside a control

    // Containers whose content is just text + controls collapse to one line with inline refs.
    if (!BLOCK_ROLES.has(role) || role === "navigation") {
      const max = PROSE_ROLES.has(role) ? opts.maxProse ?? 1500 : INLINE_MAX;
      const pending: PendingRef[] = [];
      const flat = inline(n, inPointer, pending, true, max, nextRowCtx);
      if (flat && flat.parts >= 1 && flat.s && flat.s.length <= max) {
        const tag = role === "row" ? "row: " : role === "listitem" ? "li: " : role === "navigation" ? "nav: " : role === "cell" || role === "gridcell" ? "cell: " : "";
        if (flat.parts === 1 && !tag) {
          // A lone text or control: keep the normal rendering below for controls (role shown), emit text directly.
          if (!pending.length) { if (!parentName.includes(flat.s)) lines.push(`${pad}- ${flat.s}`); return; }
        } else {
          const lineIdx = lines.length;
          lines.push(`${pad}- ${tag}${commitInline(flat.s, pending, lineIdx)}`);
          return;
        }
      } else {
        inlineFailed.add(n.nodeId);
      }
    }

    if (STRUCTURAL_KEEP.has(role) || (!TRANSPARENT_ROLES.has(role) && name)) {
      if (!name && DROP_EMPTY_WRAPPERS.has(role) && (n.childIds?.length ?? 0) <= 1) return kids();
      const st = props(n).filter((x) => x !== "focused");
      lines.push(`${pad}- ${role}${name ? ` "${clip(name, maxText)}"` : ""}${st.length ? ` [${st.join(", ")}]` : ""}`);
      return kidsDeeper(childInPointer);
    }
    return kids(childInPointer);
  };

  if (opts.roots?.size) {
    const matchedNodes: AXNode[] = [];
    for (const n of main.nodes) {
      if (n.backendDOMNodeId && opts.roots.has(n.backendDOMNodeId)) matchedNodes.push(n);
    }
    for (const start of matchedNodes) walk(start, 0, "");
  } else {
    walk(root, 0, "");
  }

  // Record final role+name counts on refs for safe healing, and attach disambiguation hints
  // ONLY for unnamed or duplicated controls so unique controls keep zero extra token cost.
  for (const e of emitted) {
    const entry = refs.byRef.get(e.ref);
    if (!entry) continue;
    const rk = `${entry.el.sid}|${e.role}|${e.name}`;
    const count = roleNameCounts.get(rk) ?? 1;
    entry.count = count;
    if (opts.hints !== false && (!e.name || count > 1)) {
      const hintText = e.hint || (e.context && e.context !== e.name ? `in "${clip(e.context, 28)}"` : undefined);
      if (hintText && e.lineIdx < lines.length) {
        const refTag = `@${e.ref}`;
        const line = lines[e.lineIdx];
        if (line.includes(refTag) && !line.includes(hintText)) {
          const bracketRef = `]${refTag}`;
          if (line.includes(bracketRef)) {
            lines[e.lineIdx] = line.replace(bracketRef, ` (${hintText})${bracketRef}`);
          } else {
            lines[e.lineIdx] = line.replace(refTag, `${refTag} (${hintText})`);
          }
        }
      }
    }
  }

  mergeLinkRuns(lines, INLINE_MAX);
  const maxLines = opts.maxLines ?? DEFAULT_MAX_LINES;
  let text = lines.join("\n");
  if (lines.length > maxLines) text = lines.slice(0, maxLines).join("\n") + `\n… ${lines.length - maxLines} more lines (use --max-lines or -i)`;
  return { text, refCount, lines: lines.length };
}

/** Merge consecutive plain `- link "X" @N` lines at the same indent into one inline line. */
function mergeLinkRuns(lines: string[], max: number) {
  const re = /^(\s*)- (?:link|button) "([^"]*)" @(\d+)$/;
  for (let i = 0; i < lines.length; i++) {
    const a = re.exec(lines[i]);
    if (!a) continue;
    let j = i + 1;
    let acc = `[${a[2]}]@${a[3]}`;
    while (j < lines.length) {
      const b = re.exec(lines[j]);
      if (!b || b[1] !== a[1] || acc.length + b[2].length + 8 > max) break;
      acc += ` [${b[2]}]@${b[3]}`;
      j++;
    }
    if (j > i + 1) lines.splice(i, j - i, `${a[1]}- ${acc}`);
  }
}
