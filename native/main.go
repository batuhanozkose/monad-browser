// mb: native Go thin client for monad-browser (synced with C11 client and Node CLI v0.3).
//
// The hot path (a command for a running session daemon) is one unix-socket round trip with no
// Node start-up, forwarding TTY capabilities so the daemon returns semantic colored UI.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var boolLaunch = map[string]bool{
	"headful": true, "ignore-https-errors": true, "no-auto-dialog": true,
	"auto-connect": true, "capture-flow": true, "low-memory": true,
}

var valueLaunch = map[string]bool{
	"cdp": true, "profile": true, "block": true, "chrome": true, "idle": true, "proxy": true,
	"headers": true, "user-agent": true, "init-script": true, "download-path": true,
	"color-scheme": true, "viewport": true, "extension": true, "args": true, "allowed-domains": true,
}

// Commands always handled locally by Node (no daemon round-trip).
var nodeOnly = map[string]bool{
	"": true, "help": true, "--help": true, "-h": true, "version": true, "--version": true,
	"mcp": true, "install-skill": true, "sessions": true, "start": true,
	"watch": true, "doctor": true, "skills": true, "profiles": true, "install": true, "observe": true,
	"map": true, "crawl": true, "audit": true, "assert": true,
}

type ttyInfo struct {
	Color   bool `json:"color"`
	Unicode bool `json:"unicode"`
	Width   int  `json:"width"`
}

type response struct {
	Ok       bool   `json:"ok"`
	Out      string `json:"out"`
	Error    string `json:"error"`
	Rendered bool   `json:"rendered"`
}

func stateDir() string {
	if d := os.Getenv("MONAD_HOME"); d != "" {
		return d
	}
	h, _ := os.UserHomeDir()
	return filepath.Join(h, ".monad-browser")
}

func nodeCLI() string {
	if p := os.Getenv("MONAD_NODE_CLI"); p != "" {
		return p
	}
	exe, err := os.Executable()
	if err == nil {
		if r, err := filepath.EvalSymlinks(exe); err == nil {
			exe = r
		}
		for _, rel := range []string{"../../dist/cli.js", "../dist/cli.js"} {
			p := filepath.Join(filepath.Dir(exe), rel)
			if _, err := os.Stat(p); err == nil {
				return p
			}
		}
	}
	return "monad-browser"
}

func handOff() {
	cli := nodeCLI()
	args := os.Args[1:]
	var bin string
	var argv []string
	if strings.HasSuffix(cli, ".js") {
		bin, _ = exec.LookPath("node")
		argv = append([]string{"node", cli}, args...)
	} else {
		bin, _ = exec.LookPath(cli)
		argv = append([]string{cli}, args...)
	}
	if bin == "" {
		os.Stderr.WriteString("error: node not found on PATH\n")
		os.Exit(1)
	}
	if runtime.GOOS != "windows" {
		err := syscall.Exec(bin, argv, os.Environ())
		os.Stderr.WriteString("error: " + err.Error() + "\n")
		os.Exit(1)
	}
	c := exec.Command(bin, argv[1:]...)
	c.Stdin, c.Stdout, c.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := c.Run(); err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			os.Exit(ee.ExitCode())
		}
		os.Exit(1)
	}
	os.Exit(0)
}

func envTruthy(name string) bool {
	v := os.Getenv(name)
	return v != "" && v != "0" && strings.ToLower(v) != "false"
}

func wantsJson(args []string) bool {
	for _, a := range args {
		if a == "--" {
			break
		}
		if a == "--json" || strings.HasPrefix(a, "--json=") {
			return true
		}
	}
	return false
}

func detectTty() *ttyInfo {
	fi, err := os.Stdout.Stat()
	tty := err == nil && (fi.Mode()&os.ModeCharDevice) != 0
	forced := envTruthy("FORCE_COLOR")
	if !tty && !forced {
		return nil
	}
	if os.Getenv("TERM") == "dumb" {
		return nil
	}
	if (os.Getenv("CI") == "true" || os.Getenv("CI") == "1") && !forced {
		return nil
	}
	color := os.Getenv("NO_COLOR") == "" && (tty || forced)
	unicode := true
	if envTruthy("MB_ASCII") || os.Getenv("MB_UNICODE") == "0" {
		unicode = false
	} else if os.Getenv("MB_UNICODE") == "1" {
		unicode = true
	}
	width := 80
	if w, err := strconv.Atoi(os.Getenv("MB_WIDTH")); err == nil && w > 0 {
		width = w
	} else if c, err := strconv.Atoi(os.Getenv("COLUMNS")); err == nil && c > 0 {
		width = c
	}
	if width < 40 {
		width = 40
	}
	if width > 120 {
		width = 120
	}
	return &ttyInfo{Color: color, Unicode: unicode, Width: width}
}

func main() {
	if runtime.GOOS == "windows" {
		handOff()
	}
	args := os.Args[1:]
	session := os.Getenv("MONAD_SESSION")
	if session == "" {
		session = "default"
	}
	for len(args) > 0 && strings.HasPrefix(args[0], "--") && args[0] != "--" {
		kv := strings.SplitN(args[0][2:], "=", 2)
		k := kv[0]
		if k == "config" {
			handOff()
		}
		if k == "session" {
			if len(kv) == 2 {
				session, args = kv[1], args[1:]
			} else if len(args) > 1 {
				session, args = args[1], args[2:]
			} else {
				handOff()
			}
			continue
		}
		if boolLaunch[k] {
			args = args[1:]
			continue
		}
		if valueLaunch[k] {
			if len(kv) == 2 {
				args = args[1:]
			} else if len(args) > 1 {
				args = args[2:]
			} else {
				handOff()
			}
			continue
		}
		break
	}
	cmd := ""
	if len(args) > 0 {
		cmd = args[0]
	}
	if nodeOnly[cmd] || (cmd == "stop" && len(args) > 1 && args[1] == "--all") {
		handOff()
	}
	if cmd == "auth" {
		sub := ""
		if len(args) > 1 {
			sub = args[1]
		}
		if sub != "login" && sub != "save-session" {
			handOff()
		}
	}
	if cmd == "flow" && len(args) > 1 {
		if args[1] == "list" || args[1] == "show" || args[1] == "delete" || args[1] == "remove" {
			handOff()
		}
	}
	for _, a := range args[1:] {
		if a == "--" {
			break
		}
		if a == "--help" || a == "-h" {
			handOff()
		}
	}
	if cmd == "read" {
		for i := 1; i < len(args); i++ {
			if args[i] == "--" {
				if i+1 < len(args) {
					handOff()
				}
				break
			}
			if !strings.HasPrefix(args[i], "-") {
				handOff()
			}
			if args[i] == "--filter" || args[i] == "--llms" || args[i] == "--timeout" || args[i] == "--auth" {
				i++
			}
		}
	}
	if cmd == "run" {
		stat, _ := os.Stdin.Stat()
		piped := stat != nil && stat.Mode()&os.ModeCharDevice == 0
		if (len(args) > 1 && args[1] == "-") || (len(args) == 1 && piped) {
			b, _ := io.ReadAll(os.Stdin)
			args = []string{"run", "--", string(b)}
		}
	}

	conn, err := net.Dial("unix", filepath.Join(stateDir(), session+".sock"))
	if err != nil {
		if cmd == "stop" || cmd == "status" {
			if cmd == "stop" {
				os.Stdout.WriteString("not running\n")
			} else {
				os.Stdout.WriteString("stopped\n")
			}
			return
		}
		handOff()
	}
	defer conn.Close()
	timeout := 120 * time.Second
	if cmd == "run" {
		timeout = 600 * time.Second
	}
	conn.SetDeadline(time.Now().Add(timeout))
	cwd, _ := os.Getwd()
	payload := map[string]any{"argv": args, "cwd": cwd}
	if !wantsJson(args) {
		if t := detectTty(); t != nil {
			payload["tty"] = t
		}
	}
	req, _ := json.Marshal(payload)
	if _, err := conn.Write(append(req, '\n')); err != nil {
		handOff()
	}
	body, err := io.ReadAll(bufio.NewReader(conn))
	if err != nil {
		os.Stderr.WriteString("error: " + err.Error() + "\n")
		os.Exit(1)
	}
	var res response
	if err := json.Unmarshal(body, &res); err != nil {
		os.Stderr.WriteString("error: bad daemon response\n")
		os.Exit(1)
	}
	if !res.Ok {
		if res.Rendered {
			if !strings.HasSuffix(res.Error, "\n") {
				res.Error += "\n"
			}
			os.Stderr.WriteString(res.Error)
		} else {
			os.Stderr.WriteString("error: " + res.Error + "\n")
		}
		os.Exit(1)
	}
	if res.Out != "" {
		if !strings.HasSuffix(res.Out, "\n") {
			res.Out += "\n"
		}
		os.Stdout.WriteString(res.Out)
	}
}
