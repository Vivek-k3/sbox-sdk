import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  PROVIDER_SDKS,
  TESTED_RANGES,
  loadSdk,
  providerSdkTypeError,
  readInstalledSdkVersion,
  resetSdkVersionState,
  satisfiesTestedRange,
  sdkMismatchError,
  warnUntestedSdk,
} from "./sdk-versions.js";

const pkgJson = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf-8")
) as {
  devDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, unknown>;
};

const fixtures: string[] = [];

function fixture(pkg: string, version: string): string {
  const root = mkdtempSync(join(tmpdir(), "sbox-sdk-versions-"));
  fixtures.push(root);
  const dir = join(root, "node_modules", ...pkg.split("/"));
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: pkg,
      version,
      main: "./dist/index.js",
      // Hide package.json so `readInstalledSdkVersion` exercises its walk-up.
      exports: { ".": "./dist/index.js" },
    })
  );
  writeFileSync(join(dir, "dist", "index.js"), "export {};\n");
  return pathToFileURL(join(root, "index.js")).href;
}

afterEach(() => {
  resetSdkVersionState();
  vi.restoreAllMocks();
  for (const root of fixtures.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("tested SDK ranges", () => {
  it("matches the devDependencies that CI installs", () => {
    const peers = Object.keys(pkgJson.peerDependenciesMeta ?? {}).toSorted();
    expect(Object.keys(TESTED_RANGES).toSorted()).toEqual(peers);
    for (const name of peers) {
      expect(TESTED_RANGES[name], name).toBe(pkgJson.devDependencies?.[name]);
    }
  });

  it("has an up-to-date generated file and docs table", () => {
    // Fails with the regenerate instruction when package.json moved on.
    expect(() =>
      execFileSync(
        process.execPath,
        [
          fileURLToPath(
            new URL("../../scripts/gen-sdk-versions.mjs", import.meta.url)
          ),
          "--check",
        ],
        { stdio: "pipe" }
      )
    ).not.toThrow();
  });

  it("maps every adapter to a package with a range", () => {
    expect(Object.keys(PROVIDER_SDKS)).not.toHaveLength(0);
    for (const [adapter, name] of Object.entries(PROVIDER_SDKS)) {
      expect(TESTED_RANGES[name], adapter).toBeDefined();
    }
  });

  it("renders the docs table from the same data", () => {
    const docs = readFileSync(
      new URL(
        "../../../../apps/web/content/docs/general/installation.mdx",
        import.meta.url
      ),
      "utf-8"
    );
    const expected = Object.entries(PROVIDER_SDKS)
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([adapter, name]) => [adapter, name, TESTED_RANGES[name]]);
    expected.push([
      "aws-lambda (S3 uploads)",
      "@aws-sdk/client-s3",
      TESTED_RANGES["@aws-sdk/client-s3"],
    ]);
    const block = docs.slice(
      docs.indexOf("{/* tested-sdk-versions:start */}"),
      docs.indexOf("{/* tested-sdk-versions:end */}")
    );
    // Cell text only: the repo formatter pads columns, which is not data.
    const actual = block
      .split("\n")
      .filter((line) => line.startsWith("| `"))
      .map((line) =>
        line
          .split("|")
          .slice(1, -1)
          .map((cell) => cell.trim().replaceAll("`", ""))
      );
    expect(actual).toEqual(expected);
  });
});

describe("satisfiesTestedRange", () => {
  it("handles caret, tilde, exact and comparator ranges", () => {
    expect(satisfiesTestedRange("2.9.1", "^2.9.1")).toBe(true);
    expect(satisfiesTestedRange("2.9.0", "^2.9.1")).toBe(false);
    expect(satisfiesTestedRange("2.99.0", "^2.9.1")).toBe(true);
    expect(satisfiesTestedRange("3.0.0", "^2.9.1")).toBe(false);
    expect(satisfiesTestedRange("0.12.14", "^0.12.14")).toBe(true);
    expect(satisfiesTestedRange("0.13.0", "^0.12.14")).toBe(false);
    expect(satisfiesTestedRange("0.5.0", "0.5.0")).toBe(true);
    expect(satisfiesTestedRange("0.5.1", "0.5.0")).toBe(false);
    expect(satisfiesTestedRange("1.9.0", "~1.9.0")).toBe(true);
    expect(satisfiesTestedRange("1.10.0", "~1.9.0")).toBe(false);
    expect(satisfiesTestedRange("2.0.0", ">=1.0.0 <2.0.0")).toBe(false);
    expect(satisfiesTestedRange("1.5.0", ">=1.0.0 <2.0.0")).toBe(true);
  });

  it("accepts either side of a union and rejects prereleases", () => {
    expect(satisfiesTestedRange("5.0.0", "^5.0.0 || ^6.0.0")).toBe(true);
    expect(satisfiesTestedRange("6.0.0", "^5.0.0 || ^6.0.0")).toBe(true);
    expect(satisfiesTestedRange("7.0.0", "^5.0.0 || ^6.0.0")).toBe(false);
    expect(satisfiesTestedRange("1.0.0-beta.1", "^1.0.0")).toBe(false);
  });
});

describe("version warnings", () => {
  it("warns once per package when the version is outside the range", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(warnUntestedSdk("@e2b/code-interpreter", "1.9.0")).toBe(true);
    expect(warnUntestedSdk("@e2b/code-interpreter", "1.9.0")).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("sbox-sdk is tested with ^2.9.1");
  });

  it("stays quiet for a tested version", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(warnUntestedSdk("@e2b/code-interpreter", "2.9.1")).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("readInstalledSdkVersion", () => {
  it("walks up from the entry when exports hide package.json", async () => {
    const from = fixture("@e2b/code-interpreter", "1.9.0");
    await expect(
      readInstalledSdkVersion("@e2b/code-interpreter", from)
    ).resolves.toBe("1.9.0");
  });

  it("returns undefined for a missing package", async () => {
    const from = fixture("@e2b/code-interpreter", "1.9.0");
    await expect(
      readInstalledSdkVersion("@not-installed/sdk", from)
    ).resolves.toBeUndefined();
  });
});

describe("incompatible SDK errors", () => {
  it("names the installed version and tested range", () => {
    const error = sdkMismatchError(
      "@e2b/code-interpreter",
      "1.9.0",
      new TypeError("mod.E2B is not a constructor")
    );
    expect(error.name).toBe("SandboxError");
    expect(error.message).toContain(
      "installed @e2b/code-interpreter@1.9.0; sbox-sdk is tested with ^2.9.1"
    );
  });

  it("wraps a TypeError from an out-of-range load", async () => {
    const from = fixture("@e2b/code-interpreter", "1.9.0");
    await expect(
      loadSdk(
        "@e2b/code-interpreter",
        () => {
          throw new TypeError("mod.E2B is not a constructor");
        },
        from
      )
    ).rejects.toThrow(
      "installed @e2b/code-interpreter@1.9.0; sbox-sdk is tested with ^2.9.1"
    );
  });

  it("wraps a TypeError from constructing an out-of-range SDK", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const from = fixture("@e2b/code-interpreter", "1.9.0");
    await loadSdk("@e2b/code-interpreter", async () => ({}), from);
    const wrapped = providerSdkTypeError(
      "e2b",
      new TypeError("mod.E2B is not a constructor")
    );
    expect(wrapped?.message).toContain(
      "installed @e2b/code-interpreter@1.9.0; sbox-sdk is tested with ^2.9.1"
    );
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("leaves an unrelated TypeError alone", () => {
    expect(
      providerSdkTypeError("e2b", new TypeError("some adapter bug"))
    ).toBeUndefined();
  });
});
