# Repo scripts

## `check-doc-snippets.mjs` (`pnpm docs:check`)

Type-checks every TypeScript code block in the public docs against the SDK's
built types, so a renamed option, a wrong import path or a removed method fails
CI instead of reaching readers.

```bash
pnpm --filter sbox-sdk build   # the check reads packages/sbox-sdk/dist
pnpm docs:check
```

It reads `apps/web/content/docs/**/*.mdx`, `README.md` and
`packages/sbox-sdk/README.md`, takes every fenced block tagged `ts`,
`typescript` or `tsx`, writes each one to a temp directory as its own module and
runs the TypeScript compiler over them with `strict` on. `sbox-sdk` and its
subpaths resolve through the package `exports` map to `dist/*.d.ts`, the same
way they do for a consumer. Provider SDKs (`@e2b/code-interpreter`,
`@cloudflare/sandbox`, `ai`, ...) resolve from the SDK's dev dependencies.

Errors are reported as `file:line:col`, pointing at the line in the doc.

Options: `--filter <substring>` (only files whose path contains it), `--list`
(print the snippets that would be checked), `--keep` (keep the generated
project in `packages/sbox-sdk/node_modules/.cache/doc-snippets`).

### Intentionally partial snippets

Skip a block with either of these:

````mdx
```ts nocheck
// fence meta: any block that is a sketch or a continuation of the one above
```

{/* snippet: skip */}

```ts
// marker on the line before the fence (use <!-- snippet: skip --> in .md files)
```
````

Use it for blocks that are not meant to compile on their own: a `plugins: [...]`
property shown without its `createSandboxClient({ ... })`, a restated SDK
interface, pseudo-code with `...`, or a continuation that uses a value the
previous block created. Prefer making the block compile (add the import, name the
variable) when that costs nothing; the docs read better when they can be pasted.

### Placeholders you can use without declaring

Each block is its own module, so top-level `await` works and names can repeat
between blocks. These globals exist so fragments check without extra setup. A
block that imports or declares the same name uses its own.

| Name                                                                          | Type                                                                              |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `sandbox`, `client`                                                           | a `Sandbox` / `SandboxClient` with every capability                               |
| `createSandboxClient`, `isRetryableError`                                     | from `sbox-sdk`                                                                   |
| `e2b`, `vercel`, `docker`, `daytona`, `railway`, `buddy`, `upstashBox`        | provider factories                                                                |
| `router`, `ai`, `aiSdk`                                                       | from `sbox-sdk/router`, `/ai`, `/ai-sdk`                                          |
| `apiKey`, `token`, `teamId`, `projectId`, `dockerfile`, `apiToken`, `appName` | `string`                                                                          |
| `org`, `model`, `readFile`, `askUser`, `Env`                                  | an org with `id`, an LLM handle, `fs.readFile`, an approval hook, worker bindings |

The list lives in `DOC_PRELUDE` at the top of the script. Add a name there only
when several pages use it; a one-off belongs in the snippet or behind `nocheck`.
