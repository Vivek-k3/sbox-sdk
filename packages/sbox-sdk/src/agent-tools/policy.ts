/**
 * The single, framework-agnostic approval model. One `SandboxPolicy` is
 * authored once; each adapter translates a `Decision` into that framework's
 * native human-in-the-loop mechanism (AI SDK `needsApproval`, OpenAI
 * interruptions) or enforces it itself through `enforcePolicy` (AI SDK
 * `execute`, Mastra, LangChain, Anthropic).
 *
 * The gate fails closed: an `"ask"` decision with no approver configured is a
 * denial, never a silent allow.
 */
import type { Risk, ToolName, ToolRunContext, ToolSpec } from "./types.js";

export type Decision = "allow" | "ask" | "deny";

export interface ApprovalRequest {
  readonly tool: ToolName;
  readonly title: string;
  readonly input: unknown;
  readonly risk: Risk;
  readonly sandboxId: string;
}

/** Why a decision was recorded. Present on every record `enforcePolicy` emits. */
export type AuditReason =
  /** The policy allowed it outright (no approval involved). */
  | "policy-allow"
  /** The policy denied it (`deny` decision or a `rules` function). */
  | "policy-deny"
  /** The decision was `ask` and `onApprovalRequest` approved. */
  | "approver-approved"
  /** The decision was `ask` and `onApprovalRequest` declined. */
  | "approver-denied"
  /** The decision was `ask` but no `onApprovalRequest` is configured. */
  | "no-approver"
  /** The decision was `ask` and `onApprovalRequest` threw or rejected. */
  | "approver-error"
  /** The decision was `ask` and `onApprovalRequest` did not settle within `approvalTimeoutMs`. */
  | "approver-timeout"
  /**
   * The decision was `ask` and the framework's own approval gate already
   * approved the call (AI SDK v7 `toolApproval` with `nativeApproval: true`).
   */
  | "native-approval";

export interface AuditRecord {
  readonly tool: ToolName;
  readonly input: unknown;
  /** The risk category the call was classified into (including `privileged`). */
  readonly risk: Risk;
  /** What happened: `allow` ran the call, `deny` blocked it. */
  readonly decision: Decision;
  /** Why. Optional so records built by hand (tests, custom sinks) stay valid. */
  readonly reason?: AuditReason;
  readonly sandboxId: string;
}

/** Limits that decide when an otherwise ordinary call becomes `privileged`. */
export interface PolicyLimits {
  /**
   * Largest TTL, in ms, that `sbox_lifecycle` `setTimeout` may request without
   * counting as `privileged`. Anything above it asks. Defaults to
   * {@link DEFAULT_MAX_TTL_MS} (one hour).
   *
   * This is a per-call cap, not a lifetime limit: repeated `setTimeout` calls,
   * each within the cap, can keep extending a sandbox. Use the provider's
   * maximum sandbox lifetime for a hard limit.
   */
  maxTtlMs?: number;
}

export interface SandboxPolicy {
  /** Per-risk default decision. Defaults to DEFAULT_DECISIONS below. */
  defaults?: Partial<Record<Risk, Decision>>;
  /** Per-tool override; may inspect the actual input. Wins over `defaults`. */
  rules?: Partial<
    Record<ToolName, (input: unknown, ctx: ToolRunContext) => Decision>
  >;
  /** Thresholds that classify a call as `privileged`. */
  limits?: PolicyLimits;
  /** Hard removal — tool never appears in the produced set. */
  forbid?: ToolName[];
  /**
   * Resolves `"ask"` decisions for adapters that enforce the policy themselves
   * (AI SDK, Mastra, LangChain, Anthropic). Without it, every `"ask"` is denied
   * and the call never runs. OpenAI Agents uses its native interruptions instead.
   */
  onApprovalRequest?: (req: ApprovalRequest) => boolean | Promise<boolean>;
  /**
   * Deny an `"ask"` when `onApprovalRequest` has not settled after this many ms
   * (audit reason `approver-timeout`). No default: without it the call waits as
   * long as your approver does. Set it when a human may never answer.
   */
  approvalTimeoutMs?: number;
  /** Observe every decision (logging, metrics, audit trails). */
  audit?: (rec: AuditRecord) => void;
}

/**
 * Default TTL ceiling for `sbox_lifecycle` `setTimeout`: one hour. A model can
 * still raise it to this much on its own; beyond it needs approval.
 */
export const DEFAULT_MAX_TTL_MS = 60 * 60 * 1000;

/**
 * Sensible default: anything irreversible or isolation-weakening pauses for
 * approval, and (because the gate fails closed) is denied when no approver is
 * configured.
 */
export const DEFAULT_DECISIONS: Readonly<Record<Risk, Decision>> = {
  destructive: "ask",
  mutating: "allow",
  privileged: "ask",
  safe: "allow",
};

/** Effective risk for a given input (refined for multi-verb tools). */
export function effectiveRisk(
  spec: ToolSpec,
  input: unknown,
  policy?: SandboxPolicy
): Risk {
  return spec.riskFor?.(input, policy) ?? spec.risk;
}

/** Resolve the approval decision for one tool call. */
export function decide(
  spec: ToolSpec,
  input: unknown,
  ctx: ToolRunContext,
  policy?: SandboxPolicy
): Decision {
  if (policy?.forbid?.includes(spec.name)) {
    return "deny";
  }
  const rule = policy?.rules?.[spec.name];
  if (rule) {
    return rule(input, ctx);
  }
  const risk = effectiveRisk(spec, input, policy);
  return policy?.defaults?.[risk] ?? DEFAULT_DECISIONS[risk];
}

/** What the model reads when an `"ask"` has no approver to resolve it. */
export const NO_APPROVER_MESSAGE =
  "This action needs approval, and no approver is configured.";

/** Options for {@link enforcePolicy}. */
export interface EnforceOptions {
  /**
   * The framework's own approval gate has already approved this call (e.g. AI
   * SDK v7 `toolApproval`), so an `"ask"` proceeds without `onApprovalRequest`.
   * A `"deny"` is still denied.
   */
  readonly hostApproved?: boolean;
}

type ApproverOutcome = "approved" | "denied" | "error" | "timeout";

async function runApprover(
  approver: NonNullable<SandboxPolicy["onApprovalRequest"]>,
  req: ApprovalRequest,
  timeoutMs: number | undefined
): Promise<ApproverOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const asked = (async (): Promise<ApproverOutcome> => {
    try {
      return (await approver(req)) === true ? "approved" : "denied";
    } catch {
      return "error";
    }
  })();
  if (timeoutMs === undefined) {
    return asked;
  }
  const timedOut = new Promise<ApproverOutcome>((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    return await Promise.race([asked, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Shared approval gate used by adapters without native HITL (and as the portable
 * default everywhere). Returns `null` when the call may proceed, or a denial
 * message the model can read. `"ask"` awaits `onApprovalRequest`; with none
 * configured it is **denied**, never run. An approver that throws, rejects, or
 * misses `approvalTimeoutMs` is a denial too. Emits `audit` records carrying
 * the risk category and the reason.
 */
export async function enforcePolicy(
  spec: ToolSpec,
  input: unknown,
  ctx: ToolRunContext,
  policy?: SandboxPolicy,
  options: EnforceOptions = {}
): Promise<string | null> {
  const risk = effectiveRisk(spec, input, policy);
  const sandboxId = ctx.sandbox?.id ?? "";
  const audit = (decision: Decision, reason: AuditReason): void =>
    policy?.audit?.({
      decision,
      input,
      reason,
      risk,
      sandboxId,
      tool: spec.name,
    });

  const decision = decide(spec, input, ctx, policy);
  if (decision === "deny") {
    audit("deny", "policy-deny");
    return `Denied by policy: ${spec.name} is not permitted.`;
  }
  if (decision === "ask") {
    if (options.hostApproved) {
      audit("allow", "native-approval");
      return null;
    }
    if (!policy?.onApprovalRequest) {
      audit("deny", "no-approver");
      return `${NO_APPROVER_MESSAGE} ${spec.name} was not run.`;
    }
    const outcome = await runApprover(
      policy.onApprovalRequest,
      { input, risk, sandboxId, title: spec.title, tool: spec.name },
      policy.approvalTimeoutMs
    );
    switch (outcome) {
      case "approved": {
        audit("allow", "approver-approved");
        return null;
      }
      case "denied": {
        audit("deny", "approver-denied");
        return `Approval denied for ${spec.name}.`;
      }
      case "error": {
        audit("deny", "approver-error");
        return `Approval failed for ${spec.name} (the approver raised an error), so it was not run.`;
      }
      case "timeout": {
        audit("deny", "approver-timeout");
        return `Approval timed out for ${spec.name}, so it was not run.`;
      }
    }
  }
  audit("allow", "policy-allow");
  return null;
}

let warnedNoApprover = false;

/**
 * Warn once per process when the policy can produce `"ask"` decisions but has no
 * `onApprovalRequest`, because those calls will be denied. Adapters that enforce
 * the policy through `enforcePolicy` call this when they build a tool set.
 * Adapters with native approval (OpenAI Agents) do not.
 */
export function warnIfAskWithoutApprover(policy?: SandboxPolicy): void {
  if (warnedNoApprover || policy?.onApprovalRequest) {
    return;
  }
  const asking = (Object.keys(DEFAULT_DECISIONS) as Risk[]).filter(
    (risk) => (policy?.defaults?.[risk] ?? DEFAULT_DECISIONS[risk]) === "ask"
  );
  if (asking.length === 0) {
    return;
  }
  warnedNoApprover = true;
  console.warn(
    `[sbox-sdk] The tool policy asks for approval on ${asking.join(", ")} actions, ` +
      "but no onApprovalRequest is configured. Those calls are denied and never run. " +
      'Add policy.onApprovalRequest, or set the category to "allow" in policy.defaults.'
  );
}

/** Test hook: re-arm the once-per-process warning. Not part of the public API. */
export function resetApproverWarning(): void {
  warnedNoApprover = false;
}
