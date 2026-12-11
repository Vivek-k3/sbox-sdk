/**
 * Provider factories whose options are all optional must typecheck with no
 * argument (the documented `daytona()` form); a factory with a required
 * option must still demand it. Checks the source types, which are what the
 * emitted `.d.ts` files carry.
 */
import { expectTypeOf } from "vitest";

import { defineProvider } from "./adapter/index.js";
import { awsLambda } from "./aws-lambda/index.js";
import { daytona } from "./daytona/index.js";
import { e2b } from "./e2b/index.js";
import type { SandboxProvider } from "./internal/types.js";
import type { MemoryCaps } from "./memory/index.js";
import { modal } from "./modal/index.js";
import { upstashBox } from "./upstash-box/index.js";

export function _zeroArgFactories(): void {
  daytona();
  modal();
  awsLambda();
  e2b();
  expectTypeOf(daytona).toBeCallableWith();
  expectTypeOf(modal).toBeCallableWith();
  expectTypeOf(awsLambda).toBeCallableWith();
  expectTypeOf(e2b).toBeCallableWith();
  // Passing options still works and keeps their types.
  daytona({ apiKey: "k" });
  // @ts-expect-error -- unknown option
  daytona({ nope: 1 });
}

export function _requiredOptionsStayRequired(): void {
  // `apiKey` is required in UpstashBoxOptions, so every overload needs opts.
  // @ts-expect-error -- missing apiKey
  upstashBox();
  upstashBox({ apiKey: "k" });

  const withRequired = defineProvider(
    (_opts: { binding: string }) => ({}) as SandboxProvider<MemoryCaps, unknown>
  );
  // @ts-expect-error -- `binding` is required
  withRequired();
  withRequired({ binding: "b" });

  const allOptional = defineProvider(
    (_opts: { region?: string } = {}) =>
      ({}) as SandboxProvider<MemoryCaps, unknown>
  );
  allOptional();
  allOptional({ region: "x" });
}
