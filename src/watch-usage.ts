// Help text shared by the command table and the local watch command handler.
export const WATCH_USAGE = "watch add <url|owner/repo> … | watch test <url> … | watch list | watch check [name|all] | watch explain <name> | watch pause|resume|edit|remove <name> | watch logs|history [name] | watch export|import | watch run | watch install-service|uninstall-service";

export const WATCH_HELP = `usage: mb watch <command> [options]

commands:
  add <url|owner/repo>   create a watcher and store its baseline
      --kind page|rss|release        default: inferred from the source
      --extract <spec>               text | css:<sel> | json:<path> | network:<glob>[:<path>] | js:<expr> | snapshot | visual[:<sel>]
                                     network: direct GET polling requires two matching rendered checks
      --condition <expr>             default: changed
      --every <duration>             required; 30s, 5m, 1h, 1d
      --name <name>                  default: derived from source + extraction
      --render                       render in an isolated Chrome context (JS/SPA pages)
      --no-block-resources           keep images/fonts/media/stylesheets during Chrome render
      --wait-for <spec>              wait before extracting: css:<sel> | text:<str> | fn:<js> | <ms>
      --script <file.js>             run page JS before extracting
      --auth <vault-name>            use encrypted auth vault session/credentials (mb auth capture|save)
      --state <file.json>            use saved cookies + storage state file
      --profile <name|dir>           use a Chrome profile snapshot (e.g. Default)
      --header <K:V>                 extra HTTP header (supports $ENV_VAR expansion; repeatable)
      --auth-check <css:S|text:T>    verify session is still logged in (prevents false alarms on login redirect)
      --expect-url <glob>            require final URL to match glob (else auth-expired)
      --auto-reauth                  auto re-login via vault credentials when auth expires
      --confirm <N>                  require condition to hold for N consecutive checks (anti-flapping)
      --cooldown <duration>          minimum wait between fires (e.g. 30m)
      --threshold <0..1>             pixel diff threshold for visual: extraction (default 0.02)
      --exec <command>               run on fire (no shell; MB_WATCH_* + JSON stdin; output discarded)
      --notify [url|os]              POST to MONAD_WATCH_NOTIFY_URL, a custom webhook URL, or native OS notification
      --notify-format <fmt>          auto | ntfy | slack | discord | telegram | json | os
      --json                         machine-readable result
  test <url|owner/repo>  dry-run a watch configuration without saving it
  list [--json]          show watchers, status, tier, next check and last error
  check [name|all]       check now; all checks up to four enabled watchers at once
  pause <name>           disable scheduled checks for a watcher
  resume <name>          re-enable scheduled checks for a watcher
  edit <name> [flags]    update interval, condition, extract, auth, hooks, etc.
                         changing auth, profile, headers, extraction or render settings resets API trust
  remove <name>          delete a watcher and its logs
  logs [name]            recent fired/error/auth-expired/baseline events
  explain <name> [--json]  show tier, fallback, scheduling, confirmation and cooldown without a check
  history <name>         recent extracted value timeline (trend)
  export [name...] [--output FILE]
                         export portable secret-free watcher JSON (omits raw headers & vault keys)
  import <FILE|-> [--overwrite] [--json]
                         import watchers from exported JSON (skips existing unless --overwrite)
  run [--json] [--browser-idle 60s] [--low-memory]
                         foreground loop for CI/systemd; idle Chrome sleeps after 60s (Ctrl-C to stop)
                         takes the scheduler over from a background daemon; emits a startup warning when
                         run as root; --browser-idle takes 30s/5m/1h, a bare number of seconds, 0 or off
  install-service [--print] [--user monad] [--home /var/lib/monad-browser] [--service monad-browser-watch]
                         install a hardened Linux systemd unit isolated under a non-root system user
                         (default: monad, mode 0700 home); refuses root; --print previews the unit
  uninstall-service [--service monad-browser-watch] [--json]
                         stop, disable and remove the watch systemd unit (preserves state dir & user)

conditions:
  RSS/release text filters match new entries by ID, then link or title.
  changed | contains "x" | not-contains "x" | matches /re/
  > 10 | >= 10 | < 5 | <= 5 | == 0 | != 0
  increased | decreased | delta > 10 | delta < -5 | delta > 10% | delta < -15% | present | missing

state: ~/.monad-browser/watches.json (MONAD_HOME overrides). Value history and logs live in
watch-logs/*.jsonl. Plain text when piped; --json is stable.`;
