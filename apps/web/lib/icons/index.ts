/**
 * Adapter logos as SVG components, each from the company's official mark (see
 * the source comment in each file). Single-colour marks are recoloured to
 * `currentColor`; multi-colour marks and tiles are embedded from
 * `/public/providers`. Only the in-memory provider uses an authored glyph.
 *
 * `PROVIDER_ICONS` is keyed by the same provider ids as `@/lib/capabilities`.
 */
import type { ComponentType, SVGProps } from "react";

import { Agent37Icon } from "./agent37";
import { AgentOsIcon } from "./agentos";
import { ArchilIcon } from "./archil";
import { AwsLambdaIcon } from "./aws-lambda";
import { BasetenIcon } from "./baseten";
import { BeamIcon } from "./beam";
import { BlaxelIcon } from "./blaxel";
import { BoatIcon } from "./boat";
import { BoxdIcon } from "./boxd";
import { BuddyIcon } from "./buddy";
import { CloudflareIcon } from "./cloudflare";
import { CodesandboxIcon } from "./codesandbox";
import { DaytonaIcon } from "./daytona";
import { DockerIcon } from "./docker";
import { E2bIcon } from "./e2b";
import { FlyIcon } from "./fly";
import { FreestyleIcon } from "./freestyle";
import { InstaboxIcon } from "./instabox";
import { IsorunIcon } from "./isorun";
import { LuxorIcon } from "./luxor";
import { MaritimeIcon } from "./maritime";
import { MemoryIcon } from "./memory";
import { MicrosandboxIcon } from "./microsandbox";
import { ModalIcon } from "./modal";
import { MorphIcon } from "./morph";
import { NorthflankIcon } from "./northflank";
import { RailwayIcon } from "./railway";
import { RunloopIcon } from "./runloop";
import { SpritesIcon } from "./sprites";
import { StyneIcon } from "./styne";
import { SuperserveIcon } from "./superserve";
import { TensorlakeIcon } from "./tensorlake";
import { TogetherIcon } from "./together";
import { UpstashBoxIcon } from "./upstash-box";
import { VercelIcon } from "./vercel";

export {
  AgentOsIcon,
  Agent37Icon,
  ArchilIcon,
  BuddyIcon,
  BasetenIcon,
  AwsLambdaIcon,
  BoxdIcon,
  BeamIcon,
  BoatIcon,
  BlaxelIcon,
  CloudflareIcon,
  CodesandboxIcon,
  DaytonaIcon,
  E2bIcon,
  FlyIcon,
  MaritimeIcon,
  InstaboxIcon,
  IsorunIcon,
  MemoryIcon,
  LuxorIcon,
  ModalIcon,
  MicrosandboxIcon,
  MorphIcon,
  NorthflankIcon,
  RailwayIcon,
  RunloopIcon,
  VercelIcon,
  DockerIcon,
  SuperserveIcon,
  TensorlakeIcon,
  SpritesIcon,
  FreestyleIcon,
  TogetherIcon,
  UpstashBoxIcon,
  StyneIcon,
};

export type ProviderIcon = ComponentType<SVGProps<SVGSVGElement>>;

export const PROVIDER_ICONS: Record<string, ProviderIcon> = {
  agent37: Agent37Icon,
  agentos: AgentOsIcon,
  archil: ArchilIcon,
  "aws-lambda": AwsLambdaIcon,
  baseten: BasetenIcon,
  beam: BeamIcon,
  blaxel: BlaxelIcon,
  boat: BoatIcon,
  boxd: BoxdIcon,
  buddy: BuddyIcon,
  cloudflare: CloudflareIcon,
  codesandbox: CodesandboxIcon,
  daytona: DaytonaIcon,
  docker: DockerIcon,
  e2b: E2bIcon,
  fly: FlyIcon,
  freestyle: FreestyleIcon,
  instabox: InstaboxIcon,
  isorun: IsorunIcon,
  luxor: LuxorIcon,
  maritime: MaritimeIcon,
  memory: MemoryIcon,
  microsandbox: MicrosandboxIcon,
  "microsandbox-cloud": MicrosandboxIcon,
  modal: ModalIcon,
  morph: MorphIcon,
  northflank: NorthflankIcon,
  railway: RailwayIcon,
  runloop: RunloopIcon,
  sprites: SpritesIcon,
  styne: StyneIcon,
  superserve: SuperserveIcon,
  tensorlake: TensorlakeIcon,
  together: TogetherIcon,
  "upstash-box": UpstashBoxIcon,
  vercel: VercelIcon,
};
