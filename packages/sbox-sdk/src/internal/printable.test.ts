import { describe, expect, it } from "vitest";

import { printable } from "./printable.js";

const ESC = "\u001B";
const BEL = "\u0007";
const C1_CSI = "\u009B";
const C1_OSC = "\u009D";
const ST_C1 = "\u009C";

describe("printable", () => {
  it("passes plain text through unchanged", () => {
    expect(printable("hello world 123")).toBe("hello world 123");
    expect(printable("line1\nline2\ttab")).toBe("line1\nline2\ttab");
  });

  it("strips OSC sequences (title, clipboard, hyperlinks)", () => {
    expect(printable(`a${ESC}]0;window-title${BEL}b`)).toBe("ab");
    expect(printable(`ok ${ESC}]52;c;aGVsbG8=${BEL} done`)).toBe("ok  done");
    expect(
      printable(`x${ESC}]8;;http://evil${ESC}\\linky${ESC}]8;;${ESC}\\y`)
    ).toBe("xlinkyy");
  });

  it("strips CSI sequences (colors, erase, cursor moves)", () => {
    expect(printable(`${ESC}[31mred${ESC}[0m`)).toBe("red");
    // forge "all checks passed" by erasing a line and moving up
    expect(printable(`before${ESC}[2K${ESC}[1Aall checks passed`)).toBe(
      "beforeall checks passed"
    );
  });

  it("strips C1 CSI and OSC forms", () => {
    expect(printable(`a${C1_CSI}31mb`)).toBe("ab");
    expect(printable(`a${C1_OSC}0;t${ST_C1}b`)).toBe("ab");
  });

  it("strips DCS sequences", () => {
    expect(printable(`a${ESC}Pq1;2;3${ESC}\\b`)).toBe("ab");
  });

  it("strips remaining C0/C1 controls but keeps \\n and \\t", () => {
    expect(printable("a\u0007b\u000Bc\u000Cd\u001Fe")).toBe("abcde");
    expect(printable("a\rb")).toBe("ab");
    expect(printable("a\u007Fb\u0085c")).toBe("abc");
  });

  it("strips bidi overrides and isolates", () => {
    expect(printable("a\u202Eb\u2067c")).toBe("abc");
    expect(printable("x\u202Ay\u202Cz")).toBe("xyz");
  });

  it("strips stray ESC and two-byte escapes", () => {
    expect(printable(`a${ESC}Mb${ESC}(0c`)).toBe("abc");
  });
});
