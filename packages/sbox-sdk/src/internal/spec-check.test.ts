import { describe, expect, it } from "vitest";

import { memory } from "../memory/index.js";
import { router } from "../router/index.js";
import { DEFAULT_SIZES, resolveFlags } from "./capabilities.js";
import type { CapabilityFlags } from "./capabilities.js";
import { createSandboxClient } from "./client.js";
import { NotSupportedError, SandboxError } from "./errors.js";
import type { SandboxProvider } from "./types.js";

/** A memory provider with overridden flags and a create that can fail first. */
function fake(
  flags: Partial<CapabilityFlags>,
  failFirst?: SandboxError
): SandboxProvider & { calls: () => number } {
  const base = memory();
  let calls = 0;
  return {
    ...base,
    calls: () => calls,
    create(spec, ctx) {
      calls++;
      if (failFirst && calls === 1) {
        throw failFirst;
      }
      return base.create(spec, ctx);
    },
    flags: { ...base.flags, ...flags },
  };
}

const clientFor = (provider: SandboxProvider, strictSpec = false) =>
  createSandboxClient({
    provider,
    retry: { delayMs: () => 0, retries: 2 },
    strictSpec,
    telemetry: false,
  });

describe("resolveFlags", () => {
  it("defaults to no idempotency, exact spec support and no limits", () => {
    const f = resolveFlags({
      exitCodeNative: true,
      perCommandEnvCwd: true,
      preservesDiskOnStop: false,
      preservesMemoryOnPause: false,
      previewModel: "none",
    });
    expect(f.idempotency).toBe("none");
    expect(f.limits).toEqual({});
    expect(f.specSupport.vcpus).toBe("exact");
    expect(f.specSupport.maxAgeMs).toBe("exact");
  });

  it("merges a partial specSupport over the defaults", () => {
    const f = resolveFlags({
      ...memory().flags,
      specSupport: { diskMB: "ignored" },
    });
    expect(f.specSupport.diskMB).toBe("ignored");
    expect(f.specSupport.memoryMB).toBe("exact");
  });
});

describe("limits", () => {
  it("rejects too many ports before calling the provider", async () => {
    const p = fake({ limits: { maxPorts: 2 } });
    await expect(
      clientFor(p).create({ ports: [3000, 3001, 3002] })
    ).rejects.toMatchObject({ code: "Validation" });
    expect(p.calls()).toBe(0);
  });

  it("counts duplicate ports once", async () => {
    const p = fake({ limits: { maxPorts: 1 } });
    const sb = await clientFor(p).create({ ports: [3000, 3000] });
    await sb.destroy();
  });

  it("rejects too many labels, including defaultMetadata", async () => {
    const p = fake({ limits: { maxLabels: 2 } });
    const client = createSandboxClient({
      defaultMetadata: { team: "x" },
      provider: p,
      telemetry: false,
    });
    await expect(
      client.create({ metadata: { a: "1", b: "2" } })
    ).rejects.toThrow(/at most 2 metadata entries; got 3/);
  });

  it("rejects label keys and values past their length limits", async () => {
    const p = fake({
      limits: { maxLabelKeyLength: 3, maxLabelValueLength: 4 },
    });
    await expect(
      clientFor(p).create({ metadata: { long: "v" } })
    ).rejects.toThrow(/metadata key "long"/);
    await expect(
      clientFor(p).create({ metadata: { k: "12345" } })
    ).rejects.toThrow(/metadata value for "k"/);
  });
});

describe("strictSpec", () => {
  const p = () =>
    fake({ specSupport: { diskMB: "ignored", idleTimeoutMs: "ignored" } });

  it("lets ignored fields through by default", async () => {
    const sb = await clientFor(p()).create({ resources: { diskMB: 1024 } });
    await sb.destroy();
  });

  it("throws NotSupported for an ignored resource field", async () => {
    const err = await clientFor(p(), true)
      .create({ resources: { diskMB: 1024 } })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotSupportedError);
    expect((err as NotSupportedError).feature).toBe("resources.diskMB");
  });

  it("throws NotSupported for an ignored lifecycle field", async () => {
    await expect(
      clientFor(p(), true).create({ lifecycle: { idleTimeoutMs: 60_000 } })
    ).rejects.toThrow(/lifecycle\.idleTimeoutMs/);
  });

  it("allows approximate fields", async () => {
    const q = fake({ specSupport: { memoryMB: "approximate" } });
    const sb = await clientFor(q, true).create({
      resources: { memoryMB: 1000 },
    });
    await sb.destroy();
  });
});

describe("create retries and idempotency", () => {
  const timeout = () =>
    new SandboxError("Timeout", "slow", { retryable: true });

  it("retries an ambiguous failure when the provider is idempotent", async () => {
    for (const mode of ["exact", "best-effort"] as const) {
      const p = fake({ idempotency: mode }, timeout());
      const sb = await clientFor(p).create();
      expect(p.calls()).toBe(2);
      await sb.destroy();
    }
  });

  it("does not retry an ambiguous failure without idempotency", async () => {
    const p = fake({ idempotency: "none" }, timeout());
    await expect(clientFor(p).create()).rejects.toMatchObject({
      code: "Timeout",
    });
    expect(p.calls()).toBe(1);
  });

  it("still retries a rate limit without idempotency", async () => {
    const p = fake(
      { idempotency: "none" },
      new SandboxError("QuotaExceeded", "429", { retryable: true })
    );
    const sb = await clientFor(p).create();
    expect(p.calls()).toBe(2);
    await sb.destroy();
  });
});

describe("router merges the contract flags", () => {
  it("takes the weakest idempotency, weakest fidelity and tightest limits", () => {
    const r = router({
      candidates: [
        {
          name: "a",
          provider: fake({
            idempotency: "exact",
            limits: { maxLabels: 5, maxPorts: 15, minIdleTimeoutMs: 60_000 },
            specSupport: { diskMB: "approximate" },
          }),
        },
        {
          name: "b",
          provider: fake({
            idempotency: "best-effort",
            limits: { maxLabels: 3, minIdleTimeoutMs: 1000 },
            specSupport: { diskMB: "ignored", vcpus: "approximate" },
          }),
        },
      ],
    });
    const f = resolveFlags(r.flags);
    expect(f.idempotency).toBe("best-effort");
    expect(f.limits).toEqual({
      maxLabels: 3,
      maxPorts: 15,
      minIdleTimeoutMs: 60_000,
    });
    expect(f.specSupport.diskMB).toBe("ignored");
    expect(f.specSupport.vcpus).toBe("approximate");
    expect(f.specSupport.memoryMB).toBe("exact");
  });
});

describe("size presets", () => {
  it("expands a preset through the default ladder", async () => {
    let seen: unknown;
    const base = memory();
    const p: SandboxProvider = {
      ...base,
      create(spec, ctx) {
        seen = spec.resources;
        return base.create(spec, ctx);
      },
    };
    const sb = await clientFor(p).create({ size: "medium" });
    expect(seen).toEqual(DEFAULT_SIZES.medium);
    await sb.destroy();
  });

  it("lets explicit resources override the preset", async () => {
    let seen: unknown;
    const base = memory();
    const p: SandboxProvider = {
      ...base,
      create(spec, ctx) {
        seen = spec;
        return base.create(spec, ctx);
      },
      flags: {
        ...base.flags,
        sizes: { small: { diskMB: 1, memoryMB: 2, vcpus: 3 } },
      },
    };
    const sb = await clientFor(p).create({
      resources: { memoryMB: 99 },
      size: "small",
    });
    expect(seen).toMatchObject({
      requestedResources: { memoryMB: 99 },
      resources: { diskMB: 1, memoryMB: 99, vcpus: 3 },
    });
    await sb.destroy();
  });

  it("rejects a preset a fixed-tier provider lacks", async () => {
    const p = fake({ sizes: { small: { vcpus: 2 } } });
    await expect(clientFor(p).create({ size: "xlarge" })).rejects.toThrow(
      /has no "xlarge" size \(offers "small"\)/
    );
    expect(p.calls()).toBe(0);
  });

  it("expands per route and fails over from a route without the preset", async () => {
    const seen: unknown[] = [];
    const tracked = (sizes?: CapabilityFlags["sizes"]): SandboxProvider => {
      const base = memory();
      return {
        ...base,
        create(spec, ctx) {
          seen.push(spec.resources);
          return base.create(spec, ctx);
        },
        flags: { ...base.flags, ...(sizes ? { sizes } : {}) },
      };
    };
    const client = createSandboxClient({
      provider: router({
        candidates: [
          { name: "tiers", provider: tracked({ small: { vcpus: 2 } }) },
          { name: "ladder", provider: tracked() },
        ],
      }),
      telemetry: false,
    });
    const small = await client.create({ size: "small" });
    expect(seen.at(-1)).toEqual({ vcpus: 2 });
    const big = await client.create({ size: "xlarge" });
    expect(seen.at(-1)).toEqual(DEFAULT_SIZES.xlarge);
    await small.destroy();
    await big.destroy();
  });
});

describe("native size tiers line up with the adapters' own pickers", () => {
  it("upstash-box presets select the matching Box size", async () => {
    const { pickSize, upstashBox } = await import("../upstash-box/index.js");
    const sizes = resolveFlags(upstashBox({ apiKey: "x" }).flags).sizes;
    expect(pickSize(sizes.small)).toBe("small");
    expect(pickSize(sizes.medium)).toBe("medium");
    expect(pickSize(sizes.large)).toBe("large");
    expect(sizes.xlarge).toBeUndefined();
  });

  it("freestyle presets select the matching base snapshot", async () => {
    const { freestyle, pickBaseSnapshot } =
      await import("../freestyle/index.js");
    const sizes = resolveFlags(freestyle({ apiKey: "x" }).flags).sizes;
    expect(pickBaseSnapshot(sizes.small)).toBe("freestyle/ubuntu-sm");
    expect(pickBaseSnapshot(sizes.medium)).toBe("freestyle/ubuntu");
    expect(pickBaseSnapshot(sizes.large)).toBe("freestyle/ubuntu-lg");
    expect(pickBaseSnapshot(sizes.xlarge)).toBe("freestyle/ubuntu-xl");
  });
});
