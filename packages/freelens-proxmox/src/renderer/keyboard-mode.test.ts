import { describe, expect, it, vi } from "vitest";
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

describe("sendKey wrapper", () => {
  function makeRfb(qemu: boolean) {
    const original = vi.fn();
    const rfb: Record<string, unknown> = { [FIELD]: qemu, sendKey: original };
    return { rfb, original, send: (k: number, c: string, d?: boolean) => (rfb.sendKey as SendKeyFn)(k, c, d) };
  }
  type SendKeyFn = (k: number, c: string, d?: boolean) => void;

  it("sends the US keysym of the position in scancode mode without QEMU events", () => {
    const { rfb, original, send } = makeRfb(false);
    applyKeyboardMode(rfb, "scancode");
    send(0x61, "KeyQ", true);
    expect(original).toHaveBeenCalledWith(0x71, "KeyQ", true);
  });

  it("uses the shifted variant while Shift is down", () => {
    const { rfb, original, send } = makeRfb(false);
    applyKeyboardMode(rfb, "scancode");
    send(0xffe1, "ShiftLeft", true);
    send(0x61, "KeyQ", true);
    expect(original).toHaveBeenLastCalledWith(0x51, "KeyQ", true);
  });

  it("releases with the keysym sent on press", () => {
    const { rfb, original, send } = makeRfb(false);
    applyKeyboardMode(rfb, "scancode");
    send(0xffe1, "ShiftLeft", true);
    send(0x41, "KeyQ", true);
    send(0xffe1, "ShiftLeft", false);
    send(0x61, "KeyQ", false);
    expect(original).toHaveBeenLastCalledWith(0x51, "KeyQ", false);
  });

  it("passes the original keysym in keysym mode, with QEMU events, or outside the table", () => {
    const a = makeRfb(false);
    applyKeyboardMode(a.rfb, "keysym");
    a.send(0x61, "KeyQ", true);
    expect(a.original).toHaveBeenCalledWith(0x61, "KeyQ", true);

    const b = makeRfb(true);
    applyKeyboardMode(b.rfb, "scancode");
    b.send(0x61, "KeyQ", true);
    expect(b.original).toHaveBeenCalledWith(0x61, "KeyQ", true);

    const c = makeRfb(false);
    applyKeyboardMode(c.rfb, "scancode");
    c.send(0xff51, "ArrowLeft", true);
    expect(c.original).toHaveBeenCalledWith(0xff51, "ArrowLeft", true);
  });

  it("follows mode changes and wraps only once", () => {
    const { rfb, original, send } = makeRfb(false);
    applyKeyboardMode(rfb, "keysym");
    const wrapped = rfb.sendKey;
    applyKeyboardMode(rfb, "scancode");
    expect(rfb.sendKey).toBe(wrapped);
    send(0x61, "KeyQ", true);
    expect(original).toHaveBeenCalledTimes(1);
    expect(original).toHaveBeenCalledWith(0x71, "KeyQ", true);
  });

  it("passes click-style calls without down through", () => {
    const { rfb, original, send } = makeRfb(false);
    applyKeyboardMode(rfb, "scancode");
    send(0x61, "KeyQ");
    expect(original).toHaveBeenCalledWith(0x61, "KeyQ", undefined);
  });
});
