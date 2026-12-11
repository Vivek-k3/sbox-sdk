# Same script, every provider

One script that only uses the `Sandbox` interface, run on every provider it can find, with the results printed side by side.
By default that is `memory()`, plus `docker()` when a Docker daemon answers.

From a fresh clone, install and build the SDK once, then run the example:

```bash
pnpm install
pnpm --filter sbox-sdk build
cd examples/provider-swap
pnpm start
```

## Output

On a machine with Docker running:

```text
providers: memory, docker

check            memory             docker
---------------  -----------------  -----------------
echo             hello              hello
exit code        3                  3
stderr           oops               oops
env + cwd        hi /tmp/sbox-swap  hi /tmp/sbox-swap
write, then cat  written by sbox    written by sbox
list dir         note.txt           note.txt

create time: memory 1 ms, docker 114 ms
results identical across 2 providers: yes
```

Without Docker it runs on `memory()` only and says so. The create times
differ; the results do not. The script exits non-zero if any result differs.

## What it shows

`script()` in [`swap.ts`](./swap.ts) writes a file, runs commands, checks an
exit code, stderr, per-command `env` and `cwd`, and lists a directory. It never
mentions a provider. The provider is chosen once, outside it:

```ts
const client = createSandboxClient({ provider });
const sandbox = await client.create();
const results = await script(sandbox);
```

## Swap in a real provider

```bash
pnpm add @e2b/code-interpreter            # the provider's own SDK
E2B_API_KEY=... SBOX_PROVIDER=e2b pnpm start
SBOX_PROVIDER=memory,docker,e2b pnpm start   # compare several
```

`SBOX_PROVIDER` takes a comma-separated list of adapter ids (`e2b`,
`daytona`, `vercel`, `modal`, ...); each reads its key from the environment.
In your own code the swap is one import:

```ts
import { e2b } from "sbox-sdk/e2b";
const client = createSandboxClient({ provider: e2b() });
```

## Files

| File               | Role                                                    |
| ------------------ | ------------------------------------------------------- |
| `swap.ts`          | The script and the runner. `pnpm start` runs this       |
| `load-provider.ts` | Loads `sbox-sdk/<id>` for `SBOX_PROVIDER`               |
| `swap.test.ts`     | Vitest e2e: runs `pnpm start` and asserts on the output |
