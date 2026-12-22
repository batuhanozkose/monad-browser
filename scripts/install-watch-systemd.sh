#!/usr/bin/env bash
# Install a hardened systemd service for `mb watch run` isolated under a dedicated non-root user.
# Usage: sudo scripts/install-watch-systemd.sh [--print] [--user monad] [--home /var/lib/monad-browser]
#        [--service monad-browser-watch] [--bin /usr/local/bin/mb] [--browser-idle 60s] [--no-low-memory] [--no-enable]
set -euo pipefail

SERVICE_USER="monad"
SERVICE_GROUP=""
SERVICE_HOME="/var/lib/monad-browser"
SERVICE_NAME="monad-browser-watch"
SERVICE_BIN=""
BROWSER_IDLE="60s"
LOW_MEMORY=1
PRINT_ONLY=0
ENABLE_SERVICE=1

usage() {
  cat <<'EOF'
usage: sudo scripts/install-watch-systemd.sh [options]

options:
  --user <name>           dedicated non-root system user (default: monad)
  --group <name>          system group (default: same as --user)
  --home <dir>            isolated home/state directory (default: /var/lib/monad-browser)
  --service <name>        systemd service name (default: monad-browser-watch)
  --bin <path>            path to mb binary (default: /usr/local/bin/mb or auto-detected)
  --browser-idle <dur>    idle Chrome timeout for mb watch run (default: 60s)
  --no-low-memory         omit --low-memory from ExecStart
  --no-enable             write unit and reload systemd without enabling/starting it
  --print, --dry-run      print the rendered systemd unit and exit
  -h, --help              show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --user) SERVICE_USER="${2:?--user requires a value}"; shift 2 ;;
    --group) SERVICE_GROUP="${2:?--group requires a value}"; shift 2 ;;
    --home) SERVICE_HOME="${2:?--home requires a value}"; shift 2 ;;
    --service) SERVICE_NAME="${2:?--service requires a value}"; shift 2 ;;
    --bin) SERVICE_BIN="${2:?--bin requires a value}"; shift 2 ;;
    --browser-idle) BROWSER_IDLE="${2:?--browser-idle requires a value}"; shift 2 ;;
    --no-low-memory) LOW_MEMORY=0; shift ;;
    --no-enable) ENABLE_SERVICE=0; shift ;;
    --print|--dry-run) PRINT_ONLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
done

SERVICE_GROUP="${SERVICE_GROUP:-$SERVICE_USER}"
SERVICE_NAME="${SERVICE_NAME%.service}"

if [[ "$SERVICE_USER" == "root" || "$SERVICE_USER" == "0" ]]; then
  echo "error: refusing to configure watch service as root; use a dedicated non-root user such as \"monad\"" >&2
  exit 1
fi
if [[ "$SERVICE_GROUP" == "root" || "$SERVICE_GROUP" == "0" ]]; then
  echo "error: refusing to configure watch service with group root" >&2
  exit 1
fi
if [[ ! "$SERVICE_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]; then
  echo "error: invalid system user name: $SERVICE_USER" >&2
  exit 1
fi
if [[ ! "$SERVICE_GROUP" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]; then
  echo "error: invalid system group name: $SERVICE_GROUP" >&2
  exit 1
fi
if [[ ! "$SERVICE_NAME" =~ ^[a-zA-Z0-9@._-]+$ || "$SERVICE_NAME" == *".."* ]]; then
  echo "error: invalid systemd service name: $SERVICE_NAME" >&2
  exit 1
fi
if [[ "$SERVICE_HOME" != /* || "$SERVICE_HOME" == "/" || "$SERVICE_HOME" == "/root" || "$SERVICE_HOME" == /root/* ]]; then
  echo "error: refusing to use \"$SERVICE_HOME\" as isolated service home directory" >&2
  exit 1
fi
if [[ ! "$BROWSER_IDLE" =~ ^(off|[0-9]+(ms|s|m|h)?)$ ]]; then
  echo "error: invalid --browser-idle value: $BROWSER_IDLE" >&2
  exit 1
fi

if [[ -z "$SERVICE_BIN" ]]; then
  if [[ "$PRINT_ONLY" -eq 1 ]]; then
    SERVICE_BIN="/usr/local/bin/mb"
  elif [[ -x "/usr/local/bin/mb" ]]; then
    SERVICE_BIN="/usr/local/bin/mb"
  elif command -v mb >/dev/null 2>&1; then
    SERVICE_BIN="$(command -v mb)"
  else
    SERVICE_BIN="/usr/local/bin/mb"
  fi
fi

EXEC_START="${SERVICE_BIN} watch run --browser-idle ${BROWSER_IDLE}"
if [[ "$LOW_MEMORY" -eq 1 ]]; then
  EXEC_START="${EXEC_START} --low-memory"
fi

UNIT_CONTENT="[Unit]
Description=Monad Browser Watch Scheduler
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_GROUP}
WorkingDirectory=${SERVICE_HOME}
Environment=\"HOME=${SERVICE_HOME}\"
ExecStart=${EXEC_START}
Restart=always
RestartSec=10
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${SERVICE_HOME}
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
LockPersonality=true
RestrictSUIDSGID=true
RestrictRealtime=true
UMask=0077

[Install]
WantedBy=multi-user.target"

if [[ "$PRINT_ONLY" -eq 1 ]]; then
  printf '%s\n' "$UNIT_CONTENT"
  exit 0
fi

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "error: systemd service installation is only supported on Linux (pass --print to preview)" >&2
  exit 1
fi

if [[ "$(id -u)" -ne 0 ]]; then
  echo "error: installing the systemd service requires root privileges; run with sudo (or pass --print)" >&2
  exit 1
fi

if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "$SERVICE_HOME" --shell /usr/sbin/nologin "$SERVICE_USER"
fi

install -d -m 700 -o "$SERVICE_USER" -g "$SERVICE_GROUP" "$SERVICE_HOME"

UNIT_PATH="/etc/systemd/system/${SERVICE_NAME}.service"
printf '%s\n' "$UNIT_CONTENT" > "$UNIT_PATH"
chmod 644 "$UNIT_PATH"

systemctl daemon-reload
if [[ "$ENABLE_SERVICE" -eq 1 ]]; then
  systemctl enable --now "${SERVICE_NAME}.service"
fi

echo "ok installed ${SERVICE_NAME}.service -> ${UNIT_PATH}"
echo "  user: ${SERVICE_USER}:${SERVICE_GROUP}"
echo "  home: ${SERVICE_HOME} (mode 0700)"
echo "  bin:  ${SERVICE_BIN}"
if [[ -d "/root/.monad-browser" ]]; then
  echo "  note: detected existing root state at /root/.monad-browser; migrate it to ${SERVICE_HOME}/.monad-browser (chown -R ${SERVICE_USER}:${SERVICE_GROUP}) and restart ${SERVICE_NAME}.service"
fi
