/**
 * Runtime guards for optional provider SDKs.
 *
 * The package keeps `npm install` fast by declaring provider SDKs in
 * `peerDependenciesMeta` only, so npm no longer rejects an incompatible
 * version at install time. These helpers put the guard back where it belongs:
 * `sbox doctor` compares the installed version offline, each lazy loader warns
 * once, and a `TypeError` from an incompatible SDK becomes a `SandboxError`
 * that names the installed version and the tested range.
 *
 * `PROVIDER_SDKS` and `TESTED_RANGES` are generated from the devDependencies in
 * `packages/sbox-sdk/package.json` by `scripts/gen-sdk-versions.mjs`.
 */
import { SandboxError } from "./errors.js";
import { PROVIDER_SDKS, TESTED_RANGES } from "./sdk-versions.generated.js";

export { PROVIDER_SDKS, TESTED_RANGES };

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
}

const VERSION_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseVersion(version: string): ParsedVersion | undefined {
  const match = VERSION_RE.exec(version.trim());
  if (!match) {
    return undefined;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4]
      ? match[4]
          .split(".")
          .map((part) => (/^\d+$/.test(part) ? Number(part) : part))
      : [],
  };
}

function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) {
      return a[key] < b[key] ? -1 : 1;
    }
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

function comparePrerelease(
  a: (string | number)[],
  b: (string | number)[]
): number {
  if (a.length === 0 || b.length === 0) {
    // A release is newer than any prerelease with the same x.y.z.
    return a.length === b.length ? 0 : a.length === 0 ? 1 : -1;
  }
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const left = a[i];
    const right = b[i];
    if (left === undefined) {
      return -1;
    }
    if (right === undefined) {
      return 1;
    }
    if (left === right) {
      continue;
    }
    if (typeof left === "number" && typeof right === "number") {
      return left < right ? -1 : 1;
    }
    if (typeof left === "number") {
      return -1;
    }
    if (typeof right === "number") {
      return 1;
    }
    return left < right ? -1 : 1;
  }
  return 0;
}

/** One comparator (`>=1.2.3`, `^1.2.3`, `1.2.3`, `*`). */
function satisfiesComparator(
  version: ParsedVersion,
  comparator: string
): boolean {
  if (comparator === "*" || comparator === "x" || comparator === "X") {
    return true;
  }
  const match = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/.exec(comparator);
  if (!match) {
    return false;
  }
  const operator = match[1] ?? "";
  const target = parseVersion(match[2] ?? "");
  if (!target) {
    return false;
  }
  const order = compareVersions(version, target);
  switch (operator) {
    case "^": {
      if (order < 0) {
        return false;
      }
      const ceiling: ParsedVersion = {
        major: target.major > 0 ? target.major + 1 : target.minor > 0 ? 0 : 0,
        minor:
          target.major > 0
            ? 0
            : target.minor > 0
              ? target.minor + 1
              : target.patch + 1,
        patch: 0,
        prerelease: [],
      };
      return compareVersions(version, ceiling) < 0;
    }
    case "~": {
      if (order < 0) {
        return false;
      }
      const ceiling: ParsedVersion = {
        major: target.major,
        minor: target.minor + 1,
        patch: 0,
        prerelease: [],
      };
      return compareVersions(version, ceiling) < 0;
    }
    case ">=":
      return order >= 0;
    case "<=":
      return order <= 0;
    case ">":
      return order > 0;
    case "<":
      return order < 0;
    default:
      return order === 0;
  }
}

/**
 * Minimal semver range check for the ranges that appear in devDependencies:
 * `^`, `~`, comparators, exact versions, `*`, and `||` unions.
 */
export function satisfiesTestedRange(version: string, range: string): boolean {
  const parsed = parseVersion(version);
  if (!parsed) {
    return false;
  }
  return range.split("||").some((clause) => {
    const comparators = clause.trim().split(/\s+/).filter(Boolean);
    return (
      comparators.length > 0 &&
      comparators.every((comparator) => satisfiesComparator(parsed, comparator))
    );
  });
}

const loadedVersions = new Map<string, string>();
const warned = new Set<string>();

/** Version recorded by a successful lazy load; used to describe a TypeError. */
export function loadedSdkVersion(pkg: string): string | undefined {
  return loadedVersions.get(pkg);
}

/** Reset memoized state between tests. */
export function resetSdkVersionState(): void {
  loadedVersions.clear();
  warned.clear();
}

/**
 * Warn once per package when the loaded SDK is outside its tested range.
 * Returns true when a warning was emitted.
 */
export function warnUntestedSdk(pkg: string, version: string): boolean {
  const range = TESTED_RANGES[pkg];
  if (!range || satisfiesTestedRange(version, range) || warned.has(pkg)) {
    return false;
  }
  warned.add(pkg);
  console.warn(
    `[sbox] ${pkg}@${version} is outside the tested range; sbox-sdk is tested with ${range}. Run \`npx sbox doctor <provider>\` for details.`
  );
  return true;
}

/** The error raised for a version that cannot work with this SDK. */
export function sdkMismatchError(
  pkg: string,
  version: string | undefined,
  cause: unknown,
  provider?: string
): SandboxError {
  const range = TESTED_RANGES[pkg];
  return new SandboxError(
    "Provider",
    `installed ${pkg}@${version ?? "unknown"}; sbox-sdk is tested with ${range ?? "a different version"}`,
    { cause, provider }
  );
}

function isMismatch(pkg: string, version: string | undefined): boolean {
  const range = TESTED_RANGES[pkg];
  return !!range && !!version && !satisfiesTestedRange(version, range);
}

/**
 * Wrap a `TypeError` from a provider SDK that is outside its tested range.
 * Returns undefined for errors unrelated to a version mismatch, so a genuine
 * adapter bug is not mislabelled.
 */
export function providerSdkTypeError(
  provider: string,
  error: unknown
): SandboxError | undefined {
  if (!(error instanceof TypeError)) {
    return undefined;
  }
  const pkg = PROVIDER_SDKS[provider];
  if (!pkg) {
    return undefined;
  }
  const version = loadedSdkVersion(pkg);
  return isMismatch(pkg, version)
    ? sdkMismatchError(pkg, version, error, provider)
    : undefined;
}

/**
 * Load a provider SDK lazily, then warn once if the installed version is
 * outside the tested range. A `TypeError` from an incompatible SDK is wrapped
 * so the first call explains the version problem instead of `is not a
 * constructor`.
 */
export async function loadSdk<M>(
  pkg: string,
  importer: () => Promise<M>,
  from: string | URL = import.meta.url
): Promise<M> {
  let mod: M;
  try {
    mod = await importer();
  } catch (error) {
    if (error instanceof TypeError) {
      const version = await readInstalledSdkVersion(pkg, from);
      if (isMismatch(pkg, version)) {
        throw sdkMismatchError(pkg, version, error);
      }
    }
    throw error;
  }
  const version = await readInstalledSdkVersion(pkg, from);
  if (version) {
    loadedVersions.set(pkg, version);
    warnUntestedSdk(pkg, version);
  }
  return mod;
}

interface NodeProcess {
  versions?: { node?: string };
}

/**
 * Read an installed package's version without loading the package.
 *
 * Prefers `<pkg>/package.json` (many SDKs export it) and falls back to
 * resolving the entry point and walking up to the manifest, because some SDKs
 * hide `package.json` behind `exports`. Returns undefined outside Node or when
 * the package is not installed.
 */
export async function readInstalledSdkVersion(
  pkg: string,
  from: string | URL = import.meta.url
): Promise<string | undefined> {
  const proc = (globalThis as { process?: NodeProcess }).process;
  if (!proc?.versions?.node) {
    return undefined;
  }
  try {
    // Computed so browser/edge bundlers do not pull `node:module` into a build.
    const { createRequire } = (await import(
      `node:${"module"}`
    )) as typeof import("node:module");
    const req = createRequire(from);
    try {
      const manifest = req(`${pkg}/package.json`) as { version?: unknown };
      if (typeof manifest.version === "string") {
        return manifest.version;
      }
    } catch {
      // `exports` blocks package.json; resolve the entry and walk up instead.
    }
    const fs = req("node:fs") as typeof import("node:fs");
    const path = req("node:path") as typeof import("node:path");
    let dir = path.dirname(req.resolve(pkg));
    for (;;) {
      const manifestPath = path.join(dir, "package.json");
      if (fs.existsSync(manifestPath)) {
        try {
          const manifest = JSON.parse(
            fs.readFileSync(manifestPath, "utf-8")
          ) as { name?: unknown; version?: unknown };
          if (manifest.name === pkg && typeof manifest.version === "string") {
            return manifest.version;
          }
        } catch {
          // Keep walking: a malformed nested manifest is not the package root.
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  } catch {
    // Not Node, or the package is not installed.
  }
  return undefined;
}
