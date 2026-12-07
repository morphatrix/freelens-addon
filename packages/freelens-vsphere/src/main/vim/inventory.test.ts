import { describe, expect, it, vi } from "vitest";
import { fixture } from "../../../test/vim-server";
import { parseXml } from "../../common/xml";
import {
  createInventoryView,
  fetchEvents,
  fetchInventory,
  fetchPrivileges,
  fetchRecentTasks,
  fetchTask,
} from "./inventory";

import type { VimCaller } from "./inventory";
import type { ServiceContent } from "./session";

const body = (name: string) => {
  const env = parseXml(fixture(name));
  const resp = env.children.find((c) => c.name === "Body")?.children[0];
  if (!resp) throw new Error("reponse absente");
  return resp;
};

const sc = {
  rootFolder: "group-d1",
  propertyCollector: "propertyCollector",
  viewManager: "ViewManager",
  taskManager: "TaskManager",
  eventManager: "EventManager",
  authorizationManager: "AuthorizationManager",
} as unknown as ServiceContent;

const fake = (replies: (string | Error)[]) => {
  const bodies: string[] = [];
  const s: VimCaller = {
    serviceContent: async () => sc,
    sessionKey: () => "key&<1>",
    call: async (b: string) => {
      bodies.push(b);
      const r = replies.shift();
      if (!r) throw new Error("plus de reponse");
      if (r instanceof Error) throw r;
      return body(r);
    },
  };
  return { s, bodies };
};

describe("createInventoryView", () => {
  it("creates a recursive container view and returns its id", async () => {
    const { s, bodies } = fake(["CreateContainerView.xml"]);
    const id = await createInventoryView(s);
    expect(id).toMatch(/^session\[/);
    expect(bodies[0]).toContain(`<_this type="ViewManager">ViewManager</_this>`);
    expect(bodies[0]).toContain(`<container type="Folder">group-d1</container>`);
    expect(bodies[0]).toContain("<type>DistributedVirtualPortgroup</type>");
    expect(bodies[0]).toContain("<type>VirtualApp</type>");
    expect(bodies[0]).toContain("<recursive>true</recursive>");
  });
});

describe("fetchInventory", () => {
  it("sends the property sets and reads one page", async () => {
    const { s, bodies } = fake(["RetrievePropertiesEx-inventory.xml"]);
    const objs = await fetchInventory(s, "view-1");
    expect(objs.map((o) => o.id)).toContain("vm-14");
    const b = bodies[0];
    expect(b).toContain(`<_this type="PropertyCollector">propertyCollector</_this>`);
    expect(b).toContain(`<obj type="ContainerView">view-1</obj>`);
    expect(b).toContain(`<path>view</path>`);
    expect(b).toContain("<maxObjects>500</maxObjects>");
    for (const p of [
      "runtime.host",
      "summary.quickStats.guestMemoryUsage",
      "summary.storage.uncommitted",
      "guest.ipAddress",
      "runtime.inMaintenanceMode",
      "summary.hardware.memorySize",
      "summary.freeSpace",
      "summary.accessible",
      "overallStatus",
    ]) {
      expect(b).toContain(`<pathSet>${p}</pathSet>`);
    }
  });

  it("escapes the view id", async () => {
    const { s, bodies } = fake(["RetrievePropertiesEx-inventory.xml"]);
    await fetchInventory(s, "a<b&c");
    expect(bodies[0]).toContain("a&lt;b&amp;c");
  });

  it("follows tokens until the last page without losing objects", async () => {
    const { s, bodies } = fake([
      "RetrievePropertiesEx-page1.xml",
      "ContinueRetrievePropertiesEx-page2.xml",
      "ContinueRetrievePropertiesEx-page3.xml",
    ]);
    const objs = await fetchInventory(s, "v");
    expect(objs).toHaveLength(12);
    expect(new Set(objs.map((o) => o.id)).size).toBe(12);
    expect(bodies).toHaveLength(3);
    expect(bodies[1]).toContain("<ContinueRetrievePropertiesEx>");
    expect(bodies[1]).toContain("<token>0</token>");
    expect(bodies[2]).toContain("<token>1</token>");
  });
});

describe("tasks", () => {
  it("returns nothing when no recent task", async () => {
    const { s } = fake(["RetrievePropertiesEx-empty.xml"]);
    expect(await fetchRecentTasks(s)).toEqual([]);
  });

  it("reads recentTask info through a TraversalSpec in one call", async () => {
    const { s, bodies } = fake(["tasks-error.xml"]);
    const tasks = await fetchRecentTasks(s);
    expect(tasks.map((t) => t.key)).toEqual(["task-101", "task-100"]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(`<obj type="TaskManager">TaskManager</obj>`);
    expect(bodies[0]).toContain(`<path>recentTask</path>`);
    expect(bodies[0]).toContain(`xsi:type="TraversalSpec"`);
    expect(bodies[0]).toContain(`<type>Task</type><all>false</all><pathSet>info</pathSet>`);
  });

  it("fetchTask reads a single task", async () => {
    const { s, bodies } = fake(["tasks-error.xml"]);
    const t = await fetchTask(s, "task-100");
    expect(t.key).toBe("task-100");
    expect(bodies[0]).toContain(`<obj type="Task">task-100</obj>`);
  });

  it("fetchTask rejects an unknown task", async () => {
    const { s } = fake(["recentTask.xml"]);
    await expect(fetchTask(s, "task-1")).rejects.toThrow("tache introuvable");
  });
});

const EV = ["CreateCollectorForEvents.xml", "SetCollectorPageSize.xml", "latestPage.xml", "DestroyCollector.xml"];

describe("fetchEvents", () => {
  it("creates a collector, sets the page size, reads latestPage and destroys it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T12:00:00.000Z"));
    try {
      const { s, bodies } = fake([...EV]);
      const ev = await fetchEvents(s);
      expect(ev.length).toBeGreaterThan(0);
      expect(ev.length).toBeLessThanOrEqual(100);
      expect(ev).toHaveLength(100);
      expect(ev[0].message.length).toBeGreaterThan(0);
      for (let i = 1; i < ev.length; i++) expect(ev[i - 1].created >= ev[i].created).toBe(true);
      expect(bodies).toHaveLength(4);
      expect(bodies[0]).toContain("<CreateCollectorForEvents>");
      expect(bodies[0]).toContain(`<_this type="EventManager">EventManager</_this>`);
      expect(bodies[0]).toContain("<beginTime>2026-12-05T12:00:00.000Z</beginTime>");
      expect(bodies[0]).not.toContain("<entity>");
      expect(bodies[1]).toContain("<SetCollectorPageSize>");
      expect(bodies[1]).toContain(`<_this type="EventHistoryCollector">session[`);
      expect(bodies[1]).toContain("<maxCount>100</maxCount>");
      expect(bodies[2]).toContain("<RetrievePropertiesEx>");
      expect(bodies[2]).toContain("<type>EventHistoryCollector</type>");
      expect(bodies[2]).toContain("<pathSet>latestPage</pathSet>");
      expect(bodies[2]).toContain(`<obj type="EventHistoryCollector">session[`);
      expect(bodies[3]).toContain("<DestroyCollector>");
      expect(bodies[3]).toContain(`<_this type="EventHistoryCollector">session[`);
    } finally {
      vi.useRealTimers();
    }
  });

  it("filters on an entity with self recursion", async () => {
    const { s, bodies } = fake([...EV]);
    await fetchEvents(s, "vm-14");
    expect(bodies[0]).toContain(
      `<entity><entity type="VirtualMachine">vm-14</entity><recursion>self</recursion></entity>`,
    );
  });

  it("destroys the collector and propagates the original error when the read fails", async () => {
    const { s, bodies } = fake([EV[0], EV[1], new Error("lecture impossible"), EV[3]]);
    await expect(fetchEvents(s)).rejects.toThrow("lecture impossible");
    expect(bodies).toHaveLength(4);
    expect(bodies[3]).toContain("<DestroyCollector>");
  });

  it("destroys the collector when setting the page size fails", async () => {
    const { s, bodies } = fake([EV[0], new Error("taille refusee"), EV[3]]);
    await expect(fetchEvents(s)).rejects.toThrow("taille refusee");
    expect(bodies[2]).toContain("<DestroyCollector>");
  });

  it("does not mask the result when DestroyCollector fails", async () => {
    const { s } = fake([EV[0], EV[1], EV[2], new Error("destroy ko")]);
    expect((await fetchEvents(s)).length).toBeGreaterThan(0);
  });

  it("does not mask the original error when DestroyCollector fails too", async () => {
    const { s } = fake([EV[0], EV[1], new Error("lecture impossible"), new Error("destroy ko")]);
    await expect(fetchEvents(s)).rejects.toThrow("lecture impossible");
  });

  it("rejects an invalid entity id before any call", async () => {
    const { s, bodies } = fake([]);
    await expect(fetchEvents(s, "x<y")).rejects.toThrow("identifiant invalide");
    expect(bodies).toHaveLength(0);
  });
});

describe("fetchPrivileges", () => {
  it("batches all ids in one call with the session key", async () => {
    const { s, bodies } = fake(["HasPrivilegeOnEntities-denied.xml"]);
    const p = await fetchPrivileges(s, ["vm-14", "host-9"], ["VirtualMachine.Interact.PowerOn"]);
    expect(p).toEqual({ "vm-14": { "VirtualMachine.Interact.PowerOn": false } });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(`<entity type="VirtualMachine">vm-14</entity>`);
    expect(bodies[0]).toContain(`<entity type="HostSystem">host-9</entity>`);
    expect(bodies[0]).toContain("<sessionId>key&amp;&lt;1&gt;</sessionId>");
    expect(bodies[0]).toContain("<privId>VirtualMachine.Interact.PowerOn</privId>");
  });

  it("replays once with the new session key when the call logged in again", async () => {
    const bodies: string[] = [];
    let key = "old-key";
    const s: VimCaller = {
      serviceContent: async () => sc,
      sessionKey: () => key,
      call: async (b: string) => {
        bodies.push(b);
        // the first call hits NotAuthenticated inside VimSession, which logs in again and replays it
        if (bodies.length === 1) key = "new-key";
        return body("HasPrivilegeOnEntities.xml");
      },
    };
    const p = await fetchPrivileges(s, ["vm-14"], ["VirtualMachine.Interact.PowerOn"]);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toContain("<sessionId>old-key</sessionId>");
    expect(bodies[1]).toContain("<sessionId>new-key</sessionId>");
    expect(p["vm-14"]?.["VirtualMachine.Interact.PowerOn"]).toBe(true);
  });

  it("a session never logged in (empty key) gets the answer of the logged-in replay", async () => {
    const bodies: string[] = [];
    let key = "";
    const s: VimCaller = {
      serviceContent: async () => sc,
      sessionKey: () => key,
      call: async (b: string) => {
        bodies.push(b);
        if (bodies.length === 1) {
          key = "k1";
          return body("HasPrivilegeOnEntities-denied.xml");
        }
        return body("HasPrivilegeOnEntities.xml");
      },
    };
    const p = await fetchPrivileges(s, ["vm-14"], ["VirtualMachine.Interact.PowerOn"]);
    expect(bodies[1]).toContain("<sessionId>k1</sessionId>");
    expect(p["vm-14"]?.["VirtualMachine.Interact.PowerOn"]).toBe(true);
  });

  it("does not loop when the key keeps changing", async () => {
    let n = 0;
    const s: VimCaller = {
      serviceContent: async () => sc,
      sessionKey: () => `k${n}`,
      call: async () => {
        n++;
        return body("HasPrivilegeOnEntities.xml");
      },
    };
    await fetchPrivileges(s, ["vm-14"], ["VirtualMachine.Interact.PowerOn"]);
    expect(n).toBe(2);
  });

  it("returns empty without a call when no ids", async () => {
    const { s, bodies } = fake([]);
    expect(await fetchPrivileges(s, [], ["x"])).toEqual({});
    expect(bodies).toHaveLength(0);
  });

  it("rejects invalid ids", async () => {
    const { s } = fake([]);
    await expect(fetchPrivileges(s, ["bad id"], ["x"])).rejects.toThrow("identifiant invalide");
  });
});
