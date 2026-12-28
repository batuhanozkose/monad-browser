// Hardened Linux systemd service generator and installer for `mb watch run`.
// Isolates the watch daemon under a dedicated non-root system user (`monad` by default).
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, posix, resolve } from "node:path";

export const DEFAULT_SERVICE_USER = "monad";
export const DEFAULT_SERVICE_HOME = "/var/lib/monad-browser";
export const DEFAULT_SERVICE_NAME = "monad-browser-watch";
export const DEFAULT_SERVICE_BIN = "/usr/local/bin/mb";
export const DEFAULT_SERVICE_BROWSER_IDLE = "60s";
export const SYSTEMD_UNIT_DIR = "/etc/systemd/system";
export const LEGACY_ROOT_STATE_DIR = "/root/.monad-browser";

export type WatchServiceOptions = {
  user?: string;
  group?: string;
  homeDir?: string;
  serviceName?: string;
  binPath?: string;
  browserIdle?: string;
  lowMemory?: boolean;
  outputPath?: string;
  print?: boolean;
  enable?: boolean;
};

export type WatchServiceResult = {
  dryRun: boolean;
  outputOnly: boolean;
  user: string;
  group: string;
  homeDir: string;
  serviceName: string;
  unitPath: string;
  binPath: string;
  unit: string;
  userCreated: boolean;
  enabled: boolean;
  legacyRootStateDetected: boolean;
};

export type WatchServiceDeps = {
  platform?: NodeJS.Platform;
  getuid?: () => number | undefined;
  exists?: (p: string) => boolean;
  mkdir?: (p: string, mode: number) => void;
  chmod?: (p: string, mode: number) => void;
  writeFile?: (p: string, content: string, mode: number) => void;
  unlink?: (p: string) => void;
  exec?: (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr: string; error?: Error };
  envPath?: string;
};

const POSIX_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const SERVICE_NAME_RE = /^[a-zA-Z0-9@._-]+$/;
const IDLE_DURATION_RE = /^(?:off|\d+(?:ms|s|m|h)?)$/;

function assertSafePath(label: string, value: string): string {
  if (!value.startsWith("/")) throw new Error(`${label} must be an absolute path: ${value}`);
  if (/[\0\r\n\s"'`\\]/.test(value)) throw new Error(`${label} contains unsafe characters: ${value}`);
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}

export function validateServiceOptions(opts: WatchServiceOptions = {}) {
  const user = (opts.user ?? DEFAULT_SERVICE_USER).trim();
  if (user === "root" || user === "0") {
    throw new Error(`refusing to configure watch service as root; use a dedicated non-root user such as "${DEFAULT_SERVICE_USER}"`);
  }
  if (!POSIX_USER_RE.test(user)) {
    throw new Error(`invalid system user name: ${user}`);
  }

  const group = (opts.group ?? user).trim();
  if (group === "root" || group === "0") {
    throw new Error(`refusing to configure watch service with group root; use a dedicated non-root group such as "${user}"`);
  }
  if (!POSIX_USER_RE.test(group)) {
    throw new Error(`invalid system group name: ${group}`);
  }

  const rawService = (opts.serviceName ?? DEFAULT_SERVICE_NAME).trim().replace(/\.service$/, "");
  if (!rawService || !SERVICE_NAME_RE.test(rawService) || rawService.includes("..")) {
    throw new Error(`invalid systemd service name: ${opts.serviceName ?? ""}`);
  }

  const homeDir = assertSafePath("home directory", (opts.homeDir ?? DEFAULT_SERVICE_HOME).trim());
  if (homeDir === "/" || homeDir === "/root" || homeDir.startsWith("/root/")) {
    throw new Error(`refusing to use "${homeDir}" as isolated service home directory; use a dedicated path such as "${DEFAULT_SERVICE_HOME}"`);
  }

  const binPath = opts.binPath ? assertSafePath("mb binary path", opts.binPath.trim()) : undefined;

  const browserIdle = (opts.browserIdle ?? DEFAULT_SERVICE_BROWSER_IDLE).trim();
  if (!IDLE_DURATION_RE.test(browserIdle)) {
    throw new Error(`invalid --browser-idle value: ${browserIdle} (expected e.g. 60s, 5m, 0, or off)`);
  }

  const lowMemory = opts.lowMemory !== false;

  return {
    user,
    group,
    serviceName: rawService,
    homeDir,
    binPath,
    browserIdle,
    lowMemory,
  };
}

export function resolveDefaultBinPath(deps: Pick<WatchServiceDeps, "exists" | "envPath"> = {}): string {
  const exists = deps.exists ?? existsSync;
  if (exists(DEFAULT_SERVICE_BIN)) return DEFAULT_SERVICE_BIN;
  const envPath = deps.envPath ?? process.env.PATH ?? "";
  for (const dir of envPath.split(":")) {
    if (!dir || !dir.startsWith("/")) continue;
    const candidate = join(dir, "mb");
    if (!/[\0\r\n\s"'`\\]/.test(candidate) && exists(candidate)) return candidate;
  }
  return DEFAULT_SERVICE_BIN;
}

export function renderSystemdUnit(opts: WatchServiceOptions = {}): string {
  const cfg = validateServiceOptions(opts);
  const binPath = cfg.binPath ?? DEFAULT_SERVICE_BIN;
  const execArgs = [`${binPath} watch run`, `--browser-idle ${cfg.browserIdle}`];
  if (cfg.lowMemory) execArgs.push("--low-memory");

  return [
    "[Unit]",
    "Description=Monad Browser Watch Scheduler",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `User=${cfg.user}`,
    `Group=${cfg.group}`,
    `WorkingDirectory=${cfg.homeDir}`,
    `Environment="HOME=${cfg.homeDir}"`,
    `ExecStart=${execArgs.join(" ")}`,
    "Restart=always",
    "RestartSec=10",
    "NoNewPrivileges=true",
    "PrivateTmp=true",
    "ProtectSystem=strict",
    "ProtectHome=true",
    `ReadWritePaths=${cfg.homeDir}`,
    "ProtectKernelTunables=true",
    "ProtectKernelModules=true",
    "ProtectControlGroups=true",
    "LockPersonality=true",
    "RestrictSUIDSGID=true",
    "RestrictRealtime=true",
    "UMask=0077",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

function defaultExec(cmd: string, args: string[]) {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    error: r.error,
  };
}

function runOrThrow(
  exec: NonNullable<WatchServiceDeps["exec"]>,
  cmd: string,
  args: string[],
): void {
  const r = exec(cmd, args);
  if (r.error) throw new Error(`failed to run ${cmd}: ${r.error.message}`);
  if (r.status !== 0) {
    const detail = (r.stderr || r.stdout || `exit code ${r.status}`).trim();
    throw new Error(`${cmd} ${args.join(" ")} failed: ${detail}`);
  }
}

export function installWatchService(
  opts: WatchServiceOptions = {},
  deps: WatchServiceDeps = {},
): WatchServiceResult {
  const cfg = validateServiceOptions(opts);
  const platform = deps.platform ?? process.platform;
  const getuid = deps.getuid ?? (() => process.getuid?.());
  const exists = deps.exists ?? existsSync;
  const mkdir = deps.mkdir ?? ((p, mode) => mkdirSync(p, { recursive: true, mode }));
  const chmod = deps.chmod ?? chmodSync;
  const writeFile = deps.writeFile ?? ((p, content, mode) => writeFileSync(p, content, { encoding: "utf8", mode }));
  const exec = deps.exec ?? defaultExec;

  const binPath = cfg.binPath ?? (opts.print ? DEFAULT_SERVICE_BIN : resolveDefaultBinPath(deps));
  const unit = renderSystemdUnit({ ...opts, binPath });
  const unitPath = opts.outputPath
    ? resolve(opts.outputPath)
    : posix.join(SYSTEMD_UNIT_DIR, `${cfg.serviceName}.service`);
  const legacyRootStateDetected = platform === "linux" && exists(LEGACY_ROOT_STATE_DIR);

  if (opts.print) {
    return {
      dryRun: true,
      outputOnly: false,
      user: cfg.user,
      group: cfg.group,
      homeDir: cfg.homeDir,
      serviceName: cfg.serviceName,
      unitPath,
      binPath,
      unit,
      userCreated: false,
      enabled: false,
      legacyRootStateDetected,
    };
  }

  if (opts.outputPath) {
    mkdir(dirname(unitPath), 0o755);
    writeFile(unitPath, unit, 0o644);
    return {
      dryRun: false,
      outputOnly: true,
      user: cfg.user,
      group: cfg.group,
      homeDir: cfg.homeDir,
      serviceName: cfg.serviceName,
      unitPath,
      binPath,
      unit,
      userCreated: false,
      enabled: false,
      legacyRootStateDetected,
    };
  }

  if (platform !== "linux") {
    throw new Error(`systemd service installation is only supported on Linux (detected: ${platform}); pass --print to inspect the unit template`);
  }

  if (getuid() !== 0) {
    throw new Error("installing the systemd service requires root privileges; run with `sudo mb watch install-service` (or pass --print to preview the unit file)");
  }

  let userCreated = false;
  const idCheck = exec("id", ["-u", cfg.user]);
  if (idCheck.error) throw new Error(`failed to check system user ${cfg.user}: ${idCheck.error.message}`);
  if (idCheck.status !== 0) {
    runOrThrow(exec, "useradd", [
      "--system",
      "--create-home",
      "--home-dir",
      cfg.homeDir,
      "--shell",
      "/usr/sbin/nologin",
      cfg.user,
    ]);
    userCreated = true;
  }

  mkdir(cfg.homeDir, 0o700);
  runOrThrow(exec, "chown", [`${cfg.user}:${cfg.group}`, cfg.homeDir]);
  chmod(cfg.homeDir, 0o700);

  mkdir(opts.outputPath ? dirname(unitPath) : posix.dirname(unitPath), 0o755);
  writeFile(unitPath, unit, 0o644);

  runOrThrow(exec, "systemctl", ["daemon-reload"]);
  let enabled = false;
  if (opts.enable !== false) {
    runOrThrow(exec, "systemctl", ["enable", "--now", `${cfg.serviceName}.service`]);
    enabled = true;
  }

  return {
    dryRun: false,
    outputOnly: false,
    user: cfg.user,
    group: cfg.group,
    homeDir: cfg.homeDir,
    serviceName: cfg.serviceName,
    unitPath,
    binPath,
    unit,
    userCreated,
    enabled,
    legacyRootStateDetected,
  };
}

export function formatInstallServiceResult(res: WatchServiceResult): string {
  if (res.dryRun) return res.unit.trimEnd();
  if (res.outputOnly) {
    return [
      `ok wrote hardened systemd unit -> ${res.unitPath}`,
      `  user: ${res.user}:${res.group}  home: ${res.homeDir}`,
    ].join("\n");
  }
  const lines = [
    `ok installed ${res.serviceName}.service -> ${res.unitPath}`,
    `  user: ${res.user}:${res.group} (${res.userCreated ? "created" : "existing"})`,
    `  home: ${res.homeDir} (mode 0700)`,
    `  bin:  ${res.binPath}`,
    `  systemd: ${res.enabled ? "reloaded, enabled and started" : "reloaded (not enabled; run systemctl enable --now " + res.serviceName + ".service)"}`,
  ];
  if (res.legacyRootStateDetected) {
    lines.push(
      `  note: detected existing root state at ${LEGACY_ROOT_STATE_DIR}; migrate it to ${res.homeDir}/.monad-browser (chown -R ${res.user}:${res.group}) and restart ${res.serviceName}.service`,
    );
  }
  return lines.join("\n");
}

export type UninstallWatchServiceResult = {
  serviceName: string;
  unitPath: string;
  stopped: boolean;
  removed: boolean;
};

export function uninstallWatchService(
  opts: { serviceName?: string } = {},
  deps: WatchServiceDeps = {},
): UninstallWatchServiceResult {
  const cfg = validateServiceOptions({ serviceName: opts.serviceName });
  const platform = deps.platform ?? process.platform;
  const getuid = deps.getuid ?? (() => process.getuid?.());
  const exists = deps.exists ?? existsSync;
  const unlink = deps.unlink ?? ((p) => rmSync(p, { force: true }));
  const exec = deps.exec ?? defaultExec;

  if (platform !== "linux") {
    throw new Error(`systemd service removal is only supported on Linux (detected: ${platform})`);
  }
  if (getuid() !== 0) {
    throw new Error("removing the systemd service requires root privileges; run with `sudo mb watch uninstall-service`");
  }

  const unitPath = posix.join(SYSTEMD_UNIT_DIR, `${cfg.serviceName}.service`);
  const disable = exec("systemctl", ["disable", "--now", `${cfg.serviceName}.service`]);
  const stopped = !disable.error && disable.status === 0;

  let removed = false;
  if (exists(unitPath)) {
    unlink(unitPath);
    removed = true;
  }

  runOrThrow(exec, "systemctl", ["daemon-reload"]);
  return {
    serviceName: cfg.serviceName,
    unitPath,
    stopped,
    removed,
  };
}

export function formatUninstallServiceResult(res: UninstallWatchServiceResult): string {
  const lines = [
    `ok uninstalled ${res.serviceName}.service (${res.removed ? `removed ${res.unitPath}` : "unit file already absent"})`,
    `  systemd: ${res.stopped ? "disabled and stopped" : "not active"}, daemon reloaded`,
    `  note: system user and state directory were preserved (remove manually if no longer needed)`,
  ];
  return lines.join("\n");
}
