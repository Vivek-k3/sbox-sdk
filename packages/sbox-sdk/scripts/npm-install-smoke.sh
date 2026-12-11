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

scenario plain '
  const { createSandboxClient } = await import("sbox-sdk");
  const { memory } = await import("sbox-sdk/memory");
  const sandbox = await createSandboxClient({ provider: memory() }).create();
  const res = await sandbox.commands.run("echo hi");
  if (typeof res.exitCode !== "number") throw new Error("exec failed");
'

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
