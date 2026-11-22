import type { TaskLogLine } from "../common/types";

export const LOG_PAGE = 500;
export const MAX_LOG_PAGES = 20;

/**
 * Reads a task log from line offset `start`. PVE numbers lines from 1, so the next offset is the last
 * `n` received. Keeps reading while full pages come back (bounded), so a long log is complete.
 */
export async function readLogPages(
  fetchPage: (start: number) => Promise<TaskLogLine[]>,
  start: number,
): Promise<{ lines: TaskLogLine[]; next: number }> {
  const lines: TaskLogLine[] = [];
  let next = start;
  for (let page = 0; page < MAX_LOG_PAGES; page++) {
    const more = await fetchPage(next);
    if (more.length === 0) break;
    lines.push(...more);
    next = more[more.length - 1]!.n;
    if (more.length < LOG_PAGE) break;
  }
  return { lines, next };
}
