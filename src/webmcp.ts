// WebMCP auto-discovery & invocation (`navigator.modelContext` + declarative tool catalogs).
import type { Browser } from "./browser.js";

export type WebMcpTool = {
  origin: string;
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  source: "navigator.modelContext" | "declarative";
};

/** Inspect the active page for WebMCP tools exposed via `navigator.modelContext` or declarative JSON scripts. */
export async function discoverWebMcp(browser: Browser): Promise<WebMcpTool[]> {
  const raw = await browser.evaluate(`(async () => {
    const origin = location.origin || '';
    const out = [];
    const seen = new Set();
    const mc = navigator.modelContext || window.modelContext;
    if (mc) {
      let list = [];
      try {
        if (typeof mc.listTools === 'function') list = await mc.listTools();
        else if (typeof mc.getTools === 'function') list = await mc.getTools();
        else if (Array.isArray(mc.tools)) list = mc.tools;
      } catch {}
      for (const t of list || []) {
        if (!t || typeof t.name !== 'string' || seen.has(t.name)) continue;
        seen.add(t.name);
        out.push({
          origin,
          name: t.name,
          description: String(t.description || '').slice(0, 200),
          inputSchema: t.inputSchema || t.parameters || undefined,
          source: 'navigator.modelContext',
        });
      }
    }
    for (const sc of document.querySelectorAll('script[type="application/webmcp+json"]')) {
      try {
        const doc = JSON.parse(sc.textContent || '');
        const items = Array.isArray(doc) ? doc : Array.isArray(doc?.tools) ? doc.tools : [];
        for (const t of items) {
          if (!t || typeof t.name !== 'string' || seen.has(t.name)) continue;
          seen.add(t.name);
          out.push({
            origin,
            name: t.name,
            description: String(t.description || '').slice(0, 200),
            inputSchema: t.inputSchema || undefined,
            source: 'declarative',
          });
        }
      } catch {}
    }
    return out;
  })()`).catch(() => []);
  return Array.isArray(raw) ? raw : [];
}

/** Invoke a WebMCP tool registered on the active page. */
export async function invokeWebMcp(browser: Browser, name: string, input: Record<string, unknown> = {}): Promise<unknown> {
  return browser.evaluate(`(async () => {
    const mc = navigator.modelContext || window.modelContext;
    if (!mc) throw new Error('page does not expose navigator.modelContext (WebMCP)');
    if (typeof mc.callTool === 'function') return await mc.callTool(${JSON.stringify(name)}, ${JSON.stringify(input)});
    if (typeof mc.invoke === 'function') return await mc.invoke(${JSON.stringify(name)}, ${JSON.stringify(input)});
    if (typeof mc.executeTool === 'function') return await mc.executeTool(${JSON.stringify(name)}, ${JSON.stringify(input)});
    const list = typeof mc.listTools === 'function' ? await mc.listTools() : Array.isArray(mc.tools) ? mc.tools : [];
    const found = (list || []).find((t) => t && t.name === ${JSON.stringify(name)});
    if (found && typeof found.execute === 'function') return await found.execute(${JSON.stringify(input)});
    throw new Error('WebMCP tool not found or not invocable: ' + ${JSON.stringify(name)});
  })()`);
}

export function formatWebMcpList(tools: WebMcpTool[]): string {
  if (!tools.length) return "(no WebMCP tools on this page)";
  return tools.map((t) => `[${t.origin}] ${t.name}: ${t.description || "(no description)"}\n  run: mb webmcp invoke ${t.name} '{}'`).join("\n");
}
