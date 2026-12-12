# sbox SDK docs (`apps/web`)

## Architecture

- **`app/(home)`** — the marketing landing page (hero, capabilities, get-started).
- **`app/(docs)/[...slug]`** — renders `content/docs/**/*.mdx` with the Fumadocs
  notebook layout.
- **`content/docs`** — the docs themselves. `meta.json` files drive the sidebar
  order; `general/`, `adapters/`, `plugins/`, `ai/`, and `api/` are root folders
  (their own nav tabs).
- **`source.config.ts` + `lib/source.ts`** — the Fumadocs MDX source. Codegen
  runs via the `prebuild` / `predev` `fumadocs-mdx` step into `.source/`.
- **`mdx-components.tsx`** — wires `<AutoTypeTable>`, which renders option tables
  straight from the SDK's TypeScript source (e.g.
  `packages/sbox-sdk/src/memory/index.ts` → `MemoryOptions`), so docs never drift
  from the types.
- **`app/llms.mdx/[[...slug]]`** — serves each page as raw markdown; the
  `/:path*.md` rewrite makes every page available at `<url>.md` for agents.
- **`app/search/route.ts`** — Fumadocs static search.

## Develop

```bash
pnpm --filter web dev      # http://localhost:3000
pnpm --filter web build    # production build (runs fumadocs-mdx codegen first)
pnpm --filter web start    # serve the build
pnpm --filter web types    # tsc --noEmit
```

## Add a page

Drop an `.mdx` file under `content/docs/` with `title` + `description`
frontmatter, then add its slug to the relevant `meta.json`. To document option
types, point `<AutoTypeTable>` at the interface in the SDK source.

## Ask AI limits and cost controls

`/api/chat` (the Ask AI panel) is public and unauthenticated, so it is limited
before it ever calls the model. All values are optional env vars.

| Env                                                | Default                              | Meaning                                                                                                                                                                       |
| -------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENROUTER_API_KEY`                               | none                                 | Required. Missing key returns a friendly "unavailable" response.                                                                                                              |
| `OPENROUTER_MODEL`                                 | `openrouter/free`                    | Only this model is ever called. No fallback model or key exists. A model counts as free only if it is `openrouter/free` or ends in `:free`; anything else is treated as paid. |
| `ASK_AI_DAILY_CAP`                                 | none for free models, `300` for paid | Hard cap on requests per 24h across all visitors. A paid model always has one; `0` or a non-number never means unlimited.                                                     |
| `ASK_AI_ALLOW_MEMORY_CAP`                          | unset                                | Set to `1` to let a paid model run its global cap in memory when Upstash is not configured. Without it, a paid model with no Redis denies every request.                      |
| `AI_RATELIMIT_MAX` / `AI_RATELIMIT_WINDOW_SECONDS` | `10` / `60`                          | Per-IP requests per window.                                                                                                                                                   |
| `AI_RATELIMIT_DAILY_MAX`                           | `50`                                 | Per-IP requests per 24h.                                                                                                                                                      |

Other caps are constants in `lib/ask-ai-config.ts`: 256 KB request body, 1,000
characters per question, the last 6 messages forwarded, and 1,024 output tokens
per model step.

Limits use Upstash Redis when `UPSTASH_REDIS_REST_URL` and
`UPSTASH_REDIS_REST_TOKEN` are set. Without it, or if Upstash errors (for
example its quota is spent), they fall back to an in-memory window that is best
effort: each serverless instance counts separately and resets on a cold start.
The one exception is the global cap for a paid model, which denies requests
rather than falling back when a configured Redis errors or does not answer
within 2 seconds (the library's own 5 s timeout fails open, so it is disabled
for this limiter). A paid model with no Redis configured also denies requests,
because a per-instance cap is not a real cap; it logs
`ask_ai.paid_model_without_redis` once. Set `ASK_AI_ALLOW_MEMORY_CAP=1` to accept
the per-instance cap instead.

When the model provider returns a rate-limit, quota or credit error (429, 402,
or matching text), the panel shows "Ask AI is busy right now. Search the docs or
try again later." with a button that opens docs search. Raw provider errors are
never sent to the browser. The shared contract is in `lib/ask-ai-errors.ts`.

Run the unit tests with `pnpm --filter web test`.
