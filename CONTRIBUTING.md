# Contributing to sbox-sdk

Thanks for helping. This repo is a pnpm + Turborepo monorepo (Node >= 20):

- `packages/sbox-sdk`: the SDK (core, adapters, agent tools, AI layer, CLI)
- `packages/config`: shared tsconfig
- `apps/web`: the docs and marketing site (Next + Fumadocs, package name `web`)

## Setup

```bash
pnpm install
pnpm build          # turbo build
pnpm test           # unit + offline conformance, no network, no credentials
pnpm types          # typecheck including test files
pnpm check          # lint + format (ultracite = oxlint + oxfmt)
pnpm fix            # auto-fix lint + format
pnpm --filter web build   # docs site build
```

A husky pre-commit hook runs the same checks. CI (`validate.yaml`) runs build,
tests and types on Node 20, 22 and 24, so please check at least Node 20 and a
recent release if you touch runtime code.

Live tests hit real providers and need your own credentials. They only run the
providers whose env vars are set:

```bash
pnpm --filter sbox-sdk test:live
SBOX_LIVE=docker pnpm --filter sbox-sdk test:live
```

Set `DO_NOT_TRACK=1` when developing if you don't want the SDK's own telemetry
to fire from your machine (tests already disable it).

## Pull requests

- Keep PRs focused, and describe why as well as what.
- Add or update tests. Behavior changes need a test; docs-only changes don't.
- Run `pnpm types`, `pnpm test` and `pnpm check` before pushing.
- **A merge to `main` that changes anything in `packages/sbox-sdk/`,
  `packages/config/`, the root `package.json` or `pnpm-workspace.yaml` publishes
  a patch release to npm.** Docs-only and `apps/web` changes don't (maintainers can run the release
  workflow manually). Maintainers merge. To bump minor or major, put `#minor` or
  `#major` in the commit message that lands on `main`: the PR title for a squash
  merge, or the last commit message for a rebase merge. A `[skip ci]` marker
  skips the release.
- Update docs under `apps/web/content/docs` when you change public behavior.
  After changing a capability table, run
  `pnpm --filter sbox-sdk build && pnpm --filter sbox-sdk gen:capabilities`.

## Adding an adapter

An adapter maps one provider's SDK or REST API onto the shared driver contract.
Start from these two things, in this order:

1. [`packages/sbox-sdk/docs/adapter-guide.md`](./packages/sbox-sdk/docs/adapter-guide.md):
   the quality bar every adapter has to meet (spec mapping, truthful capability
   table, exec/files/previews/templates, error mapping, tests, docs).
2. `packages/sbox-sdk/src/memory/index.ts`: the reference adapter that implements
   every driver feature. Read the types in `src/internal/types.ts`
   (`DriverHandle`, `SandboxProvider`, `ResolvedSandboxSpec`) and
   `src/internal/capabilities.ts`.

The checklist:

1. Create `packages/sbox-sdk/src/<provider>/index.ts` (the factory and its caps
   table), `live.ts` (live-test config, see `src/memory/live.ts`) and
   `<provider>.test.ts`.
2. Type the provider SDK for real (`typeof import("<pkg>")`), import it lazily
   inside `create` / `connect`, and add it as an **optional** peer dependency
   in `peerDependenciesMeta` only (`{ "optional": true }`) plus a dev dependency.
   Do not add it to `peerDependencies`: npm fetches a packument for every
   declared peer, even optional ones, which made `npm install sbox-sdk` take
   12-31 s. pnpm still links a meta-only optional peer, so types and the lazy
   import resolve under strict pnpm. `src/internal/install-weight.test.ts`
   enforces this; it also keeps a short allowlist of peers whose range steers
   `npm install <sdk>` away from an unsupported latest major.
3. Add the subpath export to `packages/sbox-sdk/package.json` and register the
   provider in the CLI (`src/cli.ts`) if it takes credentials from env vars.
4. Declare only the capabilities you really implement. The conformance suite
   (`sbox-sdk/conformance`, `src/conformance/index.ts`) fails if a capability is
   declared without its method, or a method exists for an `unsupported` one.
5. In your test, build a fake of the provider SDK with `vi.mock` and run
   `runConformance(provider, { live: true })` offline against it. The fake
   should follow the real SDK's method names and argument shapes. Also test
   spec mapping, error mapping, status mapping and pagination.
6. Add the provider id to `ADAPTERS` in
   `packages/sbox-sdk/scripts/gen-capabilities.mjs` (and to `DEPRECATED` there
   if it is deprecated); a provider missing from that list is silently left out
   of the matrix. Add `apps/web/content/docs/adapters/<provider>.mdx` and an
   entry in `apps/web/content/docs/adapters/meta.json`, then regenerate the
   capability matrix (see above) and add the provider to the README table.
7. Run live conformance if you have an account, and say in the PR whether the
   adapter was verified live or only offline. We label adapters honestly.

Open an issue first using the "Adapter request" template if you'd like to
discuss scope before writing code.

## Reporting bugs and security issues

Use the issue templates for bugs. For vulnerabilities, follow
[SECURITY.md](./SECURITY.md) and do not open a public issue.

By contributing you agree your work is licensed under the [MIT license](./LICENSE).
