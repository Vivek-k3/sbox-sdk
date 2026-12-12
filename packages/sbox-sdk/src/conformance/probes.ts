/**
 * Building blocks for the live-only `ports.fetch` and `kill` conformance
 * checks. Pure string builders, so they are unit-testable offline: the tests
 * run the generated server scripts and process probe against the local
 * machine. Not exported from the package.
 */

/** Marker the in-sandbox server puts in every 200 body. */
export const PORT_MARKER = "sbox-conformance-ok";

/** Path that answers 302 with a `Location` off the preview origin. */
export const OFF_ORIGIN_PATH = "/redirect-off-origin";

/**
 * Redirect target. `.invalid` is reserved (RFC 6761) and never resolves, so
 * a leaky implementation fails to connect instead of reaching a real host.
 */
export const OFF_ORIGIN_URL = "https://sbox-conformance-offorigin.invalid/leak";

/**
 * How long `kill()` may take to actually end a process that ignores TERM.
 * The core's TERM -> KILL grace is 2 s (`KILL_GRACE_MS` in `tail-exec`, plus
 * `TIMEOUT_GRACE_MS` in `exec`), so 10 s covers one escalation, a poll
 * interval and network round trips with margin.
 */
export const KILL_ESCALATION_BUDGET_MS = 10_000;

/** Port the conformance server listens on (inside Daytona's 3000-9999 range). */
export const SERVER_PORT = 8765;

/** Node version of the tiny preview server. */
export function nodeServerScript(port: number, marker: string): string {
  return `const http = require("node:http");
http
  .createServer((req, res) => {
    if (req.url.startsWith(${JSON.stringify(OFF_ORIGIN_PATH)})) {
      res.writeHead(302, { Location: ${JSON.stringify(OFF_ORIGIN_URL)}, "Content-Length": "0" });
      res.end();
      return;
    }
    const body = ${JSON.stringify(`${PORT_MARKER}:${marker} path=`)} + req.url;
    res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": Buffer.byteLength(body) });
    res.end(body);
  })
  .listen(${port}, "0.0.0.0");
`;
}

/** Python 3 version of the same server (stdlib only). */
export function pythonServerScript(port: number, marker: string): string {
  return `import http.server


class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith(${JSON.stringify(OFF_ORIGIN_PATH)}):
            self.send_response(302)
            self.send_header("Location", ${JSON.stringify(OFF_ORIGIN_URL)})
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        body = (${JSON.stringify(`${PORT_MARKER}:${marker} path=`)} + self.path).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


http.server.ThreadingHTTPServer(("0.0.0.0", ${port}), H).serve_forever()
`;
}

/**
 * Prints "python3", "node" or nothing: which runtime the sandbox image can
 * serve HTTP with (python3 first; both are stdlib-only here).
 */
export const DETECT_SERVER_RUNTIME =
  "if command -v python3 >/dev/null 2>&1; then echo python3; elif command -v node >/dev/null 2>&1; then echo node; fi";

/**
 * The trailing `; :` stops dash and bash from exec-replacing the shell with
 * `sleep` (which would drop the token from the cmdline and make the `/proc`
 * scan pass vacuously).
 *
 * Argv that starts a process ignoring TERM (the SIGKILL-fallback probe).
 * `token` becomes `$0` of the shell, so it shows up in `/proc/<pid>/cmdline`
 * and the process can be found again without trusting the SDK's own view.
 */
export function termIgnoringArgv(token: string): string[] {
  return ["sh", "-c", 'trap "" TERM; sleep 600; :', token];
}

/** Same shape without the trap: for the immediate-kill-after-spawn probe. */
export function plainSleepArgv(token: string): string[] {
  return ["sh", "-c", "sleep 600; :", token];
}

/** Shell that prints 1 when `/proc` is readable, else 0. */
export const HAS_PROC =
  "if [ -r /proc/self/cmdline ]; then echo 1; else echo 0; fi";

/**
 * Shell that prints how many live processes carry `token` in their cmdline.
 * The bracket trick keeps the probe's own cmdline (which holds the pattern
 * text, not the token) from matching itself; zombies have an empty cmdline
 * and don't count.
 */
export function countProcessesCommand(token: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(token)) {
    throw new Error(`unsafe probe token: ${token}`);
  }
  const pattern = `${token.slice(0, -1)}[${token.slice(-1)}]`;
  return `n=0; for f in /proc/[0-9]*/cmdline; do if grep -aq '${pattern}' "$f" 2>/dev/null; then n=$((n+1)); fi; done; echo $n`;
}
