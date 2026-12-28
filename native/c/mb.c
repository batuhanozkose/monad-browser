/*
 * mb: ultra-lightweight native thin client for monad-browser (C11, zero dependencies).
 *
 * Hot path (warm session daemon): one local socket / named pipe round-trip (~1.5 ms, ~40 KB binary)
 * with full TTY metadata forwarding so semantic colored UI renders identically to Node.
 * Cold start and browserless/local commands hand off cleanly to Node (`dist/cli.js`).
 */
#if !defined(_WIN32)
#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE
#endif
#if defined(_WIN32)
#define _CRT_SECURE_NO_WARNINGS
#include <windows.h>
#include <io.h>
#include <direct.h>
#include <process.h>
#define isatty _isatty
#define STDOUT_FD 1
#define STDIN_FD 0
#define getcwd_fn _getcwd
#else
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/ioctl.h>
#include <sys/time.h>
#include <unistd.h>
#include <limits.h>
#include <errno.h>
#if defined(__APPLE__)
#include <mach-o/dyld.h>
#endif
#define STDOUT_FD STDOUT_FILENO
#define STDIN_FD STDIN_FILENO
#define getcwd_fn getcwd
#endif

#include <sys/stat.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
  char *data;
  size_t len;
  size_t cap;
} Buf;

static void buf_init(Buf *b, size_t initial) {
  b->cap = initial > 64 ? initial : 64;
  b->data = (char *)malloc(b->cap);
  if (!b->data) exit(1);
  b->len = 0;
  b->data[0] = '\0';
}

static void buf_grow(Buf *b, size_t extra) {
  if (b->len + extra + 1 <= b->cap) return;
  size_t nc = b->cap * 2;
  while (nc < b->len + extra + 1) nc *= 2;
  b->data = (char *)realloc(b->data, nc);
  if (!b->data) exit(1);
  b->cap = nc;
}

static void buf_append(Buf *b, const char *s, size_t n) {
  buf_grow(b, n);
  memcpy(b->data + b->len, s, n);
  b->len += n;
  b->data[b->len] = '\0';
}

static void buf_puts(Buf *b, const char *s) { buf_append(b, s, strlen(s)); }
static void buf_putc(Buf *b, char c) { buf_grow(b, 1); b->data[b->len++] = c; b->data[b->len] = '\0'; }

static void buf_json_str(Buf *b, const char *s, size_t n) {
  buf_putc(b, '"');
  for (size_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    switch (c) {
      case '"':  buf_puts(b, "\\\""); break;
      case '\\': buf_puts(b, "\\\\"); break;
      case '\b': buf_puts(b, "\\b"); break;
      case '\f': buf_puts(b, "\\f"); break;
      case '\n': buf_puts(b, "\\n"); break;
      case '\r': buf_puts(b, "\\r"); break;
      case '\t': buf_puts(b, "\\t"); break;
      default:
        if (c < 0x20) {
          char esc[8];
          snprintf(esc, sizeof(esc), "\\u%04x", (unsigned int)c);
          buf_puts(b, esc);
        } else {
          buf_putc(b, (char)c);
        }
    }
  }
  buf_putc(b, '"');
}

static bool str_in(const char *s, const char *const *list) {
  for (size_t i = 0; list[i]; i++) if (strcmp(s, list[i]) == 0) return true;
  return false;
}

static const char *const BOOL_LAUNCH[] = {
  "headful", "ignore-https-errors", "no-auto-dialog", "auto-connect", "capture-flow", "low-memory", NULL
};

static const char *const VALUE_LAUNCH[] = {
  "cdp", "profile", "block", "chrome", "idle", "proxy", "headers", "user-agent",
  "init-script", "download-path", "color-scheme", "viewport", "extension", "args",
  "allowed-domains", NULL
};

static const char *const NODE_ONLY[] = {
  "", "help", "--help", "-h", "version", "--version", "mcp", "install-skill",
  "sessions", "start", "watch", "doctor", "skills", "profiles", "install", "observe",
  "map", "crawl", "audit", "assert", NULL
};

static void state_dir(char *out, size_t sz) {
  const char *d = getenv("MONAD_HOME");
  if (d && d[0]) { snprintf(out, sz, "%s", d); return; }
#if defined(_WIN32)
  const char *h = getenv("USERPROFILE");
  if (!h || !h[0]) h = ".";
  snprintf(out, sz, "%s\\.monad-browser", h);
#else
  const char *h = getenv("HOME");
  if (!h || !h[0]) h = ".";
  snprintf(out, sz, "%s/.monad-browser", h);
#endif
}

static void find_node_cli(char *out, size_t sz) {
  const char *env_cli = getenv("MONAD_NODE_CLI");
  if (env_cli && env_cli[0]) { snprintf(out, sz, "%s", env_cli); return; }
  char exe[4096] = {0};
#if defined(__APPLE__)
  uint32_t esz = (uint32_t)sizeof(exe);
  if (_NSGetExecutablePath(exe, &esz) == 0) {
    char real[PATH_MAX];
    if (realpath(exe, real)) snprintf(exe, sizeof(exe), "%s", real);
  }
#elif defined(_WIN32)
  GetModuleFileNameA(NULL, exe, (DWORD)sizeof(exe));
#else
  ssize_t r = readlink("/proc/self/exe", exe, sizeof(exe) - 1);
  if (r > 0) exe[r] = '\0';
#endif
  if (exe[0]) {
    char *slash = strrchr(exe, '/');
#if defined(_WIN32)
    char *bslash = strrchr(exe, '\\');
    if (bslash && (!slash || bslash > slash)) slash = bslash;
#endif
    if (slash) {
      *slash = '\0';
      const char *rels[] = { "../../dist/cli.js", "../dist/cli.js", "../../../monad-browser/dist/cli.js", NULL };
      for (int i = 0; rels[i]; i++) {
        char cand[4096];
        snprintf(cand, sizeof(cand), "%s/%s", exe, rels[i]);
        struct stat st;
        if (stat(cand, &st) == 0) { snprintf(out, sz, "%s", cand); return; }
      }
    }
  }
  snprintf(out, sz, "monad-browser");
}

static void hand_off(int argc, char **argv) {
  char cli[4096];
  find_node_cli(cli, sizeof(cli));
  size_t clen = strlen(cli);
  bool is_js = clen > 3 && strcmp(cli + clen - 3, ".js") == 0;

  char **nargv = (char **)malloc((size_t)(argc + 3) * sizeof(char *));
  if (!nargv) exit(1);
  int k = 0;
  if (is_js) {
    nargv[k++] = (char *)"node";
    nargv[k++] = cli;
  } else {
    nargv[k++] = cli;
  }
  for (int i = 1; i < argc; i++) nargv[k++] = argv[i];
  nargv[k] = NULL;

#if defined(_WIN32)
  intptr_t rc = _spawnvp(_P_WAIT, nargv[0], (const char *const *)nargv);
  exit(rc < 0 ? 1 : (int)rc);
#else
  execvp(nargv[0], nargv);
  fprintf(stderr, "error: could not execute %s: %s\n", nargv[0], strerror(errno));
  exit(1);
#endif
}

static bool env_truthy(const char *name) {
  const char *v = getenv(name);
  if (!v || !v[0] || strcmp(v, "0") == 0) return false;
  if (strcmp(v, "false") == 0 || strcmp(v, "FALSE") == 0) return false;
  return true;
}

static bool detect_tty(bool *color, bool *unicode, int *width) {
  bool tty = isatty(STDOUT_FD) != 0;
  bool forced = env_truthy("FORCE_COLOR");
  if (!tty && !forced) return false;
  const char *term = getenv("TERM");
  if (term && strcmp(term, "dumb") == 0) return false;
  const char *ci = getenv("CI");
  if (ci && (strcmp(ci, "true") == 0 || strcmp(ci, "1") == 0) && !forced) return false;

  const char *nc = getenv("NO_COLOR");
  *color = !(nc && nc[0]) && (tty || forced);

  if (env_truthy("MB_ASCII") || (getenv("MB_UNICODE") && strcmp(getenv("MB_UNICODE"), "0") == 0)) {
    *unicode = false;
  } else if (getenv("MB_UNICODE") && strcmp(getenv("MB_UNICODE"), "1") == 0) {
    *unicode = true;
  } else {
#if defined(_WIN32)
    *unicode = getenv("WT_SESSION") != NULL || (getenv("TERM_PROGRAM") && strcmp(getenv("TERM_PROGRAM"), "vscode") == 0);
#else
    *unicode = true;
#endif
  }

  int w = 80;
  const char *mw = getenv("MB_WIDTH");
  if (mw && atoi(mw) > 0) {
    w = atoi(mw);
  } else {
#if !defined(_WIN32)
    struct winsize ws;
    if (ioctl(STDOUT_FD, TIOCGWINSZ, &ws) == 0 && ws.ws_col > 0) w = (int)ws.ws_col;
#endif
  }
  if (w < 40) w = 40;
  if (w > 120) w = 120;
  *width = w;
  return true;
}

static bool wants_json(int n, char **args) {
  for (int i = 0; i < n; i++) {
    if (strcmp(args[i], "--") == 0) break;
    if (strcmp(args[i], "--json") == 0 || strncmp(args[i], "--json=", 7) == 0) return true;
  }
  return false;
}

/* Minimal JSON decoder for daemon response: {"ok":bool,"out":"...","error":"...","rendered":bool} */
static int hex_val(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
  if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
  return -1;
}

static void append_utf8(Buf *b, uint32_t cp) {
  if (cp < 0x80) {
    buf_putc(b, (char)cp);
  } else if (cp < 0x800) {
    buf_putc(b, (char)(0xC0 | (cp >> 6)));
    buf_putc(b, (char)(0x80 | (cp & 0x3F)));
  } else if (cp < 0x10000) {
    buf_putc(b, (char)(0xE0 | (cp >> 12)));
    buf_putc(b, (char)(0x80 | ((cp >> 6) & 0x3F)));
    buf_putc(b, (char)(0x80 | (cp & 0x3F)));
  } else {
    buf_putc(b, (char)(0xF0 | (cp >> 18)));
    buf_putc(b, (char)(0x80 | ((cp >> 12) & 0x3F)));
    buf_putc(b, (char)(0x80 | ((cp >> 6) & 0x3F)));
    buf_putc(b, (char)(0x80 | (cp & 0x3F)));
  }
}

static const char *parse_json_str(const char *p, Buf *out) {
  if (*p != '"') return NULL;
  p++;
  while (*p && *p != '"') {
    if (*p == '\\') {
      p++;
      if (!*p) return NULL;
      switch (*p) {
        case '"':  buf_putc(out, '"'); p++; break;
        case '\\': buf_putc(out, '\\'); p++; break;
        case '/':  buf_putc(out, '/'); p++; break;
        case 'b':  buf_putc(out, '\b'); p++; break;
        case 'f':  buf_putc(out, '\f'); p++; break;
        case 'n':  buf_putc(out, '\n'); p++; break;
        case 'r':  buf_putc(out, '\r'); p++; break;
        case 't':  buf_putc(out, '\t'); p++; break;
        case 'u': {
          int h0 = hex_val(p[1]), h1 = hex_val(p[2]), h2 = hex_val(p[3]), h3 = hex_val(p[4]);
          if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0) return NULL;
          uint32_t cp = (uint32_t)((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
          p += 5;
          if (cp >= 0xD800 && cp <= 0xDBFF && p[0] == '\\' && p[1] == 'u') {
            int l0 = hex_val(p[2]), l1 = hex_val(p[3]), l2 = hex_val(p[4]), l3 = hex_val(p[5]);
            if (l0 >= 0 && l1 >= 0 && l2 >= 0 && l3 >= 0) {
              uint32_t low = (uint32_t)((l0 << 12) | (l1 << 8) | (l2 << 4) | l3);
              if (low >= 0xDC00 && low <= 0xDFFF) {
                cp = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
                p += 6;
              }
            }
          }
          append_utf8(out, cp);
          break;
        }
        default: buf_putc(out, *p++); break;
      }
    } else {
      buf_putc(out, *p++);
    }
  }
  return *p == '"' ? p + 1 : NULL;
}

static const char *skip_ws(const char *p) {
  while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
  return p;
}

static const char *skip_json_val(const char *p) {
  p = skip_ws(p);
  if (*p == '"') {
    Buf dummy; buf_init(&dummy, 16);
    p = parse_json_str(p, &dummy);
    free(dummy.data);
    return p;
  }
  if (*p == '{' || *p == '[') {
    char open = *p++, close = open == '{' ? '}' : ']';
    int depth = 1;
    while (*p && depth > 0) {
      if (*p == '"') {
        Buf dummy; buf_init(&dummy, 16);
        p = parse_json_str(p, &dummy);
        free(dummy.data);
        if (!p) return NULL;
        continue;
      }
      if (*p == open) depth++;
      else if (*p == close) depth--;
      p++;
    }
    return p;
  }
  while (*p && *p != ',' && *p != '}' && *p != ']' && *p != ' ' && *p != '\n' && *p != '\r' && *p != '\t') p++;
  return p;
}

static bool parse_response(const char *json, bool *ok, bool *rendered, Buf *out, Buf *err) {
  const char *p = skip_ws(json);
  if (*p != '{') return false;
  p++;
  *ok = false;
  *rendered = false;
  while (*p) {
    p = skip_ws(p);
    if (*p == '}') return true;
    Buf key; buf_init(&key, 32);
    p = parse_json_str(p, &key);
    if (!p) { free(key.data); return false; }
    p = skip_ws(p);
    if (*p != ':') { free(key.data); return false; }
    p = skip_ws(p + 1);
    if (strcmp(key.data, "ok") == 0) {
      if (strncmp(p, "true", 4) == 0) { *ok = true; p += 4; }
      else if (strncmp(p, "false", 5) == 0) { *ok = false; p += 5; }
      else { free(key.data); return false; }
    } else if (strcmp(key.data, "rendered") == 0) {
      if (strncmp(p, "true", 4) == 0) { *rendered = true; p += 4; }
      else if (strncmp(p, "false", 5) == 0) { *rendered = false; p += 5; }
      else p = skip_json_val(p);
    } else if (strcmp(key.data, "out") == 0 && *p == '"') {
      p = parse_json_str(p, out);
    } else if (strcmp(key.data, "error") == 0 && *p == '"') {
      p = parse_json_str(p, err);
    } else {
      p = skip_json_val(p);
    }
    free(key.data);
    if (!p) return false;
    p = skip_ws(p);
    if (*p == ',') p++;
  }
  return false;
}

#if defined(_WIN32)
static uint32_t fnv1a(const char *s) {
  uint32_t h = 2166136261u;
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    h ^= (uint32_t)*p;
    h *= 16777619u;
  }
  return h;
}
#endif

static bool talk_daemon(const char *sdir, const char *session, const Buf *req, int timeout_sec, Buf *resp) {
#if defined(_WIN32)
  char pipe_name[512];
  snprintf(pipe_name, sizeof(pipe_name), "\\\\.\\pipe\\monad-browser-%08x-%s", fnv1a(sdir), session);
  HANDLE h = CreateFileA(pipe_name, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, 0, NULL);
  if (h == INVALID_HANDLE_VALUE) return false;
  (void)timeout_sec;
  DWORD written = 0;
  if (!WriteFile(h, req->data, (DWORD)req->len, &written, NULL)) { CloseHandle(h); return false; }
  char chunk[16384];
  DWORD got = 0;
  while (ReadFile(h, chunk, sizeof(chunk), &got, NULL) && got > 0) buf_append(resp, chunk, got);
  CloseHandle(h);
  return resp->len > 0;
#else
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return false;
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  snprintf(addr.sun_path, sizeof(addr.sun_path), "%s/%s.sock", sdir, session);
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) { close(fd); return false; }
  struct timeval tv;
  tv.tv_sec = timeout_sec;
  tv.tv_usec = 0;
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

  size_t sent = 0;
  while (sent < req->len) {
    ssize_t n = write(fd, req->data + sent, req->len - sent);
    if (n <= 0) { close(fd); return false; }
    sent += (size_t)n;
  }
  char chunk[16384];
  ssize_t r;
  while ((r = read(fd, chunk, sizeof(chunk))) > 0) buf_append(resp, chunk, (size_t)r);
  close(fd);
  return resp->len > 0;
#endif
}

int main(int argc, char **argv) {
  const char *session = getenv("MONAD_SESSION");
  if (!session || !session[0]) session = "default";

  int idx = 1;
  while (idx < argc && strncmp(argv[idx], "--", 2) == 0 && strcmp(argv[idx], "--") != 0) {
    const char *raw = argv[idx] + 2;
    const char *eq = strchr(raw, '=');
    char key[64];
    size_t klen = eq ? (size_t)(eq - raw) : strlen(raw);
    if (klen >= sizeof(key)) break;
    memcpy(key, raw, klen);
    key[klen] = '\0';

    if (strcmp(key, "config") == 0) hand_off(argc, argv);
    if (strcmp(key, "session") == 0) {
      if (eq) { session = eq + 1; idx++; }
      else if (idx + 1 < argc) { session = argv[idx + 1]; idx += 2; }
      else hand_off(argc, argv);
      continue;
    }
    if (str_in(key, BOOL_LAUNCH)) { idx++; continue; }
    if (str_in(key, VALUE_LAUNCH)) {
      if (eq) idx++;
      else if (idx + 1 < argc) idx += 2;
      else hand_off(argc, argv);
      continue;
    }
    break;
  }

  int rem = argc - idx;
  char **args = argv + idx;
  const char *cmd = rem > 0 ? args[0] : "";

  if (str_in(cmd, NODE_ONLY)) hand_off(argc, argv);
  if (strcmp(cmd, "stop") == 0 && rem > 1 && strcmp(args[1], "--all") == 0) hand_off(argc, argv);
  if (strcmp(cmd, "auth") == 0) {
    const char *sub = rem > 1 ? args[1] : "";
    if (strcmp(sub, "login") != 0 && strcmp(sub, "save-session") != 0) hand_off(argc, argv);
  }
  if (strcmp(cmd, "flow") == 0 && rem > 1) {
    const char *sub = args[1];
    if (strcmp(sub, "list") == 0 || strcmp(sub, "show") == 0 || strcmp(sub, "delete") == 0 || strcmp(sub, "remove") == 0)
      hand_off(argc, argv);
  }
  /* Any --help or -h before -- goes to Node's rich help renderer. */
  for (int i = 1; i < rem; i++) {
    if (strcmp(args[i], "--") == 0) break;
    if (strcmp(args[i], "--help") == 0 || strcmp(args[i], "-h") == 0) hand_off(argc, argv);
  }
  /* `mb read <url>` runs locally without Chrome. */
  if (strcmp(cmd, "read") == 0) {
    for (int i = 1; i < rem; i++) {
      if (strcmp(args[i], "--") == 0) { if (i + 1 < rem) hand_off(argc, argv); break; }
      if (args[i][0] != '-') hand_off(argc, argv);
      if (strcmp(args[i], "--filter") == 0 || strcmp(args[i], "--llms") == 0 || strcmp(args[i], "--timeout") == 0 || strcmp(args[i], "--auth") == 0) i++;
    }
  }

  /* Handle piped stdin for `mb run` / `mb run -`. */
  Buf stdin_buf;
  bool use_stdin_run = false;
  if (strcmp(cmd, "run") == 0) {
    bool piped = isatty(STDIN_FD) == 0;
    if ((rem > 1 && strcmp(args[1], "-") == 0) || (rem == 1 && piped)) {
      buf_init(&stdin_buf, 4096);
      char tmp[4096];
      size_t n;
      while ((n = fread(tmp, 1, sizeof(tmp), stdin)) > 0) buf_append(&stdin_buf, tmp, n);
      use_stdin_run = true;
    }
  }

  char cwd[4096] = {0};
  if (!getcwd_fn(cwd, sizeof(cwd))) snprintf(cwd, sizeof(cwd), ".");

  Buf req;
  buf_init(&req, 512);
  buf_puts(&req, "{\"argv\":[");
  if (use_stdin_run) {
    buf_json_str(&req, "run", 3);
    buf_putc(&req, ',');
    buf_json_str(&req, "--", 2);
    buf_putc(&req, ',');
    buf_json_str(&req, stdin_buf.data, stdin_buf.len);
    free(stdin_buf.data);
  } else {
    for (int i = 0; i < rem; i++) {
      if (i > 0) buf_putc(&req, ',');
      buf_json_str(&req, args[i], strlen(args[i]));
    }
  }
  buf_puts(&req, "],\"cwd\":");
  buf_json_str(&req, cwd, strlen(cwd));

  bool tty_color = false, tty_unicode = true;
  int tty_width = 80;
  if (!wants_json(rem, args) && detect_tty(&tty_color, &tty_unicode, &tty_width)) {
    char tbuf[128];
    snprintf(tbuf, sizeof(tbuf), ",\"tty\":{\"color\":%s,\"unicode\":%s,\"width\":%d}",
             tty_color ? "true" : "false", tty_unicode ? "true" : "false", tty_width);
    buf_puts(&req, tbuf);
  }
  buf_puts(&req, "}\n");

  char sdir[4096];
  state_dir(sdir, sizeof(sdir));
  int timeout = strcmp(cmd, "run") == 0 ? 600 : 120;

  Buf resp;
  buf_init(&resp, 4096);
  if (!talk_daemon(sdir, session, &req, timeout, &resp)) {
    free(req.data);
    free(resp.data);
    if (strcmp(cmd, "stop") == 0) { puts("not running"); return 0; }
    if (strcmp(cmd, "status") == 0) { puts("stopped"); return 0; }
    hand_off(argc, argv);
  }
  free(req.data);

  bool ok = false, rendered = false;
  Buf out, err;
  buf_init(&out, 256);
  buf_init(&err, 256);
  if (!parse_response(resp.data, &ok, &rendered, &out, &err)) {
    fprintf(stderr, "error: bad daemon response\n");
    free(resp.data); free(out.data); free(err.data);
    return 1;
  }
  free(resp.data);

  if (!ok) {
    if (rendered) {
      fwrite(err.data, 1, err.len, stderr);
      if (err.len == 0 || err.data[err.len - 1] != '\n') fputc('\n', stderr);
    } else {
      fprintf(stderr, "error: %s\n", err.data);
    }
    free(out.data); free(err.data);
    return 1;
  }
  if (out.len > 0) {
    fwrite(out.data, 1, out.len, stdout);
    if (out.data[out.len - 1] != '\n') fputc('\n', stdout);
  }
  free(out.data); free(err.data);
  return 0;
}
