# Adapter authoring guide

This is the quality bar every sbox-sdk adapter has to meet. Read it before you
write or change an adapter, and use it as a checklist in your PR.
[CONTRIBUTING.md](../../../CONTRIBUTING.md) has the step-by-step flow (files to
create, exports, docs, capability matrix).

## Start from the contract

- `src/internal/types.ts` defines the contract: `DriverHandle`, `DriverPty`,
  `DriverTemplates`, `DriverVolumes`, `SandboxProvider` and
  `ResolvedSandboxSpec`. `src/internal/capabilities.ts` defines the capability
  table.
- `src/memory/index.ts` is the reference adapter. It implements every driver
  feature, so copy its shape.
- Adapters import their authoring helpers from `sbox-sdk/adapter`
  (`defineProvider`, the contract types, the error taxonomy, `MiniShell`-style
  shell helpers and template helpers).
- The conformance suite (`sbox-sdk/conformance`, `src/conformance/index.ts`) is
  the final judge. Its first check, `contract: driver methods match declared
caps`, fails if a capability is declared but its method is missing, **or** if a
  method exists but its capability is `unsupported`.

## Quality bar

1. **Type the SDK for real.** Use `type Mod = typeof import("<pkg>")` and the
   SDK's own exported types. Don't hand-write SDK interfaces, and don't use
   `as unknown as` to hide mismatches. Keep the lazy `await import()` inside
   `create` / `connect` so importing the subpath stays cheap. Add the SDK as an
   optional peer dependency.
2. **Make the capability table truthful.** Declare every capability the provider
   supports as `native` and implement it. Anything you can't implement stays
   `unsupported`, and the corresponding driver method must be absent.
3. **Map the full `ResolvedSandboxSpec`:**
   - `template` / `templateRef` / `fromSnapshot`
   - `env`, and `metadata` as labels or tags
   - `resources` (including `shmMB` where possible) and `region`
   - `lifecycle` (`idleTimeoutMs`, `maxAgeMs`, `onIdle`, `autoResume`)
   - `network` (egress at create), `secrets`, `volumes`, `ports`
   - `idempotencyKey`: take it from `ctx.idempotencyKey`, natively if the API
     has one, otherwise derive a deterministic name from it

   Reject values you can't honor instead of silently ignoring them.

4. **`getInfo()` fetches live state.** Never hard-code `running`. Map every
   provider status to `SandboxState`.
5. **`list()` paginates fully** and honors `filter.metadata`, `filter.state`
   and `filter.limit`.
6. **`destroy()` deletes the sandbox.** Stop or shutdown alone leaks it.
7. **Exec:**
   - Stream when the SDK streams, and keep stdout and stderr separate.
   - Report the real exit code.
   - `kill()` must actually kill.
   - Pass `timeoutMs` through natively. The core also has a backstop.
   - Honor `cwd` and `env` natively, or set `perCommandEnvCwd: false`.
8. **Files:** use the SDK's native file API, not base64-over-exec, unless there
   is no other way. Large and binary files must round-trip.
9. **Previews:**
   - Return a `Preview` with `url`, and `wsUrl` if WebSockets use a different
     host or scheme.
   - Set `auth` precisely: `query` (param and token), `header` (headers),
     `signed-url`, or `public`.
   - Set `flags.previewBrowserAuth: true` only if a private preview works from a
     browser WebSocket.
10. **Templates** (if the provider can build): implement `provider.templates`
    (`DriverTemplates`):
    - `build(spec)` builds in the user's account and tags the result with
      `spec.cacheKey`, using an alias, label or name such as `spec.name`. Stream
      progress through `onEvent`.
    - `lookup(idOrKey)` finds it again by cache key, alias or id.
    - Set `flags.templateSources` to what you actually accept
      (`"dockerfile" | "image" | "snapshot"`).
    - `sbox-sdk/adapter` exports `loadTemplateContext`, `tarContext` and
      `parseDockerfile`.
    - Never push to a public registry.
11. **Optional driver features, where the provider supports them:**
    - `createPty`, `connectPty` (`DriverPty`)
    - `getMetrics`
    - `fork(count)`
    - `snapshot({ name, mode })`, where `SnapshotRef.includesMemory` records
      whether memory was captured
    - `setEgressPolicy` (including `deny` and `inject` where supported)
    - `createSsh`
    - `provider.volumes` (`DriverVolumes`)
    - `provider.getOrCreate` (named sandboxes)
12. **`provider.verify(ctx)`** is required. Use the cheapest authenticated call
    (for example, list with limit 1). Never create anything.
13. **`resumeChangesId: true`** if resume or restore returns a new id.
14. **Errors:** `mapError` maps 401/403 to `Unauthorized`, 404 to `NotFound`,
    429 and quota errors to `QuotaExceeded` (retryable), 409 to `Conflict`, and
    timeouts to `Timeout`.
15. **Tests** (`src/<provider>/<provider>.test.ts`):
    - Build a fake SDK with `vi.mock("<pkg>", …)`, typed against the real SDK
      types.
    - Back the fake's exec with `MiniShell` (`src/memory/shell.ts`) over an
      in-memory filesystem, so `echo`, `cat`, `sleep`, `exit 3`, `>&2`, pipes
      and `sh -c` behave for real.
    - Run `runConformance(provider, { live: true })` offline through your
      adapter with that fake, and make it pass. Model the fake on the SDK's real
      method names and argument shapes (from its `.d.ts` and docs), so a wrong
      call fails the test.
    - Also unit-test spec mapping (which arguments reach the SDK for a rich
      `create()` spec), `mapError`, status mapping and pagination.
16. **Live config:** write `src/<provider>/live.ts` exporting `live: LiveConfig`
    (see `src/memory/live.ts` and `src/live/types.ts`), using the env var names
    users would naturally set.
17. **Docs:** add `apps/web/content/docs/adapters/<provider>.mdx`. Copy the
    frontmatter and structure of an existing page. Cover install, auth and env
    vars, a quickstart, template build (if supported), previews and browser auth,
    capability notes and known limitations.
18. **Deprecation** (when an adapter is being retired): add `@deprecated` JSDoc
    on the factory, a one-time `console.warn` on the first factory call, a
    callout on the docs page, and add the provider to `DEPRECATED` in
    `packages/sbox-sdk/scripts/gen-capabilities.mjs`. Don't promise a removal
    version in the warning text.

## Checks before you open a PR

```bash
pnpm exec oxfmt src/<provider> && pnpm exec oxlint src/<provider>
pnpm types
pnpm exec vitest run src/<provider>
pnpm test
```

Say in the PR whether the adapter was verified against the live provider or only
offline. We label adapters honestly.
