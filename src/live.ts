// Lightweight zero-dependency Live View & Remote Human Handoff UI (`mb live`).
// Streams CDP Page.startScreencast frames over a local RFC 6455 WebSocket on 127.0.0.1 and forwards
// pointer + keyboard input back to Chrome so you can watch agents or solve 2FA/CAPTCHA in a browser tab.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import type { Browser } from "./browser.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function isLoopbackHost(host?: string): boolean {
  if (!host) return false;
  const h = host.toLowerCase().replace(/:\d+$/, "");
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]";
}

function sameOriginCheck(req: IncomingMessage): boolean {
  const host = req.headers.host;
  if (!isLoopbackHost(host)) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return u.host.toLowerCase() === host!.toLowerCase();
  } catch { return false; }
}

function encodeWsFrame(payload: string): Buffer {
  const data = Buffer.from(payload, "utf8");
  const len = data.length;
  let head: Buffer;
  if (len < 126) {
    head = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x81; head[1] = 126; head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, data]);
}

// Client messages are small mouse/keyboard JSON; anything larger is dropped with the connection.
const MAX_WS_MESSAGE_BYTES = 64 * 1024;
// Skip screencast frames for a client whose socket already buffers this much (slow viewer).
const MAX_CLIENT_BACKLOG_BYTES = 4 * 1024 * 1024;

function decodeWsFrames(buf: Buffer): { messages: string[]; rest: Buffer; tooLarge?: boolean } {
  const messages: string[] = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    const b0 = buf[off];
    const b1 = buf[off + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let pos = off + 2;
    if (len === 126) { if (pos + 2 > buf.length) break; len = buf.readUInt16BE(pos); pos += 2; }
    else if (len === 127) { if (pos + 8 > buf.length) break; len = Number(buf.readBigUInt64BE(pos)); pos += 8; }
    if (len > MAX_WS_MESSAGE_BYTES) return { messages, rest: Buffer.alloc(0), tooLarge: true };
    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + len > buf.length) break;
    const payload = Buffer.alloc(len);
    if (masked) {
      const mask = buf.subarray(pos, pos + 4);
      pos += 4;
      for (let i = 0; i < len; i++) payload[i] = buf[pos + i] ^ mask[i & 3];
    } else {
      buf.copy(payload, 0, pos, pos + len);
    }
    off = pos + len;
    if (opcode === 0x1) messages.push(payload.toString("utf8"));
    else if (opcode === 0x8) return { messages, rest: Buffer.alloc(0) };
  }
  return { messages, rest: buf.subarray(off) };
}

const LIVE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>monad-browser live</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: #0d1117; color: #e6edf3; font: 13px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; display: flex; flex-direction: column; height: 100vh; }
  header { display: flex; gap: 8px; align-items: center; padding: 8px 12px; background: #161b22; border-bottom: 1px solid #30363d; }
  header b { color: #58a6ff; }
  input { flex: 1; background: #0d1117; color: #e6edf3; border: 1px solid #30363d; border-radius: 6px; padding: 5px 10px; font: inherit; }
  button { background: #21262d; color: #e6edf3; border: 1px solid #30363d; border-radius: 6px; padding: 5px 10px; cursor: pointer; font: inherit; }
  button:hover { background: #30363d; }
  #status { color: #3fb950; font-size: 12px; }
  main { flex: 1; display: flex; align-items: center; justify-content: center; overflow: auto; padding: 12px; }
  #view { max-width: 100%; max-height: 100%; border: 1px solid #30363d; border-radius: 6px; cursor: crosshair; outline: none; background: #000; }
</style></head><body>
<header>
  <b>monad-browser</b>
  <button id="back">&larr;</button><button id="fwd">&rarr;</button><button id="rel">&#8635;</button>
  <input id="url" placeholder="https://..." />
  <button id="go">Go</button>
  <span id="status">connecting...</span>
</header>
<main><img id="view" tabindex="0" draggable="false" alt="live viewport" /></main>
<script>
const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
const img = document.getElementById('view');
const urlInput = document.getElementById('url');
const statusEl = document.getElementById('status');
let meta = { w: 1280, h: 800 };
const send = (m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
ws.onopen = () => { statusEl.textContent = 'live'; };
ws.onclose = () => { statusEl.textContent = 'disconnected'; statusEl.style.color = '#f85149'; };
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.type === 'frame') {
    img.src = 'data:image/jpeg;base64,' + m.data;
    if (m.w && m.h) meta = { w: m.w, h: m.h };
  } else if (m.type === 'info') {
    if (document.activeElement !== urlInput) urlInput.value = m.url || '';
    document.title = 'monad-browser — ' + (m.title || 'live');
  }
};
const coords = (ev) => {
  const r = img.getBoundingClientRect();
  return { x: Math.round((ev.clientX - r.left) * (meta.w / Math.max(1, r.width))), y: Math.round((ev.clientY - r.top) * (meta.h / Math.max(1, r.height))) };
};
img.addEventListener('mousedown', (ev) => { img.focus(); ev.preventDefault(); const p = coords(ev); send({ type: 'mouse', event: 'mousePressed', ...p, button: ev.button === 2 ? 'right' : ev.button === 1 ? 'middle' : 'left' }); });
img.addEventListener('mouseup', (ev) => { const p = coords(ev); send({ type: 'mouse', event: 'mouseReleased', ...p, button: ev.button === 2 ? 'right' : ev.button === 1 ? 'middle' : 'left' }); });
img.addEventListener('mousemove', (ev) => { if (ev.buttons) { const p = coords(ev); send({ type: 'mouse', event: 'mouseMoved', ...p }); } });
img.addEventListener('wheel', (ev) => { ev.preventDefault(); const p = coords(ev); send({ type: 'wheel', ...p, dx: ev.deltaX, dy: ev.deltaY }); }, { passive: false });
img.addEventListener('contextmenu', (ev) => ev.preventDefault());
img.addEventListener('keydown', (ev) => {
  ev.preventDefault();
  send({ type: 'key', key: ev.key, code: ev.code, keyCode: ev.keyCode, ctrl: ev.ctrlKey, alt: ev.altKey, shift: ev.shiftKey, meta: ev.metaKey });
});
document.getElementById('go').onclick = () => send({ type: 'goto', url: urlInput.value });
urlInput.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') send({ type: 'goto', url: urlInput.value }); });
document.getElementById('back').onclick = () => send({ type: 'nav', action: 'back' });
document.getElementById('fwd').onclick = () => send({ type: 'nav', action: 'forward' });
document.getElementById('rel').onclick = () => send({ type: 'nav', action: 'reload' });
</script></body></html>`;

export type LiveServerHandle = {
  url: string;
  port: number;
  stop: () => Promise<void>;
};

export async function startLiveView(browser: Browser, port = 4848): Promise<LiveServerHandle> {
  const clients = new Set<Duplex>();
  let screencastActive = false;
  let offFrame: (() => void) | undefined;

  const broadcast = (obj: { type: string; [key: string]: unknown }) => {
    const frame = encodeWsFrame(JSON.stringify(obj));
    for (const c of clients) {
      if (obj.type === "frame" && c.writableLength > MAX_CLIENT_BACKLOG_BYTES) continue;
      try { c.write(frame); } catch { clients.delete(c); }
    }
  };

  const ensureScreencast = async () => {
    if (screencastActive || !clients.size) return;
    screencastActive = true;
    const sid = browser.currentTabSessionId();
    offFrame = browser.cdp.on("Page.screencastFrame", (p, evSid) => {
      if (evSid !== sid) return;
      void browser.cdp.send("Page.screencastFrameAck", { sessionId: p.sessionId }, sid).catch(() => {});
      broadcast({ type: "frame", data: p.data, w: p.metadata?.deviceWidth ?? 1280, h: p.metadata?.deviceHeight ?? 800 });
    });
    await browser.send("Page.startScreencast", { format: "jpeg", quality: 65, everyNthFrame: 1 }).catch(() => {});
    const info = browser.fastInfo();
    broadcast({ type: "info", ...info });
  };

  const stopScreencast = async () => {
    if (!screencastActive) return;
    screencastActive = false;
    offFrame?.();
    offFrame = undefined;
    await browser.send("Page.stopScreencast", {}).catch(() => {});
  };

  const handleClientMessage = async (raw: string) => {
    let m: any;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.type === "mouse") {
      const btn = m.button || "left";
      const buttons = m.event === "mousePressed" ? (btn === "left" ? 1 : btn === "right" ? 2 : 4) : 0;
      await browser.send("Input.dispatchMouseEvent", { type: m.event, x: Number(m.x) || 0, y: Number(m.y) || 0, button: btn, buttons, clickCount: 1 }).catch(() => {});
    } else if (m.type === "wheel") {
      await browser.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: Number(m.x) || 0, y: Number(m.y) || 0, deltaX: Number(m.dx) || 0, deltaY: Number(m.dy) || 0 }).catch(() => {});
    } else if (m.type === "key") {
      const mods = (m.alt ? 1 : 0) | (m.ctrl ? 2 : 0) | (m.meta ? 4 : 0) | (m.shift ? 8 : 0);
      const printable = typeof m.key === "string" && m.key.length === 1 && !(mods & ~8);
      await browser.send("Input.dispatchKeyEvent", {
        type: printable ? "keyDown" : "rawKeyDown", key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode,
        modifiers: mods, text: printable ? m.key : undefined, unmodifiedText: printable ? m.key : undefined,
      }).catch(() => {});
      await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode, modifiers: mods }).catch(() => {});
    } else if (m.type === "goto" && typeof m.url === "string" && m.url.trim()) {
      await browser.goto(m.url.trim()).catch(() => {});
      broadcast({ type: "info", ...browser.fastInfo() });
    } else if (m.type === "nav") {
      if (m.action === "back") await browser.back().catch(() => {});
      else if (m.action === "forward") await browser.forward().catch(() => {});
      else if (m.action === "reload") await browser.reload().catch(() => {});
      broadcast({ type: "info", ...browser.fastInfo() });
    }
  };

  const server: Server = createServer((req, res) => {
    if (!sameOriginCheck(req)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("forbidden");
      return;
    }
    if (req.url === "/api/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...browser.fastInfo(), tabs: browser.listTabs() }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(LIVE_HTML);
  });

  server.on("upgrade", (req, socket) => {
    if (req.url !== "/ws" || !sameOriginCheck(req)) { socket.destroy(); return; }
    const key = req.headers["sec-websocket-key"];
    if (!key || typeof key !== "string") { socket.destroy(); return; }
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    clients.add(socket);
    void ensureScreencast();
    let buf: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const { messages, rest, tooLarge } = decodeWsFrames(buf);
      if (tooLarge || rest.length > MAX_WS_MESSAGE_BYTES + 14) { socket.destroy(); return; }
      buf = rest;
      for (const m of messages) void handleClientMessage(m);
    });
    const drop = () => {
      clients.delete(socket);
      if (!clients.size) void stopScreencast();
    };
    socket.on("close", drop);
    socket.on("error", drop);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    async stop() {
      await stopScreencast();
      for (const c of clients) c.destroy();
      clients.clear();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
