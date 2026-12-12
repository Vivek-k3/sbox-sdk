# Data analyst

A Vercel AI SDK agent that uploads a small CSV, runs a script in a sandbox to summarize it, and reads the result file back, using the tools from `sbox-sdk/ai` + `sbox-sdk/ai-sdk`.

From a fresh clone, install and build the SDK once, then run the example:

```bash
pnpm install
pnpm --filter sbox-sdk build
cd examples/data-analyst
pnpm start
```

No LLM key and no Docker needed: offline, a scripted model plays the agent and
the sandbox is a local temp directory that runs real `node`.

## Output

```text
model: scripted (offline, no key)
sandbox: local (temp dir)
task: summarize sales.csv

  call      sbox_fs_write sales.csv
  result    Wrote 195 bytes to sales.csv
  call      sbox_fs_write summarize.mjs
  result    Wrote 1343 bytes to summarize.mjs
  call      sbox_exec node summarize.mjs sales.csv summary.json
  result    summarized 8 rows [exit 0]
  call      sbox_fs_read summary.json
  result    {   "rows": 8,   "totalRevenue": 1451,   "totalUnits": 101,   "revenueByRegion": {     "north": 234,     "south": 407,     "east": 402.5,     "west": 407.5   },   "topProduct": {     "name": "gadget",     "revenue": 528   } }

agent: Uploaded sales.csv, ran summarize.mjs and read summary.json back. The summary is above.
summary.json: {"rows":8,"totalRevenue":1451,"totalUnits":101,"revenueByRegion":{"north":234,"south":407,"east":402.5,"west":407.5},"topProduct":{"name":"gadget","revenue":528}}
```

## What it shows

- **Upload, run, read back.** The CSV ([`sales.csv`](./sales.csv)) goes in with
  `sbox_fs_write`, the script runs with `sbox_exec`, and the result comes back
  with `sbox_fs_read`. The example then reads `summary.json` straight from the
  sandbox with `sandbox.files.read`, so what it prints is what is on disk.
- **The loop is real.** The scripted model in
  [`scripted-model.ts`](./scripted-model.ts) implements the AI SDK's
  `LanguageModelV2` interface and returns fixed tool calls. The AI SDK still
  validates each call against the tool schema, runs it in the sandbox, and
  feeds the result back. The test checks the numbers against totals worked out
  by hand from the CSV.
- **A provider in about 100 lines.** [`local-provider.ts`](./local-provider.ts)
  implements only the required driver methods from `sbox-sdk/adapter`. It runs
  commands on your machine in a temp directory. It is not a sandbox: commands
  run as you. Use it with the scripted model only, never with a real model.

## Use a real model or a real sandbox

```bash
OPENAI_API_KEY=... pnpm start                         # gpt-5-mini
ANTHROPIC_API_KEY=... pnpm start                      # claude-sonnet-5-5
OPENAI_API_KEY=... SBOX_PROVIDER=e2b pnpm start       # a real sandbox
```

A real model picks its own script, Python or Node, so use a sandbox image that
has one. The example reads `summary.json` back after the run, so tell the model
to write it (the task does).

## Files

| File                | Role                                                 |
| ------------------- | ---------------------------------------------------- |
| `agent.ts`          | Model choice, tools, the agent loop. `pnpm start`    |
| `sales.csv`         | The data the agent uploads                           |
| `scripted-model.ts` | Offline `LanguageModelV2` that replays tool calls    |
| `local-provider.ts` | Offline provider that runs commands in a temp dir    |
| `load-provider.ts`  | Loads `sbox-sdk/<id>` for `SBOX_PROVIDER`            |
| `analyst.test.ts`   | Vitest e2e: runs `pnpm start` and checks the summary |
