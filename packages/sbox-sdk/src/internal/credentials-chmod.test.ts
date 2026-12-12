import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

// chmod is replaced so tightening a loose directory fails, like it does on
// filesystems that ignore mode bits.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    chmod: vi.fn(async () => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    }),
  };
});

const { credentialsDir, writeStoredApiKey } = await import("./credentials.js");

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

describe.skipIf(process.platform === "win32")(
  "credentials: directory that cannot be tightened",
  () => {
    it("fails instead of writing the key", async () => {
      const root = await mkdtemp(join(tmpdir(), "sbox-chmod-"));
      dirs.push(root);
      const opts = {
        env: { XDG_CONFIG_HOME: root },
        platform: "linux" as const,
      };
      const dir = credentialsDir(opts);
      await mkdir(dir, { recursive: true, mode: 0o775 });
      // mkdir is subject to the umask; make the bits loose for certain.
      const real =
        await vi.importActual<typeof import("node:fs/promises")>(
          "node:fs/promises"
        );
      await real.chmod(dir, 0o775);

      await expect(writeStoredApiKey("sbox_live_abc", opts)).rejects.toThrow(
        "could not be tightened"
      );
      expect(vi.mocked(chmod)).toHaveBeenCalledWith(dir, 0o700);
      expect(await readdir(dir)).toEqual([]);
    });
  }
);
