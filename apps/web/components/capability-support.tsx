import { LEVEL_LABEL, PROVIDERS } from "@/lib/capabilities";
import type { CapabilityKey, Level } from "@/lib/capabilities";

const LEVELS: Level[] = ["native", "emulated", "unsupported"];

const DISPLAY_NAMES: Record<string, string> = {
  memory: "the in-memory provider",
};

const joinNames = (names: string[]) =>
  new Intl.ListFormat("en", { style: "long", type: "conjunction" }).format(
    names
  );

interface CapabilitySupportProps {
  capability: CapabilityKey;
  providers: string[];
}

export const CapabilitySupport = ({
  capability,
  providers,
}: CapabilitySupportProps) => {
  const entries = providers.map((id) => {
    const provider = PROVIDERS.find((p) => p.id === id);
    if (!provider) {
      throw new Error(`Unknown provider in CapabilitySupport: ${id}`);
    }
    return {
      level: provider.caps[capability],
      name: DISPLAY_NAMES[id] ?? provider.name,
    };
  });
  const parts = LEVELS.flatMap((level) => {
    const names = entries
      .filter((entry) => entry.level === level)
      .map((entry) => entry.name);
    return names.length ? [`${LEVEL_LABEL[level]} on ${joinNames(names)}`] : [];
  });

  return <>{parts.join("; ")}</>;
};
