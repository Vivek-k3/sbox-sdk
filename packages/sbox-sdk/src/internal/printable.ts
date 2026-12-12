/**
 * Sanitize a string before it is printed to a terminal. Providers, gateways
 * and sandbox images can emit bytes that move the cursor, rewrite earlier
 * output, set the window title or write the clipboard (OSC 52). `printable`
 * strips ANSI escape sequences (CSI, OSC, DCS, charset/two-byte escapes), all
 * C0/C1 control characters except `\n` and `\t`, and Unicode bidi
 * override/isolate characters (a Trojan-Source vector).
 *
 * It is for *display* only: raw command output (`sbox exec` stdout/stderr)
 * stays untouched.
 */

/* eslint-disable no-control-regex */
// \x1B ] ... (\x07 | \x1B \\)    OSC - title, clipboard, hyperlinks, ...
// \x9D ... \x9C                  C1 OSC, same meaning in C1 form
// \x1B [ params intermediates final   CSI - cursor, erase, colors
// \x9B ...                         C1 CSI
// \x1B P ... \x1B \\             DCS
// \x1B ( ) # + one char          charset/designate/shift sequences
// \x1B <other>                   any remaining two-byte escape
const ESCAPE_SEQUENCES = new RegExp(
  [
    "\\u001B\\][^\\u0007\\u001B]*(?:\\u0007|\\u001B\\\\)",
    "\\u009D[^\\u009C\\u001B]*\\u009C?",
    "\\u001B\\[[0-?]*[ -/]*[@-~]",
    "\\u009B[0-?]*[ -/]*[@-~]",
    "\\u001BP[^\\u001B]*\\u001B\\\\",
    "\\u001B[()#][0-9A-B<=>]?",
    "\\u001B[@-_]",
  ].join("|"),
  "g"
);

// Remaining C0 except \n \t, DEL, C1, and bidi overrides/isolates.
const UNPRINTABLE =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;
/* eslint-enable no-control-regex */

/** Return `value` safe to print: escape sequences and controls removed. */
export function printable(value: string): string {
  return value.replace(ESCAPE_SEQUENCES, "").replace(UNPRINTABLE, "");
}
