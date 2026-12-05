import type { LiveConfig } from "../live/types.js";
import { agentos } from "./index.js";

/**
 * Node >= 22 on a platform Rivet ships a native sidecar for (macOS, or Linux
 * with glibc; x64 or arm64). agentOS needs no credentials.
 */
export function agentosSupported(): boolean {
  if (Number(process.versions.node.split(".")[0]) < 22) {
    return false;
  }
  if (process.arch !== "x64" && process.arch !== "arm64") {
    return false;
  }
  if (process.platform === "darwin") {
    return true;
  }
  if (process.platform !== "linux") {
    return false;
  }
  const report = process.report?.getReport() as
    | { header?: { glibcVersionRuntime?: string } }
    | undefined;
  return Boolean(report?.header?.glibcVersionRuntime);
}

export const live: LiveConfig = {
  available: async () => agentosSupported(),
  conformance: {
    // The VM user (agentos) can write /tmp; the default cwd is /workspace.
    workdir: "/tmp",
  },
  env: [],
  make: () => agentos(),
  name: "agentos",
};
