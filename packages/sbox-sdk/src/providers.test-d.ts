/**
 * Type-level proof that each adapter's capability table drives the public
 * types: gated sub-APIs are the real interface when supported and `undefined`
 * (a compile error to call) when not. Uses the exported `*_CAPS` consts, so it
 * needs no credentials and catches accidental capability regressions.
 */
import { expectTypeOf } from "vitest";

import type { AGENT37_CAPS } from "./agent37/index.js";
import type { AgentOsCaps } from "./agentos/index.js";
import type { ARCHIL_CAPS } from "./archil/index.js";
import type { AWS_LAMBDA_CAPS } from "./aws-lambda/index.js";
import type { BASETEN_CAPS } from "./baseten/index.js";
import type { BEAM_CAPS } from "./beam/index.js";
import type { BLAXEL_CAPS } from "./blaxel/index.js";
import type { BOAT_CAPS } from "./boat/index.js";
import type { BOXD_CAPS } from "./boxd/index.js";
import type { BUDDY_CAPS } from "./buddy/index.js";
import type { CLOUDFLARE_CAPS } from "./cloudflare/index.js";
import type { DAYTONA_CAPS } from "./daytona/index.js";
import type { DOCKER_CAPS } from "./docker/index.js";
import type { E2B_CAPS } from "./e2b/index.js";
import type { FREESTYLE_CAPS } from "./freestyle/index.js";
import type { INSTABOX_CAPS } from "./instabox/index.js";
import type {
  CodeAPI,
  NetworkAPI,
  PortsAPI,
  PtyAPI,
  Sandbox,
  SandboxClient,
  SnapshotsAPI,
  SshAPI,
  TemplatesAPI,
  VolumesAPI,
} from "./internal/types.js";
import type { ISORUN_CAPS } from "./isorun/index.js";
import type { LUXOR_CAPS } from "./luxor/index.js";
import type { MARITIME_CAPS } from "./maritime/index.js";
import type { MemoryCaps } from "./memory/index.js";
import type {
  MICROSANDBOX_CAPS,
  MICROSANDBOX_CLOUD_CAPS,
} from "./microsandbox/index.js";
import type { MODAL_CAPS } from "./modal/index.js";
import type { RAILWAY_CAPS } from "./railway/index.js";
import type { SPRITES_CAPS } from "./sprites/index.js";
import type { STYNE_CAPS } from "./styne/index.js";
import type { SUPERSERVE_CAPS } from "./superserve/index.js";
import type { TENSORLAKE_CAPS } from "./tensorlake/index.js";
import type { TOGETHER_CAPS } from "./together/index.js";
import type {
  UPSTASH_BOX_CAPS,
  UPSTASH_BOX_SSH_CAPS,
} from "./upstash-box/index.js";
import type { VERCEL_CAPS } from "./vercel/index.js";

type SB<C> = C extends import("./internal/capabilities.js").CapabilityMap
  ? Sandbox<C>
  : never;
type Client<C> = C extends import("./internal/capabilities.js").CapabilityMap
  ? SandboxClient<C>
  : never;

export function _providerTypeChecks(): void {
  expectTypeOf<SB<typeof BOXD_CAPS>["pty"]>().toEqualTypeOf<PtyAPI>();
  expectTypeOf<SB<typeof BOXD_CAPS>["ports"]>().toEqualTypeOf<PortsAPI>();
  expectTypeOf<
    SB<typeof BOXD_CAPS>["snapshots"]
  >().toEqualTypeOf<SnapshotsAPI>();
  expectTypeOf<SB<typeof BOXD_CAPS>["ssh"]>().toEqualTypeOf<undefined>();
  expectTypeOf<
    Client<typeof BOXD_CAPS>["templates"]
  >().toEqualTypeOf<TemplatesAPI>();
  expectTypeOf<
    Client<typeof BOXD_CAPS>["volumes"]
  >().toEqualTypeOf<VolumesAPI>();
  expectTypeOf<SB<typeof ARCHIL_CAPS>["pty"]>().toEqualTypeOf<PtyAPI>();
  expectTypeOf<SB<typeof ARCHIL_CAPS>["ports"]>().toEqualTypeOf<PortsAPI>();
  expectTypeOf<SB<typeof ARCHIL_CAPS>["ssh"]>().toEqualTypeOf<undefined>();
  expectTypeOf<
    SB<typeof ARCHIL_CAPS>["snapshots"]
  >().toEqualTypeOf<undefined>();
  expectTypeOf<
    Client<typeof ARCHIL_CAPS>["templates"]
  >().toEqualTypeOf<TemplatesAPI>();
  expectTypeOf<
    Client<typeof ARCHIL_CAPS>["volumes"]
  >().toEqualTypeOf<VolumesAPI>();

  expectTypeOf<
    Client<typeof LUXOR_CAPS>["templates"]
  >().toEqualTypeOf<TemplatesAPI>();
  expectTypeOf<
    Client<typeof LUXOR_CAPS>["volumes"]
  >().toEqualTypeOf<VolumesAPI>();
  expectTypeOf<SB<typeof LUXOR_CAPS>["ports"]>().toEqualTypeOf<PortsAPI>();
  expectTypeOf<
    SB<typeof LUXOR_CAPS>["snapshots"]
  >().toEqualTypeOf<SnapshotsAPI>();
  expectTypeOf<SB<typeof LUXOR_CAPS>["network"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof LUXOR_CAPS>["ssh"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof LUXOR_CAPS>["pty"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof BUDDY_CAPS>["pty"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof BUDDY_CAPS>["ssh"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof BUDDY_CAPS>["network"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof BUDDY_CAPS>["ports"]>().toEqualTypeOf<PortsAPI>();
  expectTypeOf<
    SB<typeof BUDDY_CAPS>["snapshots"]
  >().toEqualTypeOf<SnapshotsAPI>();
  expectTypeOf<SB<typeof BUDDY_CAPS>["code"]>().toEqualTypeOf<CodeAPI>();
  expectTypeOf<
    Client<typeof BUDDY_CAPS>["volumes"]
  >().toEqualTypeOf<undefined>();
  expectTypeOf<
    Client<typeof BUDDY_CAPS>["templates"]
  >().toEqualTypeOf<TemplatesAPI>();
  expectTypeOf<
    Client<typeof BASETEN_CAPS>["templates"]
  >().toEqualTypeOf<TemplatesAPI>();
  expectTypeOf<
    Client<typeof BASETEN_CAPS>["volumes"]
  >().toEqualTypeOf<VolumesAPI>();
  expectTypeOf<SB<typeof BASETEN_CAPS>["ports"]>().toEqualTypeOf<PortsAPI>();
  expectTypeOf<SB<typeof BASETEN_CAPS>["pty"]>().toEqualTypeOf<undefined>();
  expectTypeOf<
    SB<typeof BASETEN_CAPS>["snapshots"]
  >().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof BASETEN_CAPS>["network"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof BOAT_CAPS>["pty"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof BOAT_CAPS>["ssh"]>().toEqualTypeOf<SshAPI>();
  expectTypeOf<
    Client<typeof BOAT_CAPS>["templates"]
  >().toEqualTypeOf<TemplatesAPI>();
  // Borat's targets: templates + PTY + previews
  expectTypeOf<
    Client<typeof DOCKER_CAPS>["templates"]
  >().toEqualTypeOf<TemplatesAPI>();
  expectTypeOf<SB<typeof DOCKER_CAPS>["pty"]>().toEqualTypeOf<PtyAPI>();
  expectTypeOf<SB<typeof DOCKER_CAPS>["ssh"]>().toEqualTypeOf<undefined>();

  expectTypeOf<
    Client<typeof E2B_CAPS>["templates"]
  >().toEqualTypeOf<TemplatesAPI>();
  expectTypeOf<
    Client<typeof E2B_CAPS>["volumes"]
  >().toEqualTypeOf<VolumesAPI>();
  expectTypeOf<SB<typeof E2B_CAPS>["code"]>().toEqualTypeOf<CodeAPI>();

  expectTypeOf<
    Client<typeof DAYTONA_CAPS>["templates"]
  >().toEqualTypeOf<TemplatesAPI>();
  expectTypeOf<
    SB<typeof DAYTONA_CAPS>["snapshots"]
  >().toEqualTypeOf<SnapshotsAPI>();
  expectTypeOf<SB<typeof DAYTONA_CAPS>["ssh"]>().toEqualTypeOf<SshAPI>();

  expectTypeOf<SB<typeof MODAL_CAPS>["code"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof MODAL_CAPS>["network"]>().toEqualTypeOf<NetworkAPI>();

  expectTypeOf<
    Client<typeof TENSORLAKE_CAPS>["templates"]
  >().toEqualTypeOf<TemplatesAPI>();
  expectTypeOf<SB<typeof TENSORLAKE_CAPS>["ssh"]>().toEqualTypeOf<undefined>();

  // Cloud adapters
  expectTypeOf<SB<typeof VERCEL_CAPS>["code"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof VERCEL_CAPS>["pty"]>().toEqualTypeOf<PtyAPI>();
  expectTypeOf<
    Client<typeof VERCEL_CAPS>["templates"]
  >().toEqualTypeOf<undefined>();

  expectTypeOf<SB<typeof CLOUDFLARE_CAPS>["code"]>().toEqualTypeOf<CodeAPI>();
  expectTypeOf<
    SB<typeof CLOUDFLARE_CAPS>["network"]
  >().toEqualTypeOf<NetworkAPI>();

  expectTypeOf<
    SB<typeof BLAXEL_CAPS>["snapshots"]
  >().toEqualTypeOf<SnapshotsAPI>();
  expectTypeOf<SB<typeof BEAM_CAPS>["code"]>().toEqualTypeOf<CodeAPI>();
  expectTypeOf<SB<typeof RAILWAY_CAPS>["ports"]>().toEqualTypeOf<PortsAPI>();
  expectTypeOf<
    Client<typeof RAILWAY_CAPS>["templates"]
  >().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof AWS_LAMBDA_CAPS>["code"]>().toEqualTypeOf<undefined>();

  expectTypeOf<
    SB<typeof MICROSANDBOX_CAPS>["ports"]
  >().toEqualTypeOf<PortsAPI>();
  expectTypeOf<
    SB<typeof MICROSANDBOX_CLOUD_CAPS>["ports"]
  >().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof MICROSANDBOX_CAPS>["pty"]>().toEqualTypeOf<PtyAPI>();
  expectTypeOf<
    SB<typeof MICROSANDBOX_CAPS>["network"]
  >().toEqualTypeOf<undefined>();
  expectTypeOf<
    Client<typeof MICROSANDBOX_CAPS>["volumes"]
  >().toEqualTypeOf<VolumesAPI>();
  expectTypeOf<
    Client<typeof MICROSANDBOX_CAPS>["templates"]
  >().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof INSTABOX_CAPS>["ports"]>().toEqualTypeOf<PortsAPI>();
  expectTypeOf<
    SB<typeof INSTABOX_CAPS>["snapshots"]
  >().toEqualTypeOf<SnapshotsAPI>();
  expectTypeOf<SB<typeof INSTABOX_CAPS>["ssh"]>().toEqualTypeOf<SshAPI>();
  expectTypeOf<SB<typeof INSTABOX_CAPS>["pty"]>().toEqualTypeOf<undefined>();
  expectTypeOf<
    Client<typeof INSTABOX_CAPS>["templates"]
  >().toEqualTypeOf<undefined>();

  // New adapters
  expectTypeOf<SB<typeof FREESTYLE_CAPS>["ssh"]>().toEqualTypeOf<SshAPI>();
  expectTypeOf<SB<typeof SUPERSERVE_CAPS>["pty"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof SPRITES_CAPS>["pty"]>().toEqualTypeOf<PtyAPI>();
  expectTypeOf<SB<typeof TOGETHER_CAPS>["ports"]>().toEqualTypeOf<undefined>();
  // SSH is opt-in (`experimentalSsh: true`) because it hands out the API key.
  expectTypeOf<SB<typeof UPSTASH_BOX_CAPS>["ssh"]>().toEqualTypeOf<undefined>();
  expectTypeOf<
    SB<typeof UPSTASH_BOX_SSH_CAPS>["ssh"]
  >().toEqualTypeOf<SshAPI>();
  expectTypeOf<SB<typeof UPSTASH_BOX_CAPS>["pty"]>().toEqualTypeOf<PtyAPI>();
  expectTypeOf<
    Client<typeof UPSTASH_BOX_CAPS>["templates"]
  >().toEqualTypeOf<undefined>();

  // agentOS (embedded): in-process VM with PTY, code interpreter and
  // filesystem snapshots; no ports, egress control, SSH or templates.
  expectTypeOf<SB<AgentOsCaps>["pty"]>().toEqualTypeOf<PtyAPI>();
  expectTypeOf<SB<AgentOsCaps>["code"]>().toEqualTypeOf<CodeAPI>();
  expectTypeOf<SB<AgentOsCaps>["snapshots"]>().toEqualTypeOf<SnapshotsAPI>();
  expectTypeOf<SB<AgentOsCaps>["ports"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<AgentOsCaps>["network"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<AgentOsCaps>["ssh"]>().toEqualTypeOf<undefined>();
  expectTypeOf<Client<AgentOsCaps>["templates"]>().toEqualTypeOf<undefined>();
  expectTypeOf<Client<AgentOsCaps>["volumes"]>().toEqualTypeOf<undefined>();
  // REST-only: fork, snapshots, live egress, ports and volumes; no PTY or SSH.
  expectTypeOf<
    Client<typeof STYNE_CAPS>["templates"]
  >().toEqualTypeOf<TemplatesAPI>();
  expectTypeOf<
    Client<typeof STYNE_CAPS>["volumes"]
  >().toEqualTypeOf<VolumesAPI>();
  expectTypeOf<
    SB<typeof STYNE_CAPS>["snapshots"]
  >().toEqualTypeOf<SnapshotsAPI>();
  expectTypeOf<SB<typeof STYNE_CAPS>["network"]>().toEqualTypeOf<NetworkAPI>();
  expectTypeOf<SB<typeof STYNE_CAPS>["ports"]>().toEqualTypeOf<PortsAPI>();
  expectTypeOf<SB<typeof STYNE_CAPS>["pty"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof STYNE_CAPS>["ssh"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof STYNE_CAPS>["code"]>().toEqualTypeOf<undefined>();
  // REST-only: templates + snapshots + egress, but no PTY, SSH or volumes.
  expectTypeOf<
    Client<typeof AGENT37_CAPS>["templates"]
  >().toEqualTypeOf<TemplatesAPI>();
  expectTypeOf<
    SB<typeof AGENT37_CAPS>["snapshots"]
  >().toEqualTypeOf<SnapshotsAPI>();
  expectTypeOf<
    SB<typeof AGENT37_CAPS>["network"]
  >().toEqualTypeOf<NetworkAPI>();
  expectTypeOf<SB<typeof AGENT37_CAPS>["ports"]>().toEqualTypeOf<PortsAPI>();
  expectTypeOf<SB<typeof AGENT37_CAPS>["pty"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof AGENT37_CAPS>["ssh"]>().toEqualTypeOf<undefined>();
  expectTypeOf<
    Client<typeof AGENT37_CAPS>["volumes"]
  >().toEqualTypeOf<undefined>();
  // REST-only: snapshots, fork and header-auth ports; egress at create only.
  expectTypeOf<
    Client<typeof ISORUN_CAPS>["templates"]
  >().toEqualTypeOf<undefined>();
  expectTypeOf<
    Client<typeof ISORUN_CAPS>["volumes"]
  >().toEqualTypeOf<undefined>();
  expectTypeOf<
    SB<typeof ISORUN_CAPS>["snapshots"]
  >().toEqualTypeOf<SnapshotsAPI>();
  expectTypeOf<SB<typeof ISORUN_CAPS>["ports"]>().toEqualTypeOf<PortsAPI>();
  expectTypeOf<SB<typeof ISORUN_CAPS>["network"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof ISORUN_CAPS>["pty"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof ISORUN_CAPS>["ssh"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof ISORUN_CAPS>["code"]>().toEqualTypeOf<undefined>();

  expectTypeOf<SB<typeof MARITIME_CAPS>["pty"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof MARITIME_CAPS>["ssh"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<typeof MARITIME_CAPS>["code"]>().toEqualTypeOf<CodeAPI>();
  expectTypeOf<
    Client<typeof MARITIME_CAPS>["templates"]
  >().toEqualTypeOf<TemplatesAPI>();
  expectTypeOf<
    Client<typeof MARITIME_CAPS>["volumes"]
  >().toEqualTypeOf<undefined>();

  // The in-memory reference implements everything except the code interpreter.
  expectTypeOf<SB<MemoryCaps>["code"]>().toEqualTypeOf<undefined>();
  expectTypeOf<SB<MemoryCaps>["pty"]>().toEqualTypeOf<PtyAPI>();
  expectTypeOf<Client<MemoryCaps>["templates"]>().toEqualTypeOf<TemplatesAPI>();
}
