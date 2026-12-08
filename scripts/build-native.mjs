// Build the native thin client:
// - `--c` or when Go is unavailable: compiles ultra-lightweight C11 binary (~40 KB, ~1.5 ms startup)
//   for the host platform using cc/clang/gcc (or cl on Windows).
// - Default when Go is available (e.g. CI cross-compile): builds Go binaries for all release targets,
//   or `--host` builds only the current host platform via C11 (falling back to Go).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeBinaryPath } from "./native-name.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "bin", "native");
mkdirSync(outDir, { recursive: true });

if (process.env.MONAD_SKIP_NATIVE_BUILD === "1") {
  console.log("build:native: skipped (MONAD_SKIP_NATIVE_BUILD=1; using prebuilt bin/native/)");
  process.exit(0);
}

const forceGo = process.argv.includes("--go");
const hostOnly = process.argv.includes("--host") || process.argv.includes("--c");

function hasCmd(cmd, arg = "--version") {
  const r = spawnSync(cmd, [arg], { stdio: "ignore", windowsHide: true });
  return !r.error && r.status === 0;
}

function buildHostC() {
  const out = nativeBinaryPath(root, process.platform, process.arch);
  if (!out) return false;
  const src = join(root, "native", "c", "mb.c");
  if (!existsSync(src)) return false;
  if (process.platform === "win32") {
    const cc = hasCmd("clang") ? "clang" : hasCmd("gcc") ? "gcc" : null;
    if (!cc) return false;
    const r = spawnSync(cc, ["-O2", "-Wall", "-Wextra", "-o", out, src], { stdio: "inherit" });
    if (r.status !== 0) return false;
  } else {
    const cc = hasCmd("cc") ? "cc" : hasCmd("clang") ? "clang" : hasCmd("gcc") ? "gcc" : null;
    if (!cc) return false;
    // Baseline x86-64 so the binary runs on older/virtualized CPUs (#9).
    const isa = process.platform === "linux" && process.arch === "x64" ? ["-march=x86-64", "-mtune=generic"] : [];
    const r = spawnSync(cc, ["-std=c11", "-O2", ...isa, "-Wall", "-Wextra", "-o", out, src], { stdio: "inherit" });
    if (r.status !== 0) return false;
    if (process.platform === "darwin" && hasCmd("strip")) {
      spawnSync("strip", ["-x", out], { stdio: "ignore" });
    } else if (process.platform === "linux" && hasCmd("strip")) {
      spawnSync("strip", [out], { stdio: "ignore" });
    }
  }
  const kb = Math.round(statSync(out).size / 1024);
  console.log(`built C11 thin client: ${out} (${kb} KB)`);
  return true;
}

if (hostOnly && !forceGo) {
  if (buildHostC()) process.exit(0);
}

const goBin = process.platform === "win32" ? "go.exe" : "go";
if (!forceGo && !hasCmd(goBin, "version")) {
  if (buildHostC()) process.exit(0);
  console.error("build:native: neither cc/clang nor go found on PATH.");
  process.exit(1);
}

const targets = [["linux", "amd64"], ["linux", "arm64"], ["darwin", "amd64"], ["darwin", "arm64"]];
for (const [goos, goarch] of targets) {
  const out = join(outDir, `mb-${goos}-${goarch}`);
  const r = spawnSync(goBin, ["build", "-trimpath", "-ldflags=-s -w", "-o", out, "."], {
    cwd: join(root, "native"),
    stdio: "inherit",
    env: { ...process.env, CGO_ENABLED: "0", GOOS: goos, GOARCH: goarch, GOAMD64: "v1" },
  });
  if (r.error) {
    console.error(`build:native: could not run go (${r.error.message}).`);
    process.exit(1);
  }
  if (r.status !== 0) process.exit(r.status ?? 1);
  if (!existsSync(out) && existsSync(`${out}.exe`)) renameSync(`${out}.exe`, out);
}
