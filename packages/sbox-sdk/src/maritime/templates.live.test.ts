import { expect, it } from "vitest";

import { SandboxError } from "../adapter/index.js";
import { createSandboxClient } from "../index.js";
import { maritime } from "./index.js";

const enabled =
  Boolean(process.env.MARITIME_API_KEY) &&
  process.env.MARITIME_LIVE_TEMPLATES === "1" &&
  Boolean(process.env.SBOX_LIVE?.split(",").includes("maritime"));

it.runIf(enabled)(
  "builds, boots and deletes a native Maritime template",
  async () => {
    const client = createSandboxClient({
      provider: maritime({ timeLimitMinutes: 5 }),
      telemetry: false,
    });
    const name = `sbox-live-${globalThis.crypto.randomUUID()}`;
    let vm: Awaited<ReturnType<typeof client.create>> | undefined;
    const failures: unknown[] = [];
    try {
      const ref = await client.templates!.build(
        { name, source: { image: "python:3.12-slim" } },
        { force: true }
      );
      vm = await client.create({ template: ref });
      expect((await vm.commands.run("echo from-template")).stdout.trim()).toBe(
        "from-template"
      );
    } catch (error) {
      failures.push(error);
    }
    const cleanups = await Promise.allSettled([
      vm?.destroy(),
      client.templates!.delete(name).catch((error: unknown) => {
        if (!(error instanceof SandboxError && error.code === "NotFound"))
          throw error;
      }),
    ]);
    try {
      await client.dispose();
    } catch (error) {
      failures.push(error);
    }
    failures.push(
      ...cleanups.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : []
      )
    );
    if (failures.length)
      throw new AggregateError(
        failures,
        "Maritime live template cleanup failed"
      );
  },
  15 * 60_000
);
