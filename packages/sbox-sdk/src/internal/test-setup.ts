import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.SBOX_TELEMETRY ??= "0";
process.env.SBOX_TELEMETRY_QUIET ??= "1";
// Never launch a real browser from tests (`sbox login` opens the device page).
process.env.SBOX_NO_BROWSER = "1";

// Keep the suite independent of a developer's real `sbox login` file (and of
// SBOX_API_KEY in their shell). Individual tests still pass their own env.
const configHome = mkdtempSync(join(tmpdir(), "sbox-test-config-"));
process.env.XDG_CONFIG_HOME = configHome;
process.env.APPDATA = configHome;
delete process.env.SBOX_API_KEY;
