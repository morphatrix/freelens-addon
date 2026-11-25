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
