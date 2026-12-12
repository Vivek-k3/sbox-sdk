"use client";

import Link from "next/link";

import { PROVIDERS } from "@/lib/capabilities";
import type { LiveVerification } from "@/lib/capabilities";
import { mergeLiveVerification, useLiveResults } from "@/lib/live-results";

const RECORD_ORDER = [
  "e2b",
  "daytona",
  "modal",
  "vercel",
  "docker",
  "agentos",
] as const;

const PROVIDER_MAP = new Map(PROVIDERS.map((p) => [p.id, p]));

const renderStatus = (rec: LiveVerification) => {
  if ((rec.failed ?? 0) > 0) {
    return (
      <span className="font-mono text-destructive text-xs">
        {rec.lastVerified
          ? `last verified ${rec.lastVerified}`
          : "no passing run"}{" "}
        · failing since {rec.failingSince ?? rec.date ?? "unknown"}
      </span>
    );
  }
  if (rec.date === null) {
    return (
      <span className="font-mono text-muted-foreground text-xs">earlier</span>
    );
  }
  return <span className="font-mono text-xs">{rec.date}</span>;
};

/**
 * Displays the latest dated live-verification results per provider from the
 * `live-results` branch, falling back to PR #75's static `verified.json`
 * records and preserving `last verified` / `failing since` on failures.
 */
export const LiveResultsTable = () => {
  const liveResults = useLiveResults();

  const rows = RECORD_ORDER.map((id) => {
    const provider = PROVIDER_MAP.get(id);
    if (!provider) {
      return null;
    }
    const record = mergeLiveVerification(
      provider.verified,
      liveResults[id] ?? null
    );
    if (!record) {
      return null;
    }
    return { provider, record };
  }).filter((row): row is NonNullable<typeof row> => row !== null);

  return (
    <div className="not-prose my-6 overflow-x-auto rounded-xl border border-border">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="border-border border-b bg-muted/40 text-left font-mono text-muted-foreground text-xs">
            <th className="px-4 py-2.5">Adapter</th>
            <th className="px-4 py-2.5">Status</th>
            <th className="px-4 py-2.5">SDK version</th>
            <th className="px-4 py-2.5 text-right">Passed</th>
            <th className="px-4 py-2.5 text-right">Skipped</th>
            <th className="px-4 py-2.5 text-right">Failed</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ provider, record }) => {
            const failing = (record.failed ?? 0) > 0;
            return (
              <tr
                className="border-border/60 border-t align-top"
                id={provider.id}
                key={provider.id}
              >
                <td className="px-4 py-2.5 font-medium">
                  <Link
                    className="underline-offset-2 hover:underline"
                    href={provider.href}
                  >
                    {provider.name}
                  </Link>
                </td>
                <td className="px-4 py-2.5">
                  <div>{renderStatus(record)}</div>
                  {failing && record.failures && record.failures.length > 0 ? (
                    <div className="mt-1 font-mono text-destructive text-xs">
                      Failed checks: {record.failures.join(", ")}
                    </div>
                  ) : null}
                  {record.runUrl ? (
                    <div className="mt-0.5 text-muted-foreground text-xs">
                      <a
                        className="underline underline-offset-2"
                        href={record.runUrl}
                        rel="noreferrer"
                        target="_blank"
                      >
                        CI run
                      </a>
                    </div>
                  ) : null}
                </td>
                <td className="px-4 py-2.5 font-mono text-xs">
                  {record.sdkVersion ?? "not dated"}
                </td>
                <td className="px-4 py-2.5 text-right font-mono text-xs">
                  {record.passed ?? "n/a"}
                </td>
                <td className="px-4 py-2.5 text-right font-mono text-xs">
                  {record.skipped ?? "n/a"}
                </td>
                <td
                  className={
                    failing
                      ? "px-4 py-2.5 text-right font-mono text-destructive text-xs"
                      : "px-4 py-2.5 text-right font-mono text-xs"
                  }
                >
                  {record.failed ?? "n/a"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};
