import { describe, expect, it } from "vitest";
import { closeExecTab, openExecTab } from "./exec-tabs";

import type { ExecTabs } from "./exec-tabs";

const tab = (key: string) => ({ key });

/** What React does with functional updates queued in one tick: each one gets the result of the previous. */
const applyAll = <T extends { key: string }>(s: ExecTabs<T>, updates: ((s: ExecTabs<T>) => ExecTabs<T>)[]) =>
  updates.reduce((cur, u) => u(cur), s);

describe("exec tabs", () => {
  it("opening a tab appends it and makes it active", () => {
    const s = openExecTab(openExecTab({ tabs: [], active: null }, tab("a")), tab("b"));
    expect(s).toEqual({ tabs: [tab("a"), tab("b")], active: "b" });
  });

  it("several tabs closed in the same tick all close", () => {
    const s = { tabs: [tab("a"), tab("b"), tab("c")], active: "c" };
    const out = applyAll(s, [(x) => closeExecTab(x, "a"), (x) => closeExecTab(x, "c"), (x) => closeExecTab(x, "b")]);
    expect(out).toEqual({ tabs: [], active: null });
  });

  it("closing the active tab activates the last remaining one; another tab keeps the active one", () => {
    const s = { tabs: [tab("a"), tab("b"), tab("c")], active: "b" };
    expect(closeExecTab(s, "b")).toEqual({ tabs: [tab("a"), tab("c")], active: "c" });
    expect(closeExecTab(s, "a")).toEqual({ tabs: [tab("b"), tab("c")], active: "b" });
  });
});
