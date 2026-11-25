import { describe, expect, it } from "vitest";
import { BACKUP_TASK_TYPES, relatedTaskKey, SNAPSHOT_TASK_TYPES } from "./related-tasks";

import type { PveTask } from "../common/types";

const task = (upid: string, over: Partial<PveTask> = {}): PveTask => ({
  upid,
  node: "pve",
  type: "qmsnapshot",
  id: "101",
  user: "root@pam",
  starttime: 1,
  endtime: 2,
  ...over,
});

describe("relatedTaskKey", () => {
  it("ignores a running task", () => {
    expect(relatedTaskKey([task("a", { endtime: undefined })], 101, SNAPSHOT_TASK_TYPES)).toBe("");
  });

  it("ignores another vmid", () => {
    expect(relatedTaskKey([task("a", { id: "102" })], 101, SNAPSHOT_TASK_TYPES)).toBe("");
  });

  it("ignores another type", () => {
    expect(relatedTaskKey([task("a", { type: "vzdump" })], 101, SNAPSHOT_TASK_TYPES)).toBe("");
  });

  it("does not depend on the order of the tasks", () => {
    const a = task("a");
    const b = task("b");
    expect(relatedTaskKey([a, b], 101, SNAPSHOT_TASK_TYPES)).toBe(relatedTaskKey([b, a], 101, SNAPSHOT_TASK_TYPES));
  });

  it("changes when a new task ends", () => {
    const before = relatedTaskKey([task("a")], 101, SNAPSHOT_TASK_TYPES);
    const after = relatedTaskKey([task("a"), task("b")], 101, SNAPSHOT_TASK_TYPES);
    expect(after).not.toBe(before);
  });

  it("takes every vmid when none is given", () => {
    const k = relatedTaskKey(
      [task("a", { id: "101", type: "vzdump" }), task("b", { id: "", type: "vzdump" })],
      undefined,
      BACKUP_TASK_TYPES,
    );
    expect(k).toBe("a,b");
  });

  it("refreshes snapshots after a restore of the guest", () => {
    expect(relatedTaskKey([task("a", { type: "qmrestore" })], 101, SNAPSHOT_TASK_TYPES)).toBe("a");
    expect(relatedTaskKey([task("b", { type: "vzrestore" })], 101, SNAPSHOT_TASK_TYPES)).toBe("b");
  });
});
