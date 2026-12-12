import Link from "next/link";

import { describeLiveVerification, liveVerification } from "@/lib/capabilities";

/**
 * A short line on an adapter page saying when the live conformance suite last
 * passed, with a link to how to reproduce it. Renders nothing for adapters
 * with no live record, so it never claims more than the data does.
 *
 * Usage in MDX: `<LiveVerified provider="e2b" />`
 */
export const LiveVerified = ({ provider }: { provider: string }) => {
  const record = liveVerification(provider);
  if (!record) {
    return null;
  }

  return (
    <p className="not-prose my-4 text-muted-foreground text-sm">
      <span className="font-mono text-foreground">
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
      .
    </p>
  );
};
