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
  Object.defineProperty(rfb, FIELD, {
    configurable: true,
    enumerable: true,
    get: () => (state.mode === "scancode" ? serverValue : false),
    set: (value: unknown) => {
      serverValue = Boolean(value);
    },
  });
}
