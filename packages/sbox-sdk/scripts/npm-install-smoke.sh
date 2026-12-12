#!/usr/bin/env bash
# Install a packed sbox-sdk tarball into fresh npm projects, exactly as a user
# would, and import it. Guards against optional-peer conflicts that make a plain
# `npm install sbox-sdk` fail with ERESOLVE (0.1.0–0.2.5 did).
#
# usage: scripts/npm-install-smoke.sh path/to/sbox-sdk-x.y.z.tgz
set -euo pipefail

TARBALL="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
WORK="$(mktemp -d)"
export DO_NOT_TRACK=1
echo "npm $(npm --version), node $(node --version)"

# scenario <name> <node check script> [extra packages...]
scenario() {
  local name="$1" check="$2"
  shift 2
  local dir="$WORK/$name"
  mkdir -p "$dir"
  cd "$dir"
  npm init -y >/dev/null
  echo "::group::npm install sbox-sdk $*"
  npm install --no-audit --no-fund "$TARBALL" "$@"
  npm ls --depth=0
  node --input-type=module -e "$check"
  echo "::endgroup::"
  echo "ok: npm install sbox-sdk $*"
}

# Install weight: npm fetches one packument per declared peerDependency, even an
# optional one. With ~35 provider SDKs declared that was ~44 requests and 12-31 s
# for a cold `npm install sbox-sdk`. Only the few peers whose range steers a
# plain `npm install <sdk>` to a supported version stay declared (~8 requests);
# the rest are peerDependenciesMeta-only. Count requests instead of timing them.
MAX_REGISTRY_REQUESTS=12
guard_registry_requests() {
  local dir="$WORK/registry-requests"
  mkdir -p "$dir"
  cd "$dir"
  npm init -y >/dev/null
  local log="$dir/install.log"
  npm install --no-audit --no-fund --loglevel http --cache "$dir/cache" "$TARBALL" >"$log" 2>&1
  local requests
  requests="$(grep -c 'http fetch' "$log" || true)"
  echo "registry requests during install: $requests (max $MAX_REGISTRY_REQUESTS)"
  if [ "$requests" -gt "$MAX_REGISTRY_REQUESTS" ]; then
    grep 'http fetch' "$log" | head -20
    echo "error: npm made $requests registry requests installing sbox-sdk;" \
      "did a peerDependencies entry come back? Use peerDependenciesMeta only." >&2
    exit 1
  fi
}
guard_registry_requests

scenario plain '
  const { createSandboxClient } = await import("sbox-sdk");
  const { memory } = await import("sbox-sdk/memory");
  const sandbox = await createSandboxClient({ provider: memory() }).create();
  const res = await sandbox.commands.run("echo hi");
  if (typeof res.exitCode !== "number") throw new Error("exec failed");
'

# Exercise the published bin offline with import-only SDKs that hide package.json.
check_doctor() {
  local provider="$1" pkg="$2" version="$3" expected="$4" status=0 output
  local fixture="$WORK/plain/node_modules/$pkg"
  mkdir -p "$fixture/dist"
  printf '{"name":"%s","version":"%s","main":"./dist/index.js","exports":{".":"./dist/index.js"}}' "$pkg" "$version" > "$fixture/package.json"
  echo 'throw new Error("doctor must not load the SDK")' > "$fixture/dist/index.js"
  output=$("$WORK/plain/node_modules/.bin/sbox" doctor "$provider") || status=$?
  echo "$output"
  [[ "$status" == "$expected" && "$output" == *"$pkg' $version (tested:"* ]]
  if [[ "$expected" == 1 ]]; then
    [[ "$output" == *"⚠ provider SDK"* && "$output" == *"npm install "* ]]
  else
    [[ "$output" == *"✔ provider SDK"* ]]
  fi
}
check_doctor e2b @e2b/code-interpreter 1.9.0 1
check_doctor e2b @e2b/code-interpreter 2.9.1 0
check_doctor vercel @vercel/sandbox 3.9.0 1
check_doctor vercel @vercel/sandbox 4.1.0 0

scenario openai '
  const { createSandboxClient } = await import("sbox-sdk");
  const { memory } = await import("sbox-sdk/memory");
  const { toOpenAITools } = await import("sbox-sdk/openai");
  const sandbox = await createSandboxClient({ provider: memory() }).create();
  const tools = toOpenAITools(sandbox);
  if (tools.length === 0) throw new Error("no tools");
' @openai/agents

scenario cloudflare '
  await import("sbox-sdk/cloudflare");
  const { readFileSync } = await import("node:fs");
  const pkg = "node_modules/@cloudflare/sandbox/package.json";
  const { version } = JSON.parse(readFileSync(pkg, "utf8"));
  if (!version.startsWith("0.12.")) throw new Error(`expected @cloudflare/sandbox 0.12.x, got ${version}`);
' @cloudflare/sandbox

rm -rf "$WORK"
echo "all npm install scenarios passed"
