import { describe, expect, it } from "vitest";
import { usKeysym } from "./us-keymap";

describe("usKeysym", () => {
  it("maps letters", () => {
    expect(usKeysym("KeyQ", false)).toBe(0x71);
    expect(usKeysym("KeyQ", true)).toBe(0x51);
    expect(usKeysym("KeyA", false)).toBe(0x61);
    expect(usKeysym("KeyZ", true)).toBe(0x5a);
  });

  it("maps digits and their shifted symbols", () => {
    expect(usKeysym("Digit2", false)).toBe(0x32);
    expect(usKeysym("Digit2", true)).toBe(0x40);
    expect(usKeysym("Digit0", true)).toBe(0x29);
    expect(usKeysym("Digit9", true)).toBe(0x28);
  });

  it("maps punctuation", () => {
    expect(usKeysym("Semicolon", false)).toBe(0x3b);
    expect(usKeysym("Semicolon", true)).toBe(0x3a);
    expect(usKeysym("Quote", true)).toBe(0x22);
    expect(usKeysym("Backslash", false)).toBe(0x5c);
    expect(usKeysym("Space", false)).toBe(0x20);
    expect(usKeysym("Backquote", true)).toBe(0x7e);
  });

  it("leaves other codes out", () => {
    expect(usKeysym("ArrowLeft", false)).toBeUndefined();
    expect(usKeysym("IntlBackslash", false)).toBeUndefined();
    expect(usKeysym("F1", false)).toBeUndefined();
    expect(usKeysym("ShiftLeft", false)).toBeUndefined();
  });
});
