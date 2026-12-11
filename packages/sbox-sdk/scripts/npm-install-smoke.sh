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

ai_sdk_scenario() {
  local major="$1"
  scenario "ai-v${major}" "
    const { readFileSync } = await import('node:fs');
    const ai = await import('ai');
    const { createSandboxClient } = await import('sbox-sdk');
    const { memory } = await import('sbox-sdk/memory');
    const { ai: aiPlugin } = await import('sbox-sdk/ai');
    const { aiSdk, toolApproval } = await import('sbox-sdk/ai-sdk');

    const { version } = JSON.parse(readFileSync('node_modules/ai/package.json', 'utf8'));
    if (!version.startsWith('${major}.')) throw new Error('expected ai ${major}.x, got ' + version);

    const sandbox = await createSandboxClient({
      provider: memory(),
      plugins: [aiPlugin({ framework: aiSdk() })],
      telemetry: false,
    }).create();

    const specVersion = ${major} === 5 ? 'v2' : ${major} === 6 ? 'v3' : 'v4';
    const finish = (r) => (${major} === 5 ? r : { unified: r, raw: r });
    const usage = ${major} === 5
      ? { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
      : { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    let step = 0;
    const model = {
      specificationVersion: specVersion,
      provider: 'mock',
      modelId: 'mock',
      supportedUrls: {},
      async doGenerate() {
        step++;
        if (step === 1) {
          return {
            content: [{ type: 'tool-call', toolCallId: 'tc1', toolName: 'sbox_fs_write', input: JSON.stringify({ path: '/tmp/smoke.txt', content: 'ok' }) }],
            finishReason: finish('tool-calls'),
            usage,
            warnings: [],
          };
        }
        return {
          content: [{ type: 'text', text: 'done' }],
          finishReason: finish('stop'),
          usage,
          warnings: [],
        };
      },
      async doStream() { throw new Error('unused'); },
    };

    const stopFn = ai.isStepCount ?? ai.stepCountIs;
    const res = await ai.generateText({
      model,
      prompt: 'write',
      tools: sandbox.tools,
      ...( ${major} === 7 ? { toolApproval: toolApproval(sandbox) } : {} ),
      stopWhen: stopFn(3),
    });
    if (res.text !== 'done') throw new Error('unexpected text: ' + res.text);
    const written = await (await sandbox.files.read('/tmp/smoke.txt')).text();
    if (written !== 'ok') throw new Error('tool did not execute');
  " "ai@${major}"
}

ai_sdk_scenario 5
ai_sdk_scenario 6
ai_sdk_scenario 7

rm -rf "$WORK"
echo "all npm install scenarios passed"
