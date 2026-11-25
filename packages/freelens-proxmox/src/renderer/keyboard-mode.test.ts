import { describe, expect, it } from "vitest";
import {
  applyKeyboardMode,
  DEFAULT_KEYBOARD_MODE,
  keyboardModeKey,
  loadKeyboardMode,
  saveKeyboardMode,
} from "./keyboard-mode";

const FIELD = "_qemuExtKeyEventSupported";

describe("keyboardModeKey", () => {
  it("builds the storage key", () => {
    expect(keyboardModeKey("h1", "pve", "qemu", 100)).toBe("freelens-proxmox:vnc-keyboard:h1/pve/qemu/100");
  });
});

describe("loadKeyboardMode", () => {
  it("returns the stored value when valid", () => {
    expect(loadKeyboardMode({ getItem: () => "keysym" }, "k")).toBe("keysym");
    expect(loadKeyboardMode({ getItem: () => "scancode" }, "k")).toBe("scancode");
  });

  it("returns the default on missing, invalid or undefined storage", () => {
    expect(DEFAULT_KEYBOARD_MODE).toBe("scancode");
    expect(loadKeyboardMode({ getItem: () => null }, "k")).toBe("scancode");
    expect(loadKeyboardMode({ getItem: () => "KEYSYM" }, "k")).toBe("scancode");
    expect(loadKeyboardMode(undefined, "k")).toBe("scancode");
  });

  it("returns the default when storage throws", () => {
    const storage = {
      getItem: () => {
        throw new Error("denied");
      },
    };
    expect(loadKeyboardMode(storage, "k")).toBe("scancode");
  });
});

describe("saveKeyboardMode", () => {
  it("stores the mode", () => {
    const calls: string[][] = [];
    saveKeyboardMode({ setItem: (k, v) => calls.push([k, v]) }, "k", "keysym");
    expect(calls).toEqual([["k", "keysym"]]);
  });

  it("swallows errors and undefined storage", () => {
    const storage = {
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(() => saveKeyboardMode(storage, "k", "keysym")).not.toThrow();
    expect(() => saveKeyboardMode(undefined, "k", "keysym")).not.toThrow();
  });
});

describe("applyKeyboardMode", () => {
  it("forces false in keysym mode and keeps the server value in scancode mode", () => {
    const rfb: Record<string, unknown> = { [FIELD]: true };
    applyKeyboardMode(rfb, "keysym");
    expect(rfb[FIELD]).toBe(false);
    applyKeyboardMode(rfb, "scancode");
    expect(rfb[FIELD]).toBe(true);
  });

  it("handles the server setting the field after apply", () => {
    const rfb: Record<string, unknown> = { [FIELD]: false };
    applyKeyboardMode(rfb, "keysym");
    rfb[FIELD] = true;
    expect(rfb[FIELD]).toBe(false);
    applyKeyboardMode(rfb, "scancode");
    expect(rfb[FIELD]).toBe(true);
  });

  it("handles the server setting the field before apply, and switching back and forth", () => {
    const rfb: Record<string, unknown> = {};
    rfb[FIELD] = true;
    applyKeyboardMode(rfb, "scancode");
    expect(rfb[FIELD]).toBe(true);
    for (const mode of ["keysym", "scancode", "keysym", "keysym", "scancode"] as const) {
      applyKeyboardMode(rfb, mode);
      expect(rfb[FIELD]).toBe(mode === "scancode");
    }
  });

  it("tracks later server updates in scancode mode", () => {
    const rfb: Record<string, unknown> = { [FIELD]: false };
    applyKeyboardMode(rfb, "scancode");
    expect(rfb[FIELD]).toBe(false);
    rfb[FIELD] = true;
    expect(rfb[FIELD]).toBe(true);
  });
});
