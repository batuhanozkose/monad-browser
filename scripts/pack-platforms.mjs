// Generate lightweight per-platform optional npm packages (@monad-browser/<os>-<arch>)
// so each user downloads only their host binary (~40 KB C11 or ~2 MB Go) instead of all platforms.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const outBase = join(root, "dist-platforms");

const PLATFORMS = [
  { npmOs: "darwin", npmCpu: "arm64", file: "mb-darwin-arm64", pkgName: "@monad-browser/darwin-arm64" },
  { npmOs: "darwin", npmCpu: "x64", file: "mb-darwin-amd64", pkgName: "@monad-browser/darwin-x64" },
  { npmOs: "linux", npmCpu: "x64", file: "mb-linux-amd64", pkgName: "@monad-browser/linux-x64" },
  { npmOs: "linux", npmCpu: "arm64", file: "mb-linux-arm64", pkgName: "@monad-browser/linux-arm64" },
  { npmOs: "win32", npmCpu: "x64", file: "mb-windows-amd64.exe", pkgName: "@monad-browser/win32-x64" },
];

let built = 0;
for (const p of PLATFORMS) {
  const src = join(root, "bin", "native", p.file);
  if (!existsSync(src)) continue;
  const dir = join(outBase, `${p.npmOs}-${p.npmCpu}`);
  mkdirSync(join(dir, "bin"), { recursive: true });
  const dest = join(dir, "bin", p.file);
  copyFileSync(src, dest);
  if (p.npmOs !== "win32") chmodSync(dest, 0o755);
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    name: p.pkgName,
    version: pkg.version,
    description: `Prebuilt native thin client for monad-browser (${p.npmOs}/${p.npmCpu})`,
    license: pkg.license,
    repository: pkg.repository,
    os: [p.npmOs],
    cpu: [p.npmCpu],
    files: ["bin"],
  }, null, 2) + "\n");
  built++;
  console.log(`packaged ${p.pkgName}@${pkg.version} -> ${dir}`);
}
if (!built) console.log("no binaries found in bin/native; run `npm run build:native` first");
