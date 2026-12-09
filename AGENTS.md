# AGENTS.md — monad-browser

Instructions and engineering guardrails for coding agents working in this repository.

## Project Overview

`monad-browser` (`mb`) is a zero-runtime-dependency headless browser CLI, Watch 2.0 engine, encrypted Auth Vault, Saved Flows runner, and MCP server built directly on raw Chrome DevTools Protocol (CDP).

- **TypeScript core:** `src/` → compiled to `dist/` (`npm run build`, `npm run typecheck`)
- **Native thin clients:** `native/c/mb.c` (C11, primary) and `native/main.go` (Go)
- **Launcher:** `bin/mb` (resolves native binary with automatic Node fallback on `ENOENT`, exit `127`, or `SIGILL`)
- **Tests:** `test/` (`npm test`, `node --test test/watch.test.mjs`, `node --test test/v03.test.mjs`)

## Mandatory Pre-Push / Pre-Release Sync Rule

Before **any** commit, push, or release that changes CLI flags, commands, env vars, watch/auth/flow/MCP behavior, or version numbers, you **MUST** review and update every surface that documents or exposes the change:

1. **Markdown documentation:** `README.md` (CLI examples, env var table, status/changelog) and `BENCHMARK.md` (if performance characteristics changed) and this `AGENTS.md` (if repo rules changed).
2. **Built-in Agent Skills:** `src/skill.ts` (`SKILL_MD`, `WATCH_SKILL`, `AUTH_SKILL`, `FLOWS_SKILL`) so `mb skills get ...` and `mb install-skill` stay accurate.
3. **MCP Server:** `src/mcp.ts` (tool schemas, descriptions, instructions, and local command forwarding).
4. **CLI Help & Usage:** `src/help.ts`, `src/watch-usage.ts`, and command flag allowlists (`WATCH_KNOWN_FLAGS` in `src/watch-cli.ts`, flag tables in `src/commands.ts` / `src/main.ts`).
5. **Version & Tests:** Keep `package.json`, `package-lock.json`, and version assertions in `test/v03.test.mjs` in sync (`src/version.ts` reads from `package.json`).

Never push a behavioral or CLI change with stale `.md`, skill, MCP, or `--help` text.

## Build & Verification Checklist

Run before pushing:

```bash
npm run typecheck
npm run build
node --test test/watch.test.mjs
```

Run full integration tests (when Chrome is available):

```bash
npm test
```

## Release Automation (GitHub Release + npm)

Releases are fully automated via `.github/workflows/release.yml` on pushing a `v*` tag:

1. Ensure `package.json`, `package-lock.json`, and `test/v03.test.mjs` match the target version `X.Y.Z`.
2. Commit and push to `main`.
3. Create and push the matching tag:
   ```bash
   git tag vX.Y.Z
   git push origin main vX.Y.Z
   ```
4. The workflow builds all 5 C11 native binaries (`linux-amd64`, `linux-arm64`, `darwin-arm64`, `darwin-amd64`, `windows-amd64.exe`), runs `npm run typecheck` and `npm test`, smoke-tests the tarball, publishes to **npm**, and creates the **GitHub Release** with `SHA256SUMS.txt`.

## Key Engineering Guardrails

- **Zero runtime dependencies:** Do not add runtime packages to `dependencies` in `package.json`.
- **Linux x64 ISA baseline:** Always compile `linux-amd64` native binaries with `-march=x86-64 -mtune=generic` (no `x86-64-v2/v3/v4` notes) so virtualized/older VPS CPUs never hit `CPU ISA level is lower than required`.
- **Never store plaintext secrets:** Auth credentials, session cookies, and captured API `Authorization` / token headers must remain encrypted via `src/auth.ts` (AES-256-GCM) and never appear in `watches.json` or stdout.
- **SPA-safe resource blocking:** When intercepting `Stylesheet` requests in non-visual watch renders, fulfill with an empty `200 text/css` response (`Fetch.fulfillRequest`) rather than failing with `BlockedByClient`, so webpack/Vite/Vue CSS chunk loaders do not throw `CSS_CHUNK_LOAD_FAILED`.
