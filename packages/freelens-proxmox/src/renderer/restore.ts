export interface RestoreCheckInput {
  target: number;
  /** Vmids of every guest of the host, templates included. */
  existing: ReadonlySet<number>;
  typed: string;
}

/** An existing target is overwritten (force) and the user must type its vmid to confirm. */
export function restoreCheck({ target, existing, typed }: RestoreCheckInput): { force: boolean; ok: boolean } {
  const force = existing.has(target);
  return { force, ok: !force || typed.trim() === String(target) };
}

export interface GuestRef {
  vmid?: number | undefined;
  type: string;
  node: string;
}

/**
 * The guest that makes the target unusable: same vmid but another type than the archive, or on
 * another node than the restore. Such a restore must never be sent, with or without force.
 */
export function restoreConflict(input: {
  target: number;
  kind: "qemu" | "lxc";
  node: string;
  guests: readonly GuestRef[];
}): { type: string; node: string } | null {
  const g = input.guests.find((x) => x.vmid === input.target);
  return g && (g.type !== input.kind || g.node !== input.node) ? { type: g.type, node: g.node } : null;
}
