"use client";

import Link from "next/link";

import { describeLiveVerification } from "@/lib/capabilities";
import { useLiveVerification } from "@/lib/live-results";

/**
 * A short line on an adapter page saying when the live conformance suite last
 * passed (or when a failure started, preserving the last verified date). Renders
 * nothing for adapters with no live record, so it never claims more than the
 * data does.
 *
 * Usage in MDX: `<LiveVerified provider="e2b" />`
 */
export const LiveVerified = ({ provider }: { provider: string }) => {
  const record = useLiveVerification(provider);
  if (!record) {
    return null;
  }

  const failing = (record.failed ?? 0) > 0;

  return (
    <p className="not-prose my-4 text-muted-foreground text-sm">
      <span
        className={
          failing ? "font-mono text-destructive" : "font-mono text-foreground"
        }
      >
        {describeLiveVerification(record)}.
      </span>{" "}
      Reproduce with{" "}
      <code className="font-mono text-xs">
        pnpm --filter sbox-sdk test:live
      </code>
      : see{" "}
      <Link
        className="underline underline-offset-2"
        href={`/general/live-verification#${provider}`}
      >
        live verification
      </Link>
      {record.runUrl ? (
        <>
          {" "}
          (
          <a
            className="underline underline-offset-2"
            href={record.runUrl}
            rel="noreferrer"
            target="_blank"
          >
            latest CI run
          </a>
          )
        </>
      ) : null}
      .
    </p>
  );
};
