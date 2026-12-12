/**
 * DEMO WORKER. Not production-ready as written.
 *
 * Every route except the sandbox preview routes requires
 * `Authorization: Bearer <DEMO_TOKEN>`. Without the secret set, the Worker
 * refuses all requests (fail closed). Before adapting this for real use, add
 * your own authentication and per-user authorization (who may create, run
 * commands in, or reach which sandbox), and use `previewDomain` rather than
 * `previewOrigin` so sandbox content gets its own origin.
 */
import { createSandboxClient } from "sbox-sdk";
import { cloudflare, handlePreviewRequest } from "sbox-sdk/cloudflare";
import type { SandboxBinding } from "sbox-sdk/cloudflare";
import { runConformance } from "sbox-sdk/conformance";

// Required by Cloudflare Containers + @cloudflare/sandbox 1.0:
// - Sandbox: Durable Object managing `this.ctx.container`, `Files`, PTYs, and ports
// - Outbound: WorkerEntrypoint enforcing `sandbox.network` egress policies
//   (required: without it, egress rules throw instead of silently not applying)
// - DirectoryBackupGateway: WorkerEntrypoint streaming R2 DirectoryBackup parts (optional)
export {
  DirectoryBackupGateway,
  Outbound,
  Sandbox,
} from "sbox-sdk/cloudflare/worker";

export interface Env {
  Sandbox: SandboxBinding;
  /** Secret bearer token guarding the demo routes: `wrangler secret put DEMO_TOKEN`. */
  DEMO_TOKEN?: string;
  // Optional: set when passing `backupBucket: "BACKUP_BUCKET"` to `cloudflare(...)`.
  BACKUP_BUCKET?: unknown;
}

const digest = async (value: string): Promise<Uint8Array> =>
  new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  );

/** Constant-time bearer check (compares SHA-256 digests, so lengths don't leak). */
const isAuthorized = async (request: Request, env: Env): Promise<boolean> => {
  const expected = env.DEMO_TOKEN;
  if (!expected) {
    return false;
  }
  const presented =
    /^Bearer (.+)$/iu.exec(request.headers.get("Authorization") ?? "")?.[1] ??
    "";
  const [a, b] = await Promise.all([digest(presented), digest(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Sandbox preview URLs authenticate themselves (a per-port token for
    // private ports), so they are handled before the demo bearer check.
    const preview = await handlePreviewRequest(request, env.Sandbox);
    if (preview) {
      return preview;
    }

    if (!env.DEMO_TOKEN) {
      return new Response(
        "DEMO_TOKEN is not set. Run `wrangler secret put DEMO_TOKEN` (or add it to .dev.vars for `wrangler dev`).",
        { status: 503 }
      );
    }
    if (!(await isAuthorized(request, env))) {
      return new Response("Unauthorized", {
        headers: { "WWW-Authenticate": "Bearer" },
        status: 401,
      });
    }

    const provider = cloudflare({
      binding: env.Sandbox,
      // DEMO ONLY: path previews are served from this Worker's own origin, so
      // sandbox content shares an origin with the Worker. In production use a
      // wildcard `previewDomain` (and pass it to `handlePreviewRequest` too).
      previewOrigin: url.origin,
      // To use R2 DirectoryBackup instead of native Container snapshots:
      // backupBucket: "BACKUP_BUCKET",
    });

    if (request.method === "POST" && url.pathname === "/run") {
      const client = createSandboxClient({ provider });
      const sandbox = await client.create({
        lifecycle: { idleTimeoutMs: 5 * 60_000 },
        name: url.searchParams.get("name") ?? "demo",
      });

      try {
        await sandbox.files.write("/workspace/hello.txt", "hello from 1.0\n");
        const cmd = await sandbox.commands.run(
          "cat /workspace/hello.txt && uname -a"
        );
        return Response.json({
          exitCode: cmd.exitCode,
          id: sandbox.id,
          stdout: cmd.stdout,
        });
      } finally {
        await client.dispose();
      }
    }

    if (request.method === "POST" && url.pathname === "/conformance") {
      const report = await runConformance(provider, {
        live: true,
        workdir: "/workspace",
      });
      return Response.json(report, { status: report.passed ? 200 : 500 });
    }

    return Response.json({
      note: "Demo Worker. Send `Authorization: Bearer <DEMO_TOKEN>`.",
      routes: {
        "POST /conformance": "Run the sbox-sdk live conformance suite",
        "POST /run": "Create a sandbox, write a file, and run a command",
      },
    });
  },
};
