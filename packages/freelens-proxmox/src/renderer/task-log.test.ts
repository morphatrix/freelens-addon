import { describe, expect, it } from "vitest";
import { MAX_LOG_PAGES, readLogPages } from "./task-log";

import type { TaskLogLine } from "../common/types";

/** Fake PVE: `total` lines numbered from 1, start is a 0-based offset, 500 per page. */
const pve = (total: number) => {
  const starts: number[] = [];
  const fetchPage = async (start: number): Promise<TaskLogLine[]> => {
    starts.push(start);
    const out: TaskLogLine[] = [];
    for (let n = start + 1; n <= Math.min(total, start + 500); n++) out.push({ n, t: `l${n}` });
    return out;
  };
  return { starts, fetchPage };
};

describe("readLogPages", () => {
  it("the next start is the last n received, not the count", async () => {
    const p = pve(3);
    const first = await readLogPages(p.fetchPage, 0);
    expect(first.next).toBe(3);
    const second = await readLogPages(p.fetchPage, first.next);
    expect(second).toEqual({ lines: [], next: 3 });
    expect(p.starts).toEqual([0, 3]);
  });

  it("reads every page while 500 lines come back", async () => {
    const p = pve(1203);
    const r = await readLogPages(p.fetchPage, 0);
    expect(r.lines).toHaveLength(1203);
    expect(r.next).toBe(1203);
    expect(p.starts).toEqual([0, 500, 1000]);
  });

  it("is bounded", async () => {
    const p = pve(500 * 100);
    const r = await readLogPages(p.fetchPage, 0);
    expect(p.starts).toHaveLength(MAX_LOG_PAGES);
    expect(r.next).toBe(500 * MAX_LOG_PAGES);
  });
});
