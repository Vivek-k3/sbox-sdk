/**
 * Cost guard for `bench:live`. Kept apart from `live.ts` (which runs its
 * `main()` on import) so it can be unit tested without touching a provider.
 *
 * Every lifecycle creates real, billable sandboxes, so the guard works on the
 * TOTAL a run would create across all providers that will actually run, not on
 * any single flag. `--iterations 10 --warmup 500` and `--providers a,b,c,d`
 * are both caught by the same check.
 */

/** Modes timed per iteration: direct, routed, failover. */
export const MODE_COUNT = 3;

/** Above this many sandboxes in total, `--yes` is required. */
export const MAX_SANDBOXES_WITHOUT_YES = 40;

/** Hard cap on `--warmup` per provider. Not overridable by `--yes`. */
export const MAX_WARMUP = 5;

export interface PlanInput {
  iterations: number;
  warmup: number;
  sweepOnly: boolean;
  yes: boolean;
}

/** Sandboxes one provider will create: warmup + direct, routed, failover. */
export const sandboxesPerProvider = (
  o: Pick<PlanInput, "iterations" | "warmup">
): number => o.warmup + MODE_COUNT * o.iterations;

/** Sandboxes a whole run creates; `providerCount` is providers that will run. */
export const totalSandboxes = (o: PlanInput, providerCount: number): number =>
  o.sweepOnly ? 0 : providerCount * sandboxesPerProvider(o);

/** True when a real run must be refused because it needs `--yes`. */
export const overCostGuard = (o: PlanInput, providerCount: number): boolean =>
  !o.yes && totalSandboxes(o, providerCount) > MAX_SANDBOXES_WITHOUT_YES;

/** Throws if `--warmup` is above the hard cap (`--yes` does not lift it). */
export function assertWarmupWithinCap(warmup: number): void {
  if (warmup > MAX_WARMUP) {
    throw new Error(
      `--warmup ${warmup} is above the cap of ${MAX_WARMUP}. Warmup sandboxes are real and billable, and more than a few add nothing.`
    );
  }
}

/** The refusal message for a run over the ceiling. */
export const refusalMessage = (o: PlanInput, providerCount: number): string =>
  `refusing to run: ${providerCount} provider(s) x ${sandboxesPerProvider(o)} sandboxes each (warmup ${o.warmup} + ${MODE_COUNT} modes x ${o.iterations} iterations) = ${totalSandboxes(o, providerCount)} real, billable sandboxes, above the limit of ${MAX_SANDBOXES_WITHOUT_YES} without --yes. Re-run with --yes to confirm, lower --iterations or --providers, or use --dry-run to see the plan.`;
