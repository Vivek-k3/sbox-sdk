import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * Guards the live-verification records (`src/live/verified.json`) that the docs
 * matrix, the adapter pages and the READMEs show. A badge only appears for a
 * real adapter whose last live run had no failed checks.
 */

interface Verification {
  date: string | null;
  failed: number | null;
  notes: string;
  passed: number | null;
  sdkVersion: string | null;
  skipped: number | null;
}

const root = join(import.meta.dirname, "..", "..");
const repoRoot = join(root, "..", "..");
const read = (path: string): string => readFileSync(path, "utf-8");

const { verified } = JSON.parse(
  read(join(root, "src", "live", "verified.json"))
) as { verified: Record<string, Verification> };

const pkg = JSON.parse(read(join(root, "package.json"))) as {
  exports: Record<string, unknown>;
};
/** Adapter ids are the `sbox-sdk/<id>` subpaths that have a live config. */
const registry = new Set(
  Object.keys(pkg.exports)
    .map((k) => k.replace(/^\.\//u, ""))
    .filter((id) => existsSync(join(root, "src", id, "live.ts")))
);

const generated = JSON.parse(
  read(join(repoRoot, "apps", "web", "lib", "capabilities.generated.json"))
) as Record<string, { verified: Verification | null }>;

const badge = (rec: Verification | undefined): string => {
  if (!rec) {
    return "—";
  }
  return rec.date ? `✅ ${rec.date}` : "✅ earlier run";
};

describe("live verification records", () => {
  it("has at least one record", () => {
    expect(Object.keys(verified).length).toBeGreaterThan(0);
  });

  it.each(Object.keys(verified))("%s names a real registry provider", (id) => {
    expect(registry.has(id)).toBe(true);
  });

  it.each(Object.entries(verified))("%s record is well formed", (_id, rec) => {
    const counts = [rec.passed, rec.skipped, rec.failed];
    if (rec.date === null) {
      // An undated record carries no numbers: nothing is claimed beyond "passed earlier".
      expect(rec.sdkVersion).toBeNull();
      expect(counts).toEqual([null, null, null]);
    } else {
      expect(rec.date).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
      expect(Number.isNaN(Date.parse(rec.date))).toBe(false);
      expect(rec.sdkVersion).toMatch(/^\d+\.\d+\.\d+/u);
      for (const n of counts) {
        expect(Number.isInteger(n)).toBe(true);
      }
      expect(rec.passed).toBeGreaterThan(0);
    }
    // Never record a provider as verified when a check failed.
    expect(rec.failed ?? 0).toBe(0);
    // A skip must say why.
    if ((rec.skipped ?? 0) > 0) {
      expect(rec.notes.length).toBeGreaterThan(0);
    }
  });

  it("is embedded in the generated capability matrix", () => {
    // Fails with a stale-data hint when verified.json changed without
    // `pnpm --filter sbox-sdk gen:capabilities`.
    for (const [id, entry] of Object.entries(generated)) {
      expect(entry.verified, id).toEqual(verified[id] ?? null);
    }
    for (const id of Object.keys(verified)) {
      expect(generated[id], id).toBeDefined();
    }
  });

  it.each(["README.md", join("packages", "sbox-sdk", "README.md")])(
    "%s provider table badges match the records",
    (file) => {
      const rows = read(join(repoRoot, file))
        .split("\n")
        .filter((line) => /^\|.*`sbox-sdk\/[a-z0-9-]+`/u.test(line));
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        const id = /`sbox-sdk\/([a-z0-9-]+)`/u.exec(row)?.[1] ?? "";
        const cells = row.split("|").map((c) => c.trim());
        // Leading and trailing "|" produce empty first and last cells.
        expect(cells.at(-2), id).toBe(badge(verified[id]));
      }
    }
  );
});
