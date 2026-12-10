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

> Merging to `main` publishes a patch release to npm. Add `#minor` or `#major` to the PR title to bump those instead.
