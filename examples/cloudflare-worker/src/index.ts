import { createSandboxClient } from "sbox-sdk";
import { cloudflare, handlePreviewRequest } from "sbox-sdk/cloudflare";
import type { SandboxBinding } from "sbox-sdk/cloudflare";
import { runConformance } from "sbox-sdk/conformance";

// Required by Cloudflare Containers + @cloudflare/sandbox 1.0:
// - Sandbox: Durable Object managing `this.ctx.container`, `Files`, PTYs, and ports
// - Outbound: WorkerEntrypoint enforcing `sandbox.network` egress policies
// - DirectoryBackupGateway: WorkerEntrypoint streaming R2 DirectoryBackup parts (optional)
export {
  DirectoryBackupGateway,
  Outbound,
  Sandbox,
} from "sbox-sdk/cloudflare/worker";

export interface Env {
  Sandbox: SandboxBinding;
  // Optional: set when passing `backupBucket: "BACKUP_BUCKET"` to `cloudflare(...)`.
  BACKUP_BUCKET?: unknown;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Forward Worker-routed preview URLs (`/__sbox/preview/<id>/<port>/...`).
    const preview = await handlePreviewRequest(request, env.Sandbox);
    if (preview) {
      return preview;
    }

    const provider = cloudflare({
      binding: env.Sandbox,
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
      routes: {
        "POST /conformance": "Run the sbox-sdk live conformance suite",
        "POST /run": "Create a sandbox, write a file, and run a command",
      },
    });
  },
};
