import { usKeysym } from "./us-keymap";

export type KeyboardMode = "scancode" | "keysym";

export const DEFAULT_KEYBOARD_MODE: KeyboardMode = "scancode";

export function keyboardModeKey(hostId: string, node: string, vmKind: string, vmid: number): string {
  return `freelens-proxmox:vnc-keyboard:${hostId}/${node}/${vmKind}/${vmid}`;
}

export function loadKeyboardMode(storage: Pick<Storage, "getItem"> | undefined, key: string): KeyboardMode {
  try {
    const value = storage?.getItem(key);
    return value === "scancode" || value === "keysym" ? value : DEFAULT_KEYBOARD_MODE;
  } catch {
    return DEFAULT_KEYBOARD_MODE;
  }
}

export function saveKeyboardMode(storage: Pick<Storage, "setItem"> | undefined, key: string, mode: KeyboardMode): void {
  try {
    storage?.setItem(key, mode);
  } catch {
    // Storage unavailable or full: the choice just does not persist.
  }
}

const FIELD = "_qemuExtKeyEventSupported";
type SendKey = (keysym: number, code: string, down?: boolean) => void;
const modes = new WeakMap<object, { mode: KeyboardMode }>();

/**
 * noVNC sends QEMU extended key events (physical scancodes) once the server advertises it, by setting
 * the private field _qemuExtKeyEventSupported (only read in sendKey). In keysym mode that field must
 * read false so plain RFB keyEvent is used. The field is set during the handshake, possibly after this
 * call, hence an own accessor that keeps the server value and masks it according to the current mode.
 */
export function applyKeyboardMode(rfb: object, mode: KeyboardMode): void {
  const existing = modes.get(rfb);
  if (existing) {
    existing.mode = mode;
    return;
  }
  const state = { mode };
  modes.set(rfb, state);
  let serverValue = Boolean((rfb as Record<string, unknown>)[FIELD]);
  installSendKeyWrapper(rfb, state, () => serverValue);
  Object.defineProperty(rfb, FIELD, {
    configurable: true,
    enumerable: true,
    get: () => (state.mode === "scancode" ? serverValue : false),
    set: (value: unknown) => {
      serverValue = Boolean(value);
    },
  });
}

/**
 * Without QEMU extended key events (ESXi), noVNC sends keysyms and the server converts them with a US
 * layout. In scancode mode the keysym of the physical position on a US keyboard is sent instead, so the
 * guest applies its own layout. Keys outside the table pass through. The keysym sent on press is
 * remembered per code and reused on release, so a Shift released first does not unbalance the pair.
 */
function installSendKeyWrapper(rfb: object, state: { mode: KeyboardMode }, qemu: () => boolean): void {
  const target = rfb as { sendKey?: SendKey };
  const original = target.sendKey;
  if (typeof original !== "function") return;
  const shifts = new Set<string>();
  const pressed = new Map<string, number>();
  target.sendKey = function (this: unknown, keysym: number, code: string, down?: boolean): void {
    if (down === undefined) {
      original.call(this, keysym, code, down);
      return;
    }
    if (code === "ShiftLeft" || code === "ShiftRight") {
      if (down) shifts.add(code);
      else shifts.delete(code);
    }
    let sent = keysym;
    if (down) {
      if (state.mode === "scancode" && !qemu()) {
        const us = usKeysym(code, shifts.size > 0);
        if (us !== undefined) {
          sent = us;
          pressed.set(code, us);
        }
      }
    } else {
      const remembered = pressed.get(code);
      if (remembered !== undefined) {
        sent = remembered;
        pressed.delete(code);
      }
    }
    original.call(this, sent, code, down);
  };
}
