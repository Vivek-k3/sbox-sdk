## Why

<!-- The problem or motivation. Link issues. -->

## What

<!-- What changed. Call out public API, capability-table or adapter behavior changes. -->

## Checks

- [ ] `pnpm types`
- [ ] `pnpm test`
- [ ] `pnpm check`
- [ ] Docs updated (`apps/web/content/docs`), and capability matrix regenerated if a caps table changed
- [ ] New adapter: ran offline conformance; say below whether it was verified live

> Merging a change under `packages/sbox-sdk/**`, `packages/config/**`, the root `package.json` or `pnpm-workspace.yaml` publishes a patch release to npm. Docs-only and `apps/web` changes don't. To bump minor or major, put `#minor` or `#major` in the commit message that lands on `main` (the PR title for a squash merge, the last commit for a rebase merge).
