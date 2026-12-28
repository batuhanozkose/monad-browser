// Encrypted Authentication Vault (AES-256-GCM) + human-in-the-loop `auth capture`.
// Passwords and session tokens stay encrypted at rest (0o600) and never enter LLM context.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { Browser, sleep, type SavedState } from "./browser.js";
import { matchGlob } from "./diff.js";
import { ActionError } from "./errors.js";
import { stateDir } from "./paths.js";

export type VaultKind = "credentials" | "session" | "hybrid";

export type VaultPayload = {
  name: string;
  kind: VaultKind;
  url: string;
  origin: string;
  username?: string;
  password?: string;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  successSelector?: string;
  headers?: Record<string, string>;
  state?: SavedState;
  createdAt: string;
  updatedAt: string;
};

export type VaultMetadata = {
  name: string;
  kind: VaultKind;
  url: string;
  origin: string;
  username?: string;
  hasPassword: boolean;
  hasState: boolean;
  cookieCount: number;
  originCount: number;
  headerKeys: string[];
  createdAt: string;
  updatedAt: string;
};

export type EncryptedBlob = {
  v: 1;
  alg: "aes-256-gcm";
  iv: string;
  tag: string;
  data: string;
};

export type RotateVaultKeyResult = {
  rotated: true;
  vaultEntries: number;
  watchApiAuthEntries: number;
  keyPath: string;
};

export const vaultDir = () => join(stateDir(), "vault");
export const vaultKeyPath = () => join(stateDir(), ".vault-key");

export function assertAuthName(name: string): string {
  const clean = name.trim();
  if (!clean || !/^[A-Za-z0-9_.-]{1,64}$/.test(clean) || clean.includes("..")) {
    throw new Error(`invalid auth profile name: "${name}" (use letters, digits, _, -, .)`);
  }
  return clean;
}

function parseKey(raw: string, source: string): Buffer {
  const s = raw.trim();
  if (/^[0-9a-f]{64}$/i.test(s)) return Buffer.from(s, "hex");
  const b = Buffer.from(s, "base64");
  if (b.length === 32) return b;
  throw new Error(`invalid encryption key in ${source}: expected 32 bytes (64 hex chars or base64); refusing to overwrite`);
}

function getEncryptionKey(): Buffer {
  const envKey = process.env.MONAD_ENCRYPTION_KEY;
  if (envKey !== undefined && envKey.trim() !== "") {
    return parseKey(envKey, "MONAD_ENCRYPTION_KEY");
  }
  const keyPath = vaultKeyPath();
  if (existsSync(keyPath)) {
    return parseKey(readFileSync(keyPath, "utf8"), keyPath);
  }
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  writeFileSync(keyPath, key.toString("hex") + "\n", { mode: 0o600 });
  if (process.platform !== "win32") try { chmodSync(keyPath, 0o600); } catch { /* ignore */ }
  return key;
}

function encryptJsonWithKey(obj: unknown, key: Buffer): EncryptedBlob {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plain = Buffer.from(JSON.stringify(obj), "utf8");
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { v: 1, alg: "aes-256-gcm", iv: iv.toString("base64"), tag: tag.toString("base64"), data: enc.toString("base64") };
}

function decryptJsonWithKey<T>(blob: EncryptedBlob, key: Buffer): T {
  if (!blob || blob.v !== 1 || blob.alg !== "aes-256-gcm") throw new Error("corrupt or unsupported vault entry");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(blob.iv, "base64"));
  decipher.setAuthTag(Buffer.from(blob.tag, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(blob.data, "base64")), decipher.final()]);
  return JSON.parse(plain.toString("utf8")) as T;
}

export function encryptJson(obj: unknown): EncryptedBlob {
  return encryptJsonWithKey(obj, getEncryptionKey());
}

export function decryptJson<T>(blob: EncryptedBlob): T {
  return decryptJsonWithKey<T>(blob, getEncryptionKey());
}

/**
 * Rotate `~/.monad-browser/.vault-key` and atomically re-encrypt all vault profiles
 * (`vault/*.enc.json`) and cached watch API auth headers (`watch-cache/*.api-auth.enc.json`).
 */
export function rotateVaultKey(): RotateVaultKeyResult {
  const envKey = process.env.MONAD_ENCRYPTION_KEY;
  if (envKey !== undefined && envKey.trim() !== "") {
    throw new Error("cannot rotate MONAD_ENCRYPTION_KEY from environment; unset MONAD_ENCRYPTION_KEY to manage .vault-key");
  }
  const dir = stateDir();
  const keyPath = vaultKeyPath();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") try { chmodSync(dir, 0o700); } catch { /* ignore */ }

  const vDir = vaultDir();
  const watchCacheDir = join(dir, "watch-cache");
  const vaultFiles = existsSync(vDir)
    ? readdirSync(vDir).filter((f) => f.endsWith(".enc.json")).map((f) => join(vDir, f))
    : [];
  const watchApiFiles = existsSync(watchCacheDir)
    ? readdirSync(watchCacheDir).filter((f) => f.endsWith(".api-auth.enc.json")).map((f) => join(watchCacheDir, f))
    : [];
  const allTargets = [...vaultFiles, ...watchApiFiles];

  const oldKey = existsSync(keyPath)
    ? parseKey(readFileSync(keyPath, "utf8"), keyPath)
    : (allTargets.length > 0 ? (() => { throw new Error(`missing ${keyPath}; cannot decrypt existing encrypted files`); })() : undefined);

  // Decrypt everything first so a corrupt entry aborts cleanly before modifying any file.
  const decrypted: { path: string; payload: unknown; pretty: boolean }[] = [];
  for (const p of vaultFiles) {
    const raw = JSON.parse(readFileSync(p, "utf8")) as EncryptedBlob;
    decrypted.push({ path: p, payload: decryptJsonWithKey(raw, oldKey!), pretty: true });
  }
  for (const p of watchApiFiles) {
    const raw = JSON.parse(readFileSync(p, "utf8")) as EncryptedBlob;
    decrypted.push({ path: p, payload: decryptJsonWithKey(raw, oldKey!), pretty: false });
  }

  const newKey = randomBytes(32);
  const stamp = `${process.pid}-${Date.now()}`;
  const staged: { tmp: string; target: string }[] = [];
  const tmpKey = `${keyPath}.rot-${stamp}`;
  try {
    for (const item of decrypted) {
      const enc = encryptJsonWithKey(item.payload, newKey);
      const body = item.pretty ? JSON.stringify(enc, null, 2) + "\n" : JSON.stringify(enc) + "\n";
      const tmp = `${item.path}.rot-${stamp}`;
      writeFileSync(tmp, body, { mode: 0o600 });
      if (process.platform !== "win32") try { chmodSync(tmp, 0o600); } catch { /* ignore */ }
      staged.push({ tmp, target: item.path });
    }
    writeFileSync(tmpKey, newKey.toString("hex") + "\n", { mode: 0o600 });
    if (process.platform !== "win32") try { chmodSync(tmpKey, 0o600); } catch { /* ignore */ }

    renameSync(tmpKey, keyPath);
    if (process.platform !== "win32") try { chmodSync(keyPath, 0o600); } catch { /* ignore */ }
    for (const s of staged) {
      renameSync(s.tmp, s.target);
      if (process.platform !== "win32") try { chmodSync(s.target, 0o600); } catch { /* ignore */ }
    }
  } catch (err) {
    try { rmSync(tmpKey, { force: true }); } catch { /* ignore */ }
    for (const s of staged) { try { rmSync(s.tmp, { force: true }); } catch { /* ignore */ } }
    throw err;
  }

  return {
    rotated: true,
    vaultEntries: vaultFiles.length,
    watchApiAuthEntries: watchApiFiles.length,
    keyPath,
  };
}

function entryPath(name: string): string {
  return join(vaultDir(), `${assertAuthName(name)}.enc.json`);
}

function writeVaultEntry(entry: VaultPayload) {
  mkdirSync(vaultDir(), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") try { chmodSync(vaultDir(), 0o700); } catch { /* ignore */ }
  const p = entryPath(entry.name);
  writeFileSync(p, JSON.stringify(encryptJson(entry), null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") try { chmodSync(p, 0o600); } catch { /* ignore */ }
}

export function getVaultEntry(name: string): VaultPayload {
  const p = entryPath(name);
  if (!existsSync(p)) throw new Error(`no auth profile named "${name}"`);
  return decryptJson<VaultPayload>(JSON.parse(readFileSync(p, "utf8")));
}

export function hasVaultEntry(name: string): boolean {
  try { return existsSync(entryPath(name)); } catch { return false; }
}

export function toMetadata(e: VaultPayload): VaultMetadata {
  return {
    name: e.name,
    kind: e.kind,
    url: e.url,
    origin: e.origin,
    username: e.username,
    hasPassword: !!e.password,
    hasState: !!e.state,
    cookieCount: e.state?.cookies?.length ?? 0,
    originCount: e.state?.origins?.length ?? 0,
    headerKeys: Object.keys(e.headers ?? {}),
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
  };
}

function normalizeUrlWithOrigin(raw: string): { url: string; origin: string } {
  const s = /^https?:\/\//i.test(raw) ? raw : (/^(localhost|127\.|\[::1\])/.test(raw) ? `http://${raw}` : `https://${raw}`);
  const u = new URL(s);
  return { url: u.href, origin: u.origin };
}

export function saveAuthCredentials(opts: {
  name: string;
  url: string;
  username: string;
  password: string;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  successSelector?: string;
  headers?: Record<string, string>;
}): VaultMetadata {
  const name = assertAuthName(opts.name);
  const { url, origin } = normalizeUrlWithOrigin(opts.url);
  const now = new Date().toISOString();
  let existing: VaultPayload | undefined;
  try { existing = getVaultEntry(name); } catch { /* new */ }
  const entry: VaultPayload = {
    name,
    kind: existing?.state ? "hybrid" : "credentials",
    url,
    origin,
    username: opts.username,
    password: opts.password,
    usernameSelector: opts.usernameSelector ?? existing?.usernameSelector,
    passwordSelector: opts.passwordSelector ?? existing?.passwordSelector,
    submitSelector: opts.submitSelector ?? existing?.submitSelector,
    successSelector: opts.successSelector ?? existing?.successSelector,
    headers: opts.headers ?? existing?.headers,
    state: existing?.state,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  writeVaultEntry(entry);
  return toMetadata(entry);
}

export function saveAuthSession(nameRaw: string, urlRaw: string, state: SavedState, headers?: Record<string, string>): VaultMetadata {
  const name = assertAuthName(nameRaw);
  const { url, origin } = normalizeUrlWithOrigin(urlRaw);
  const now = new Date().toISOString();
  let existing: VaultPayload | undefined;
  try { existing = getVaultEntry(name); } catch { /* new */ }
  const entry: VaultPayload = {
    ...existing,
    name,
    kind: existing?.password ? "hybrid" : "session",
    url,
    origin,
    headers: headers ?? existing?.headers,
    state,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  writeVaultEntry(entry);
  return toMetadata(entry);
}

export function listAuthProfiles(): VaultMetadata[] {
  const dir = vaultDir();
  if (!existsSync(dir)) return [];
  const out: VaultMetadata[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".enc.json")) continue;
    try {
      const e = decryptJson<VaultPayload>(JSON.parse(readFileSync(join(dir, f), "utf8")));
      out.push(toMetadata(e));
    } catch { /* unreadable entry */ }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function deleteAuthProfile(name: string): string {
  const clean = assertAuthName(name);
  const p = entryPath(clean);
  if (!existsSync(p)) throw new Error(`no auth profile named "${clean}"`);
  rmSync(p, { force: true });
  return clean;
}

/**
 * Interactive human-in-the-loop auth capture: opens a visible Chrome window to `url`, lets the user
 * complete SSO / OAuth / 2FA / Passkey / CAPTCHA manually, then captures ALL origins' cookies and
 * storage into the encrypted vault.
 */
export async function captureAuthSession(opts: {
  name: string;
  url: string;
  waitUrl?: string;
  waitSelector?: string;
  timeoutMs?: number;
  cdpEndpoint?: string;
  executable?: string;
  profileDir?: string;
  headers?: Record<string, string>;
}): Promise<VaultMetadata> {
  const name = assertAuthName(opts.name);
  const { url } = normalizeUrlWithOrigin(opts.url);
  const browser = new Browser({
    cdpEndpoint: opts.cdpEndpoint,
    executable: opts.executable,
    userDataDir: opts.profileDir,
    headful: !opts.cdpEndpoint,
    headers: opts.headers,
  });
  await browser.start();
  try {
    await browser.goto(url);
    const timeoutMs = opts.timeoutMs ?? 300_000;
    const deadline = Date.now() + timeoutMs;

    if (opts.waitUrl || opts.waitSelector) {
      process.stderr.write(`auth capture "${name}": complete login in the browser window (waiting automatically)...\n`);
      while (Date.now() < deadline) {
        const info = await browser.info().catch(() => ({ url: "", title: "" }));
        const urlOk = !opts.waitUrl || matchGlob(info.url, opts.waitUrl);
        const selOk = !opts.waitSelector || await browser.isVisible(opts.waitSelector).catch(() => false);
        if (urlOk && selOk) break;
        await sleep(250);
      }
      if (Date.now() >= deadline) throw new Error(`auth capture timed out after ${timeoutMs} ms`);
    } else {
      process.stderr.write(`auth capture "${name}": sign in inside the browser window, then press Enter here to save encrypted session...\n`);
      await new Promise<void>((resolve) => {
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        rl.once("line", () => { rl.close(); resolve(); });
        rl.once("close", () => resolve());
      });
    }

    const state = await browser.saveState();
    const finalInfo = await browser.info().catch(() => ({ url, title: "" }));
    return saveAuthSession(name, finalInfo.url || url, state, opts.headers);
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Log into a site using a vault profile without exposing passwords to any agent.
 * If the vault has saved session state (and `forceCredentials` is false), restores it directly.
 * Otherwise fills username & password into verified visible inputs on the matching origin, submits,
 * and saves the freshly captured session back to the vault.
 */
export async function loginWithVault(
  browser: Browser,
  name: string,
  opts: { noNavigate?: boolean; forceCredentials?: boolean; timeoutMs?: number } = {},
): Promise<{ mode: "state" | "credentials"; cookies: number; origins: number; url: string }> {
  const entry = getVaultEntry(name);
  if (entry.headers && Object.keys(entry.headers).length) {
    await browser.setHeaders(entry.headers);
  }

  // Restore saved session state directly when available and credentials login wasn't forced.
  if (entry.state && !opts.forceCredentials) {
    const r = await browser.loadState(entry.state);
    if (!opts.noNavigate) await browser.goto(entry.url);
    const info = await browser.info().catch(() => ({ url: entry.url, title: "" }));
    return { mode: "state", cookies: r.cookies, origins: r.origins, url: info.url };
  }

  if (!entry.username || !entry.password) {
    throw new Error(`auth profile "${name}" has no saved credentials — run \`mb auth capture ${name} <url>\` or \`mb auth save ${name} ...\``);
  }

  if (opts.noNavigate) {
    const cur = await browser.info();
    let curOrigin = "";
    try { curOrigin = new URL(cur.url).origin; } catch { /* ignore */ }
    if (curOrigin !== entry.origin) {
      throw new ActionError("domain_blocked", `current origin (${curOrigin || "none"}) does not match credential origin (${entry.origin})`);
    }
  } else {
    await browser.goto(entry.url);
  }

  const deadline = Date.now() + (opts.timeoutMs ?? 15_000);
  const userSel = entry.usernameSelector || 'input[autocomplete="username"], input[type="email"], input[name*="email" i], input[name*="user" i], input[name*="login" i], input[type="text"]';
  const passSel = entry.passwordSelector || 'input[type="password"]';

  // Wait for at least the password or username field to become visible.
  let hasUser = false;
  let hasPass = false;
  while (Date.now() < deadline) {
    hasUser = await browser.isVisible(userSel).catch(() => false);
    hasPass = await browser.isVisible(passSel).catch(() => false);
    if (hasUser || hasPass) break;
    await sleep(100);
  }
  if (!hasUser && !hasPass) {
    throw new Error(`login form inputs did not appear on ${entry.url} (set --username-selector / --password-selector)`);
  }

  // Verify origin didn't redirect away before entering credentials!
  const beforeFill = await browser.info();
  try {
    if (new URL(beforeFill.url).origin !== entry.origin) {
      throw new ActionError("domain_blocked", `refusing to enter credentials on unexpected origin: ${beforeFill.url}`);
    }
  } catch (e) {
    if (e instanceof ActionError) throw e;
  }

  if (hasUser) {
    await browser.fill(userSel, entry.username);
  }
  // Support 2-step login flows (username -> Next -> password).
  if (!hasPass) {
    if (entry.submitSelector) await browser.click(entry.submitSelector);
    else await browser.submit(userSel);
    while (Date.now() < deadline) {
      if (await browser.isVisible(passSel).catch(() => false)) { hasPass = true; break; }
      await sleep(100);
    }
  }
  if (!hasPass) throw new Error(`password input (${passSel}) did not appear`);

  const urlBeforeSubmit = (await browser.info().catch(() => ({ url: entry.url, title: "" }))).url;
  const cookiesBefore = (await browser.cookies().catch(() => [])).length;

  await browser.fill(passSel, entry.password);
  const submitSel = entry.submitSelector || 'button[type="submit"], input[type="submit"]';
  if (await browser.isVisible(submitSel).catch(() => false)) {
    await browser.click(submitSel);
  } else {
    await browser.submit(passSel);
  }

  if (entry.successSelector) {
    while (Date.now() < deadline) {
      if (await browser.isVisible(entry.successSelector).catch(() => false)) break;
      await sleep(100);
    }
  } else {
    const waitEnd = Math.min(deadline, Date.now() + 4000);
    while (Date.now() < waitEnd) {
      const curUrl = (await browser.info().catch(() => ({ url: urlBeforeSubmit, title: "" }))).url;
      const curCookies = (await browser.cookies().catch(() => [])).length;
      if (curUrl !== urlBeforeSubmit || curCookies > cookiesBefore) break;
      await sleep(50);
    }
    await browser.networkIdle(200, 3000).catch(() => {});
  }

  const freshState = await browser.saveState();
  const afterInfo = await browser.info().catch(() => ({ url: entry.url, title: "" }));
  saveAuthSession(entry.name, entry.url, freshState, entry.headers);
  return { mode: "credentials", cookies: freshState.cookies.length, origins: freshState.origins.length, url: afterInfo.url };
}

/** Build an RFC 6265 `Cookie` request header for `url` from saved CDP cookies (used by HTTP watch/flow/read). */
export function cookieHeaderForUrl(state: SavedState | undefined, url: string): string | undefined {
  if (!state?.cookies?.length) return undefined;
  let u: URL;
  try { u = new URL(url); } catch { return undefined; }
  const host = u.hostname.toLowerCase();
  const path = u.pathname || "/";
  const secure = u.protocol === "https:";
  const nowSec = Date.now() / 1000;
  const pairs: string[] = [];
  for (const c of state.cookies) {
    if (!c || typeof c.name !== "string") continue;
    if (c.secure && !secure) continue;
    if (typeof c.expires === "number" && c.expires > 0 && c.expires < nowSec) continue;
    const domain = String(c.domain ?? "").toLowerCase();
    const domainOk = domain.startsWith(".")
      ? host === domain.slice(1) || host.endsWith(domain)
      : host === domain || host.endsWith("." + domain);
    if (!domainOk) continue;
    const cPath = String(c.path ?? "/");
    const pathOk = path === cPath || path.startsWith(cPath.endsWith("/") ? cPath : cPath + "/") || cPath === "/";
    if (!pathOk) continue;
    pairs.push(`${c.name}=${c.value ?? ""}`);
  }
  return pairs.length ? pairs.join("; ") : undefined;
}
