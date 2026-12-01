import type { Box, EphemeralBox } from "@upstash/box";
import { expectTypeOf } from "vitest";

import { createSandboxClient } from "../index.js";
import type { PortsAPI, PtyAPI, SshAPI } from "../internal/types.js";
import { upstashBox } from "./index.js";

const ephemeral = createSandboxClient({
  provider: upstashBox({ apiKey: "test", ephemeral: true }),
});
const ordinary = createSandboxClient({
  provider: upstashBox({ apiKey: "test" }),
});
const ssh = createSandboxClient({
  provider: upstashBox({ apiKey: "test", experimentalSsh: true }),
});

async function checkTypes() {
  const sb = await ephemeral.create();
  expectTypeOf(sb.raw()).toEqualTypeOf<EphemeralBox>();
  expectTypeOf(sb.ports).toEqualTypeOf<undefined>();
  expectTypeOf(sb.pty).toEqualTypeOf<undefined>();
  expectTypeOf(sb.ssh).toEqualTypeOf<undefined>();
  expectTypeOf(
    upstashBox({ apiKey: "test", ephemeral: true }).capabilities.pause
  ).toEqualTypeOf<"unsupported">();
  const box = await ordinary.create();
  expectTypeOf(box.raw()).toEqualTypeOf<Box>();
  expectTypeOf(box.ports).toEqualTypeOf<PortsAPI>();
  expectTypeOf(box.pty).toEqualTypeOf<PtyAPI>();
  expectTypeOf(box.ssh).toEqualTypeOf<undefined>();
  expectTypeOf((await ssh.create()).ssh).toEqualTypeOf<SshAPI>();
}
void checkTypes;
