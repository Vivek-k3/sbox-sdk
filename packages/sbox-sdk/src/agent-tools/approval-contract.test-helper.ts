/**
 * The approval contract every policy-enforcing adapter (AI SDK, Mastra,
 * LangChain, Anthropic) must satisfy. Each adapter's test file calls
 * `describeApprovalContract` with a function that builds that adapter's tools
 * and returns a `call(tool, input)` helper, so all four run the identical matrix.
 * Test-only: excluded from the build.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createSandboxClient } from "../internal/client.js";
import type { Sandbox } from "../internal/types.js";
import { memory } from "../memory/index.js";
import { NO_APPROVER_MESSAGE, resetApproverWarning } from "./policy.js";
import type { AuditRecord, SandboxPolicy } from "./policy.js";
import type { ToolName } from "./types.js";

export type CallTool = (tool: ToolName, input: unknown) => Promise<string>;
export type BuildCaller = (sandbox: Sandbox, policy: SandboxPolicy) => CallTool;

const DAY_MS = 24 * 60 * 60 * 1000;

async function makeSandbox(): Promise<Sandbox> {
  return createSandboxClient({ provider: memory() }).create();
}

export function describeApprovalContract(
  adapter: string,
  build: BuildCaller
): void {
  describe(`${adapter}: approval fails closed`, () => {
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      resetApproverWarning();
      warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      return () => warn.mockRestore();
    });

    describe("ask without an approver denies", () => {
      it("does not run a destructive file removal", async () => {
        const sandbox = await makeSandbox();
        await sandbox.files.write("/work/keep.txt", "precious");
        const call = build(sandbox, { defaults: { destructive: "ask" } });

        const res = await call("sbox_fs_remove", {
          path: "/work/keep.txt",
          recursive: true,
        });

        expect(res).toContain(NO_APPROVER_MESSAGE);
        expect(await (await sandbox.files.read("/work/keep.txt")).text()).toBe(
          "precious"
        );
      });

      it("does not destroy the sandbox", async () => {
        const sandbox = await makeSandbox();
        const destroy = vi.spyOn(sandbox, "destroy");
        const call = build(sandbox, {});

        const res = await call("sbox_lifecycle", { action: "destroy" });

        expect(res).toContain(NO_APPROVER_MESSAGE);
        expect(destroy).not.toHaveBeenCalled();
      });

      it("denies with the default policy too (no policy object at all)", async () => {
        const sandbox = await makeSandbox();
        await sandbox.files.write("/work/a.txt", "a");
        const call = build(sandbox, {});

        expect(await call("sbox_fs_remove", { path: "/work/a.txt" })).toContain(
          NO_APPROVER_MESSAGE
        );
        expect(await (await sandbox.files.read("/work/a.txt")).text()).toBe(
          "a"
        );
      });

      it("denies an explicit ask rule on an otherwise allowed tool", async () => {
        const sandbox = await makeSandbox();
        const exec = vi.spyOn(sandbox.commands, "run");
        const call = build(sandbox, { rules: { sbox_exec: () => "ask" } });

        expect(await call("sbox_exec", { command: "echo hi" })).toContain(
          NO_APPROVER_MESSAGE
        );
        expect(exec).not.toHaveBeenCalled();
      });
    });

    describe("privileged actions without an approver deny", () => {
      it("does not loosen egress", async () => {
        const sandbox = await makeSandbox();
        const setEgress = vi.spyOn(sandbox.network!, "setEgressPolicy");
        const call = build(sandbox, {});

        const res = await call("sbox_set_egress", { mode: "allow-all" });

        expect(res).toContain(NO_APPROVER_MESSAGE);
        expect(setEgress).not.toHaveBeenCalled();
      });

      it("does not apply an egress allow-list (cannot tell it from a loosening)", async () => {
        const sandbox = await makeSandbox();
        const setEgress = vi.spyOn(sandbox.network!, "setEgressPolicy");
        const call = build(sandbox, {});

        const res = await call("sbox_set_egress", {
          domains: ["example.com"],
          mode: "allow-list",
        });

        expect(res).toContain(NO_APPROVER_MESSAGE);
        expect(setEgress).not.toHaveBeenCalled();
      });

      it("does not expose a port", async () => {
        const sandbox = await makeSandbox();
        const expose = vi.spyOn(sandbox.ports!, "expose");
        const call = build(sandbox, {});

        const res = await call("sbox_expose_port", { port: 8080 });

        expect(res).toContain(NO_APPROVER_MESSAGE);
        expect(expose).not.toHaveBeenCalled();
      });

      it("does not expose a port even when the model asks for private", async () => {
        const sandbox = await makeSandbox();
        const expose = vi.spyOn(sandbox.ports!, "expose");
        const call = build(sandbox, {});

        expect(
          await call("sbox_expose_port", { port: 8080, private: true })
        ).toContain(NO_APPROVER_MESSAGE);
        expect(expose).not.toHaveBeenCalled();
      });

      it("does not extend the TTL past the cap", async () => {
        const sandbox = await makeSandbox();
        const setTimeout = vi.spyOn(sandbox, "setTimeout");
        const call = build(sandbox, {});

        const res = await call("sbox_lifecycle", {
          action: "setTimeout",
          ttlMs: 365 * DAY_MS,
        });

        expect(res).toContain(NO_APPROVER_MESSAGE);
        expect(setTimeout).not.toHaveBeenCalled();
      });

      it("honours a configured TTL cap", async () => {
        const sandbox = await makeSandbox();
        const setTimeout = vi.spyOn(sandbox, "setTimeout");
        const call = build(sandbox, { limits: { maxTtlMs: 60_000 } });

        expect(
          await call("sbox_lifecycle", { action: "setTimeout", ttlMs: 61_000 })
        ).toContain(NO_APPROVER_MESSAGE);
        expect(setTimeout).not.toHaveBeenCalled();

        expect(
          await call("sbox_lifecycle", { action: "setTimeout", ttlMs: 60_000 })
        ).toMatch(/Timeout set/);
        expect(setTimeout).toHaveBeenCalledWith(60_000);
      });
    });

    describe("calls that stay allowed without an approver", () => {
      it("allows tightening egress to block-all", async () => {
        const sandbox = await makeSandbox();
        const call = build(sandbox, {});
        expect(await call("sbox_set_egress", { mode: "block-all" })).toMatch(
          /Egress policy set to block-all/
        );
      });

      it("allows a TTL at or under the default cap", async () => {
        const sandbox = await makeSandbox();
        const call = build(sandbox, {});
        expect(
          await call("sbox_lifecycle", {
            action: "setTimeout",
            ttlMs: 30 * 60 * 1000,
          })
        ).toMatch(/Timeout set/);
      });

      it("allows reads, writes and exec", async () => {
        const sandbox = await makeSandbox();
        const call = build(sandbox, {});
        await call("sbox_fs_write", { content: "x", path: "/work/w.txt" });
        expect(await call("sbox_fs_read", { path: "/work/w.txt" })).toBe("x");
        expect(await call("sbox_exec", { command: "echo hi" })).toMatch(
          /\[exit 0\]/
        );
      });
    });

    describe("an approver that approves runs the action", () => {
      it("runs a destructive removal and a privileged port exposure", async () => {
        const sandbox = await makeSandbox();
        await sandbox.files.write("/work/x.txt", "x");
        const seen: string[] = [];
        const call = build(sandbox, {
          onApprovalRequest: (req) => {
            seen.push(`${req.tool}:${req.risk}`);
            return true;
          },
        });

        expect(await call("sbox_fs_remove", { path: "/work/x.txt" })).toMatch(
          /Removed/
        );
        expect(await call("sbox_expose_port", { port: 8080 })).toMatch(
          /Exposed port 8080/
        );
        expect(await call("sbox_set_egress", { mode: "allow-all" })).toMatch(
          /Egress policy set to allow-all/
        );
        expect(seen).toEqual([
          "sbox_fs_remove:destructive",
          "sbox_expose_port:privileged",
          "sbox_set_egress:privileged",
        ]);
      });

      it("supports an async approver", async () => {
        const sandbox = await makeSandbox();
        const call = build(sandbox, {
          onApprovalRequest: async () => {
            await Promise.resolve();
            return true;
          },
        });
        expect(
          await call("sbox_lifecycle", {
            action: "setTimeout",
            ttlMs: 365 * DAY_MS,
          })
        ).toMatch(/Timeout set/);
      });

      it("denies when the approver declines", async () => {
        const sandbox = await makeSandbox();
        const expose = vi.spyOn(sandbox.ports!, "expose");
        const call = build(sandbox, { onApprovalRequest: () => false });

        expect(await call("sbox_expose_port", { port: 8080 })).toMatch(
          /Approval denied/
        );
        expect(expose).not.toHaveBeenCalled();
      });
    });

    describe("deny mode", () => {
      it("denies destructive and privileged calls without consulting the approver", async () => {
        const sandbox = await makeSandbox();
        await sandbox.files.write("/work/d.txt", "d");
        const onApprovalRequest = vi.fn(() => true);
        const expose = vi.spyOn(sandbox.ports!, "expose");
        const call = build(sandbox, {
          defaults: { destructive: "deny", privileged: "deny" },
          onApprovalRequest,
        });

        expect(await call("sbox_fs_remove", { path: "/work/d.txt" })).toMatch(
          /Denied by policy/
        );
        expect(await call("sbox_expose_port", { port: 8080 })).toMatch(
          /Denied by policy/
        );
        expect(onApprovalRequest).not.toHaveBeenCalled();
        expect(expose).not.toHaveBeenCalled();
        expect(await (await sandbox.files.read("/work/d.txt")).text()).toBe(
          "d"
        );
      });

      it("does NOT restrict sbox_exec: exec is mutating and the sandbox is the boundary", async () => {
        const sandbox = await makeSandbox();
        const exec = vi.spyOn(sandbox.commands, "run");
        const call = build(sandbox, {
          defaults: { destructive: "deny", privileged: "deny" },
        });

        await call("sbox_exec", { command: "rm -rf /work" });

        expect(exec).toHaveBeenCalledOnce();
      });

      it("can gate exec explicitly with a rule", async () => {
        const sandbox = await makeSandbox();
        const exec = vi.spyOn(sandbox.commands, "run");
        const call = build(sandbox, {
          defaults: { destructive: "deny" },
          rules: { sbox_exec: () => "deny" },
        });

        expect(await call("sbox_exec", { command: "rm -rf /work" })).toMatch(
          /Denied by policy/
        );
        expect(exec).not.toHaveBeenCalled();
      });
    });

    describe("opting a category back to allow", () => {
      it("runs privileged actions with no approver when defaults.privileged is allow", async () => {
        const sandbox = await makeSandbox();
        const call = build(sandbox, { defaults: { privileged: "allow" } });
        expect(await call("sbox_expose_port", { port: 8080 })).toMatch(
          /Exposed port 8080/
        );
        expect(await call("sbox_set_egress", { mode: "allow-all" })).toMatch(
          /allow-all/
        );
      });

      it("runs destructive actions with no approver when defaults.destructive is allow", async () => {
        const sandbox = await makeSandbox();
        await sandbox.files.write("/work/r.txt", "r");
        const call = build(sandbox, { defaults: { destructive: "allow" } });
        expect(await call("sbox_fs_remove", { path: "/work/r.txt" })).toMatch(
          /Removed/
        );
      });
    });

    describe("audit log", () => {
      it("records the risk category and the reason for every outcome", async () => {
        const sandbox = await makeSandbox();
        const records: AuditRecord[] = [];
        const call = build(sandbox, {
          audit: (rec) => records.push(rec),
          limits: { maxTtlMs: 60_000 },
        });

        await call("sbox_fs_read", { path: "/nope" });
        await call("sbox_fs_remove", { path: "/nope" });
        await call("sbox_expose_port", { port: 8080 });
        await call("sbox_set_egress", { mode: "allow-all" });
        await call("sbox_set_egress", { mode: "block-all" });
        await call("sbox_lifecycle", { action: "setTimeout", ttlMs: 120_000 });

        expect(
          records.map((r) => [r.tool, r.risk, r.decision, r.reason])
        ).toEqual([
          ["sbox_fs_read", "safe", "allow", "policy-allow"],
          ["sbox_fs_remove", "destructive", "deny", "no-approver"],
          ["sbox_expose_port", "privileged", "deny", "no-approver"],
          ["sbox_set_egress", "privileged", "deny", "no-approver"],
          ["sbox_set_egress", "mutating", "allow", "policy-allow"],
          ["sbox_lifecycle", "privileged", "deny", "no-approver"],
        ]);
      });

      it("records approver outcomes", async () => {
        const sandbox = await makeSandbox();
        const records: AuditRecord[] = [];
        let answer = true;
        const call = build(sandbox, {
          audit: (rec) => records.push(rec),
          onApprovalRequest: () => answer,
        });

        await call("sbox_expose_port", { port: 8080 });
        answer = false;
        await call("sbox_expose_port", { port: 8081 });

        expect(records.map((r) => [r.risk, r.decision, r.reason])).toEqual([
          ["privileged", "allow", "approver-approved"],
          ["privileged", "deny", "approver-denied"],
        ]);
      });
    });

    describe("one-time warning", () => {
      it("warns once when ask is configured without an approver", async () => {
        const sandbox = await makeSandbox();
        build(sandbox, { defaults: { destructive: "ask" } });
        build(sandbox, { defaults: { destructive: "ask" } });

        expect(warn).toHaveBeenCalledOnce();
        expect(String(warn.mock.calls[0]?.[0])).toMatch(
          /onApprovalRequest.*denied/s
        );
      });

      it("stays quiet when an approver is configured", async () => {
        const sandbox = await makeSandbox();
        build(sandbox, { onApprovalRequest: () => true });
        expect(warn).not.toHaveBeenCalled();
      });

      it("stays quiet when no category asks", async () => {
        const sandbox = await makeSandbox();
        build(sandbox, {
          defaults: { destructive: "deny", privileged: "allow" },
        });
        expect(warn).not.toHaveBeenCalled();
      });
    });
  });
}
