/** The exec tabs of the page and the active one, updated as one value so that queued updates compose. */
export interface ExecTabs<T extends { key: string }> {
  tabs: T[];
  active: string | null;
}

export function openExecTab<T extends { key: string }>(s: ExecTabs<T>, tab: T): ExecTabs<T> {
  return { tabs: [...s.tabs, tab], active: tab.key };
}

export function closeExecTab<T extends { key: string }>(s: ExecTabs<T>, key: string): ExecTabs<T> {
  const tabs = s.tabs.filter((t) => t.key !== key);
  return { tabs, active: s.active === key ? (tabs.at(-1)?.key ?? null) : s.active };
}
