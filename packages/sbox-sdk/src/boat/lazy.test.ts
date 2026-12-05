import { expect, it, vi } from "vitest";

import { boat, BOAT_CAPS } from "./index.js";

vi.mock("@boatdev/sdk", () => {
  throw new Error("optional Boat SDK is not installed");
});

it("imports and declares capabilities without loading the optional SDK", async () => {
  const provider = boat({ apiKey: "fake" });
  expect(provider.capabilities).toBe(BOAT_CAPS);
  await expect(
    provider.verify!({ attempt: 1, fetch: globalThis.fetch })
  ).rejects.toThrow();
});
