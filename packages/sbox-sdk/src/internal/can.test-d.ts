/**
 * Type-level proof that `sandbox.can("<cap>")` narrows the gated namespace:
 * inside the guard the property is the real API, not `T | undefined`. Covers
 * both the zero-config client (generic `Sandbox`) and a typed provider —
 * and that factories which default `opts` type-check with no arguments.
 */
import { expectTypeOf } from "vitest";

import { e2b } from "../e2b/index.js";
import type { E2BOptions } from "../e2b/index.js";
import { createSandboxClient } from "../index.js";
import { memory } from "../memory/index.js";
import { runloop } from "../runloop/index.js";
import type { RunloopOptions } from "../runloop/index.js";
import { styne } from "../styne/index.js";
import type { StyneOptions } from "../styne/index.js";
import type {
  CodeAPI,
  NetworkAPI,
  PortsAPI,
  PtyAPI,
  SnapshotsAPI,
  SshAPI,
} from "./types.js";

export async function _canNarrowsGatedNamespaces(): Promise<void> {
  // Zero-config client: a generic Sandbox<Caps> with every gate unknown.
  const client = createSandboxClient();
  const sb = await client.create();

  if (sb.can("snapshot")) {
    expectTypeOf(sb.snapshots).toMatchTypeOf<SnapshotsAPI>();
  }
  if (sb.can("codeInterpreter")) {
    expectTypeOf(sb.code).toMatchTypeOf<CodeAPI>();
  }
  if (sb.can("exposePort")) {
    expectTypeOf(sb.ports).toMatchTypeOf<PortsAPI>();
  }
  if (sb.can("egressControl")) {
    expectTypeOf(sb.network).toMatchTypeOf<NetworkAPI>();
  }
  if (sb.can("ssh")) {
    expectTypeOf(sb.ssh).toMatchTypeOf<SshAPI>();
  }
  if (sb.can("pty")) {
    expectTypeOf(sb.pty).toMatchTypeOf<PtyAPI>();
  }

  // A typed provider: the guard still narrows (here, from a known-present API).
  const e2bClient = createSandboxClient({ provider: e2b({ apiKey: "x" }) });
  const eb = await e2bClient.create();
  if (eb.can("snapshot")) {
    expectTypeOf(eb.snapshots).toMatchTypeOf<SnapshotsAPI>();
  }

  // The memory provider has snapshot native: narrow and use the namespace.
  const memClient = createSandboxClient({ provider: memory() });
  const msb = await memClient.create();
  if (msb.can("snapshot")) {
    expectTypeOf(msb.snapshots.create).toBeFunction();
    expectTypeOf(msb.snapshots).toMatchTypeOf<SnapshotsAPI>();
  }
}

// Factories whose implementations default `opts` (`(opts = {})`) are callable
// with no arguments; the emitted signature must stay optional.
export function _adaptersCallableWithNoArgs(): void {
  e2b();
  memory();
  runloop();
  styne();
  expectTypeOf(e2b).toBeCallableWith();
  expectTypeOf(memory).toBeCallableWith();
  expectTypeOf(runloop).toBeCallableWith();
  expectTypeOf(styne).toBeCallableWith();
  expectTypeOf(e2b).parameter(0).toEqualTypeOf<E2BOptions | undefined>();
  expectTypeOf(styne).parameter(0).toEqualTypeOf<StyneOptions | undefined>();
  expectTypeOf(runloop)
    .parameter(0)
    .toEqualTypeOf<RunloopOptions | undefined>();
}
