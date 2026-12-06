/**
 * US keyboard layout by physical position (KeyboardEvent.code): the keysym a US keyboard produces for
 * that key, without and with Shift. Used to send the position of a key rather than the character the
 * local layout produced, so that the guest applies its own layout.
 */
const TABLE = new Map<string, readonly [number, number]>();

function add(code: string, plain: string, shifted: string): void {
  TABLE.set(code, [plain.charCodeAt(0), shifted.charCodeAt(0)]);
}

for (let i = 0; i < 26; i++) {
  const lower = String.fromCharCode(0x61 + i);
  add(`Key${lower.toUpperCase()}`, lower, lower.toUpperCase());
}

const DIGIT_SHIFTED = ")!@#$%^&*(";
for (let i = 0; i < 10; i++) {
  add(`Digit${i}`, String(i), DIGIT_SHIFTED[i]);
}

add("Backquote", "`", "~");
add("Minus", "-", "_");
add("Equal", "=", "+");
add("BracketLeft", "[", "{");
add("BracketRight", "]", "}");
add("Backslash", "\\", "|");
add("Semicolon", ";", ":");
add("Quote", "'", '"');
add("Comma", ",", "<");
add("Period", ".", ">");
add("Slash", "/", "?");
add("Space", " ", " ");

/** The US keysym of a physical key, or undefined when the code is not in the table. */
export function usKeysym(code: string, shift: boolean): number | undefined {
  const entry = TABLE.get(code);
  return entry ? entry[shift ? 1 : 0] : undefined;
}
