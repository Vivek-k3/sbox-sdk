"use client";

import posthog from "posthog-js";
import { Fragment, useRef, useState } from "react";

import {
  CAPABILITY_GROUPS,
  describeLiveVerification,
  nativeCount,
  PROVIDERS,
  SIZE_PRESETS,
  SPEC_FIELDS,
} from "@/lib/capabilities";
import type {
  Idempotency,
  Limits,
  LiveVerification,
  Provider,
  Resources,
  SpecFidelity,
} from "@/lib/capabilities";
import { PROVIDER_ICONS } from "@/lib/icons";
import { mergeLiveVerification, useLiveResults } from "@/lib/live-results";
import { cn } from "@/lib/utils";

/**
 * How a cell renders. `full` / `half` / `none` are the native / emulated /
 * unsupported dots; `bad` is a cross for an explicit rejection; `text` prints a
 * short value (limits).
 */
type Tone = "full" | "half" | "none" | "bad" | "text";

interface Cell {
  /** Shown in the hover readout and the cell title. */
  detail: string;
  /** Printed in the cell for `text` tone. */
  text?: string;
  tone: Tone;
}

interface Row {
  cell: (p: Provider, liveResults: Record<string, LiveVerification>) => Cell;
  key: string;
  label: string;
}

interface Group {
  group: string;
  rows: Row[];
}

interface Hover {
  col: number;
  detail: string;
  provider: string;
  row: string;
  tone: Tone;
}

const LEVEL_TONE = {
  emulated: "half",
  native: "full",
  unsupported: "none",
} as const satisfies Record<string, Tone>;

const IDEMPOTENCY_TONE: Record<Idempotency, Tone> = {
  "best-effort": "half",
  exact: "full",
  none: "none",
};

const FIDELITY_TONE: Record<SpecFidelity, Tone> = {
  approximate: "half",
  exact: "full",
  ignored: "none",
  rejected: "bad",
};

const gb = (mb: number) => `${Number((mb / 1024).toFixed(1))} GB`;

const describeSize = (r: Resources): string =>
  [
    r.vcpus === undefined ? null : `${r.vcpus} vCPU`,
    r.memoryMB === undefined ? null : `${gb(r.memoryMB)} RAM`,
    r.diskMB === undefined ? null : `${gb(r.diskMB)} disk`,
  ]
    .filter(Boolean)
    .join(" · ");

const duration = (ms: number): string => {
  if (ms % 3_600_000 === 0) {
    return `${ms / 3_600_000}h`;
  }
  if (ms % 60_000 === 0) {
    return `${ms / 60_000}m`;
  }
  if (ms % 1000 === 0) {
    return `${ms / 1000}s`;
  }
  return `${ms}ms`;
};

const limitRow = (
  key: keyof Limits,
  label: string,
  format: (n: number) => string = String
): Row => ({
  cell: (p) => {
    const value = p.contract.limits[key];
    return value === undefined
      ? { detail: "no declared limit", tone: "none" }
      : { detail: format(value), text: format(value), tone: "text" };
  },
  key: `limit:${key}`,
  label,
});

const GROUPS: Group[] = [
  {
    group: "live conformance",
    rows: [
      {
        cell: (p, liveResults) => {
          const v = mergeLiveVerification(
            p.verified,
            liveResults[p.id] ?? null
          );
          if (!v) {
            return { detail: "no live run recorded", tone: "none" };
          }
          if ((v.failed ?? 0) > 0) {
            return {
              detail: describeLiveVerification(v),
              text: v.lastVerified
                ? `${v.lastVerified} !`
                : `failing ${v.failingSince ?? v.date ?? ""}`.trim(),
              tone: "bad",
            };
          }
          return {
            detail: describeLiveVerification(v),
            text: v.date ?? "earlier",
            tone: "text",
          };
        },
        key: "verifiedLive",
        label: "verified live",
      },
    ],
  },
  ...CAPABILITY_GROUPS.map((g) => ({
    group: g.group,
    rows: g.caps.map(
      (cap): Row => ({
        cell: (p) => ({
          detail: p.caps[cap.key],
          tone: LEVEL_TONE[p.caps[cap.key]],
        }),
        key: cap.key,
        label: cap.label,
      })
    ),
  })),
  {
    group: "create contract",
    rows: [
      {
        cell: (p) => ({
          detail: `${p.contract.idempotency}: ${
            p.contract.idempotency === "none"
              ? "an ambiguous create failure is not retried"
              : "a failed create is safe to retry"
          }`,
          tone: IDEMPOTENCY_TONE[p.contract.idempotency],
        }),
        key: "idempotency",
        label: "idempotency",
      },
    ],
  },
  {
    group: "spec fidelity",
    rows: SPEC_FIELDS.map(
      (field): Row => ({
        cell: (p) => ({
          detail: p.contract.specSupport[field],
          tone: FIDELITY_TONE[p.contract.specSupport[field]],
        }),
        key: `spec:${field}`,
        label: field,
      })
    ),
  },
  {
    group: "size presets",
    rows: SIZE_PRESETS.map(
      (preset): Row => ({
        cell: (p) => {
          const r = p.contract.sizes[preset];
          if (!r) {
            return { detail: "no such tier", tone: "none" };
          }
          return p.contract.nativeSizes
            ? { detail: `${describeSize(r)} (native tier)`, tone: "full" }
            : { detail: `${describeSize(r)} (default ladder)`, tone: "half" };
        },
        key: `size:${preset}`,
        label: preset,
      })
    ),
  },
  {
    group: "limits",
    rows: [
      limitRow("maxPorts", "maxPorts"),
      limitRow("maxLabels", "maxLabels"),
      limitRow("maxLabelKeyLength", "labelKeyLength"),
      limitRow("maxLabelValueLength", "labelValueLength"),
      limitRow("minIdleTimeoutMs", "minIdleTimeout", duration),
      limitRow("idleTimeoutStepMs", "idleTimeoutStep", duration),
      limitRow("minMaxAgeMs", "minMaxAge", duration),
      limitRow("maxAgeStepMs", "maxAgeStep", duration),
    ],
  },
];

const Indicator = ({ cell }: { cell: Cell }) => {
  switch (cell.tone) {
    case "full": {
      return <span aria-hidden className="size-2.5 rounded-full bg-native" />;
    }
    case "half": {
      return (
        <span
          aria-hidden
          className="size-2.5 rounded-full border-[1.5px] border-emulated"
        />
      );
    }
    case "bad": {
      return cell.text ? (
        <span className="font-mono text-[10px] text-destructive">
          {cell.text}
        </span>
      ) : (
        <span aria-hidden className="text-[11px] text-destructive leading-none">
          ✕
        </span>
      );
    }
    case "text": {
      return (
        <span className="font-mono text-[10px] text-muted-foreground">
          {cell.text}
        </span>
      );
    }
    default: {
      return <span aria-hidden className="h-px w-2.5 bg-foreground/20" />;
    }
  }
};

export const CapabilityMatrix = () => {
  const liveResults = useLiveResults();
  const [hover, setHover] = useState<Hover | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTracked = useRef<string | null>(null);

  const trackHover = (next: Hover) => {
    const key = `${next.provider}:${next.row}:${next.detail}`;
    if (lastTracked.current === key) {
      return;
    }
    if (hoverTimer.current) {
      clearTimeout(hoverTimer.current);
    }
    hoverTimer.current = setTimeout(() => {
      lastTracked.current = key;
      posthog.capture("capability_matrix_hovered", {
        capability: next.row,
        level: next.detail,
        provider: next.provider,
      });
    }, 400);
  };

  return (
    <div className="not-prose my-6">
      <div className="flex h-6 items-center font-mono text-xs">
        {hover ? (
          <span className="text-muted-foreground">
            <span className="text-foreground">{hover.provider}</span>
            <span className="text-dim"> · </span>
            {hover.row}
            <span className="text-dim"> — </span>
            <span
              className={cn(
                hover.tone === "full" && "text-native",
                hover.tone === "half" && "text-emulated",
                hover.tone === "none" && "text-dim",
                hover.tone === "bad" && "text-destructive",
                hover.tone === "text" && "text-foreground"
              )}
            >
              {hover.detail}
            </span>
          </span>
        ) : (
          <span className="text-dim">Hover a cell to inspect.</span>
        )}
      </div>

      <div className="mt-3 overflow-x-auto rounded-xl border border-border">
        <table className="w-full min-w-[44rem] border-collapse text-sm">
          <caption className="sr-only">
            Capability support and create contract by provider.
          </caption>
          <thead>
            <tr className="border-border border-b">
              <th
                className="sticky left-0 z-10 bg-background px-4 py-3 text-left font-data font-medium text-[10px] text-dim uppercase tracking-[0.16em]"
                scope="col"
              >
                Capability
              </th>
              {PROVIDERS.map((p, ci) => {
                const Icon = PROVIDER_ICONS[p.id];
                return (
                  <th
                    className={cn(
                      "px-2 py-3 text-center align-bottom transition-colors",
                      hover?.col === ci && "bg-accent/60"
                    )}
                    key={p.id}
                    scope="col"
                  >
                    {Icon ? (
                      <Icon className="mx-auto mb-1 size-4 text-foreground" />
                    ) : null}
                    <span className="block font-mono text-foreground text-xs">
                      {p.name}
                    </span>
                    <span className="mt-0.5 block font-data text-[9px] text-dim tracking-[0.1em]">
                      {nativeCount(p)}n
                    </span>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {GROUPS.map((group) => (
              <Fragment key={group.group}>
                <tr>
                  <th
                    className="bg-muted/40 py-1.5 text-left font-data text-[9px] text-dim uppercase tracking-[0.2em]"
                    colSpan={PROVIDERS.length + 1}
                    scope="colgroup"
                  >
                    <span className="sticky left-0 px-4">{group.group}</span>
                  </th>
                </tr>
                {group.rows.map((row) => (
                  <tr
                    className="border-border/60 border-t transition-colors hover:bg-accent/40"
                    key={row.key}
                  >
                    <th
                      className="sticky left-0 z-10 bg-background px-4 py-2 text-left font-mono font-normal text-muted-foreground text-xs whitespace-nowrap"
                      scope="row"
                    >
                      {row.label}
                    </th>
                    {PROVIDERS.map((p, ci) => {
                      const cell = row.cell(p, liveResults);
                      return (
                        <td
                          className={cn(
                            "px-2 py-2 transition-colors",
                            hover?.col === ci && "bg-accent/60"
                          )}
                          key={p.id}
                          onMouseEnter={() => {
                            const next = {
                              col: ci,
                              detail: cell.detail,
                              provider: p.name,
                              row: row.label,
                              tone: cell.tone,
                            };
                            setHover(next);
                            trackHover(next);
                          }}
                          onMouseLeave={() => setHover(null)}
                          title={`${p.name} · ${row.label} — ${cell.detail}`}
                        >
                          <span className="flex items-center justify-center">
                            <Indicator cell={cell} />
                          </span>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 font-mono text-muted-foreground text-xs">
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2.5 rounded-full bg-native" /> native · exact ·
          native tier
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2.5 rounded-full border-[1.5px] border-emulated" />{" "}
          emulated · approximate · best-effort · default ladder
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-px w-2.5 bg-foreground/20" /> unsupported · ignored
          · none
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="text-[11px] text-destructive">✕</span> rejected
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="text-[10px]">date</span> last live conformance run (
          <span className="text-destructive">!</span> = failing since)
        </span>
      </div>
    </div>
  );
};
