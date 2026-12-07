import { afterEach, describe, expect, it, vi } from "vitest";
import { failureKind, PveError } from "./client";
import { createFailoverTransport, DOWN_COOLDOWN_MS, PROBE_TIMEOUT_MS } from "./failover";

import type WebSocket from "ws";

import type { FailureKind, HttpsTransportOptions, PveTransport } from "./client";
import type { NodeEndpoint } from "./failover";

interface Call {
  address: string;
  probe: boolean;
  op: "request" | "upload" | "ws";
  method?: string;
  path: string;
}

type Behaviour = (call: Call) => unknown;

const fail = (kind: FailureKind, message = `${kind} failure`) => {
  throw new PveError(message, kind === "http" ? 500 : undefined, kind);
};

/** Fake cluster: one scripted behaviour per address, every call logged. */
function cluster() {
  const calls: Call[] = [];
  const created: HttpsTransportOptions[] = [];
  const behaviour = new Map<string, Behaviour>();
  let clock = 1_000_000;
  const run = async (call: Call) => {
    calls.push(call);
    const b = behaviour.get(call.address);
    if (!b) throw new Error(`no behaviour for ${call.address}`);
    return b(call);
  };
  const create = (opts: HttpsTransportOptions): PveTransport => {
    created.push(opts);
    const probe = opts.timeoutMs === PROBE_TIMEOUT_MS;
    const base = { address: opts.address, probe };
    return {
      async request<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string) {
        return (await run({ ...base, op: "request", method, path })) as T;
      },
      async requestRaw<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string) {
        return { data: (await run({ ...base, op: "request", method, path })) as T, extra: {} };
      },
      async upload(path: string) {
        return run({ ...base, op: "upload", method: "POST", path });
      },
      async openWebSocket(path: string) {
        return (await run({ ...base, op: "ws", path })) as WebSocket;
      },
    };
  };
  return {
    calls,
    created,
    behaviour,
    create,
    now: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
    /** Calls made to an address, without probes unless asked. */
    on: (address: string, probe = false) => calls.filter((c) => c.address === address && c.probe === probe),
  };
}

const ok = (call: Call) => `${call.address}${call.path}`;

const fallbacks: NodeEndpoint[] = [
  { node: "pve2", address: "10.0.0.2", tlsFingerprint: "AA:02" },
  { node: "pve3", address: "10.0.0.3", tlsFingerprint: "AA:03" },
];

function setup(list: NodeEndpoint[] = fallbacks) {
  const c = cluster();
  for (const a of ["10.0.0.1", "10.0.0.2", "10.0.0.3"]) c.behaviour.set(a, ok);
  const t = createFailoverTransport({
    primary: { node: "pve1", address: "10.0.0.1" },
    fallbacks: list,
    port: 8006,
    tokenId: "root@pam!app",
    secret: "s3cret",
    create: c.create,
    now: c.now,
  });
  return { c, t };
}

/** Primary fails every non-probe call with the kind; its probe fails with connect too. */
const primaryDown = (kind: FailureKind) => (call: Call) => (call.probe ? fail("connect") : fail(kind));

describe("createFailoverTransport", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses the entered node while it answers", async () => {
    const { c, t } = setup();
    await expect(t.request("GET", "/nodes")).resolves.toBe("10.0.0.1/nodes");
    await expect(t.requestRaw("GET", "/cluster/resources")).resolves.toEqual({
      data: "10.0.0.1/cluster/resources",
      extra: {},
    });
    expect(c.calls.every((x) => x.address === "10.0.0.1" && !x.probe)).toBe(true);
    expect(t.active()).toEqual({ node: "pve1", address: "10.0.0.1", primary: true });
    // Lazily built: nothing created for the fallbacks.
    expect(c.created.map((o) => o.address)).toEqual(["10.0.0.1"]);
    expect(c.created[0]).toMatchObject({ port: 8006, tokenId: "root@pam!app", secret: "s3cret" });
    expect(c.created[0].tlsFingerprint).toBeUndefined();
  });

  it("fails over on connect and replays a GET", async () => {
    const { c, t } = setup();
    c.behaviour.set("10.0.0.1", primaryDown("connect"));
    await expect(t.request("GET", "/nodes")).resolves.toBe("10.0.0.2/nodes");
    expect(t.active()).toEqual({ node: "pve2", address: "10.0.0.2", primary: false });
    expect(c.on("10.0.0.2", true)).toEqual([expect.objectContaining({ method: "GET", path: "/version" })]);
    // The failed node is not probed by the scan.
    expect(c.on("10.0.0.1", true)).toHaveLength(0);
    const pve2 = c.created.filter((o) => o.address === "10.0.0.2");
    expect(pve2.map((o) => o.tlsFingerprint)).toEqual(["AA:02", "AA:02"]);
    expect(pve2.map((o) => o.timeoutMs).sort()).toEqual([PROBE_TIMEOUT_MS, undefined].sort());
  });

  it("replays a POST only when the failure is connect", async () => {
    const { c, t } = setup();
    c.behaviour.set("10.0.0.1", primaryDown("connect"));
    await expect(t.request("POST", "/nodes/pve1/qemu/100/status/start")).resolves.toBe(
      "10.0.0.2/nodes/pve1/qemu/100/status/start",
    );
    expect(c.on("10.0.0.2").filter((x) => x.method === "POST")).toHaveLength(1);
  });

  it("does not replay a mutation after a reset", async () => {
    const { c, t } = setup();
    c.behaviour.set("10.0.0.1", primaryDown("reset"));
    const err = await t.request("POST", "/nodes/pve1/qemu/100/status/start").catch((e: unknown) => e);
    expect(failureKind(err)).toBe("reset");
    expect(c.on("10.0.0.2").filter((x) => x.method === "POST")).toHaveLength(0);
    expect(t.active().node).toBe("pve2");
    await expect(t.request("GET", "/nodes")).resolves.toBe("10.0.0.2/nodes");
  });

  it("does not fail over on a timeout when the probe answers", async () => {
    const { c, t } = setup();
    c.behaviour.set("10.0.0.1", (call) => (call.probe ? "8.3" : fail("timeout")));
    const err = await t.request("GET", "/cluster/resources").catch((e: unknown) => e);
    expect(failureKind(err)).toBe("timeout");
    expect(c.on("10.0.0.1", true)).toEqual([expect.objectContaining({ path: "/version" })]);
    expect(t.active().primary).toBe(true);
    expect(c.calls.filter((x) => x.address !== "10.0.0.1")).toHaveLength(0);
  });

  it("fails over on a timeout when the probe fails", async () => {
    const { c, t } = setup();
    c.behaviour.set("10.0.0.1", (call) => (call.probe ? fail("timeout") : fail("timeout")));
    await expect(t.request("GET", "/cluster/resources")).resolves.toBe("10.0.0.2/cluster/resources");
    expect(t.active().node).toBe("pve2");
    // A timed-out POST is never replayed.
    const s = setup();
    s.c.behaviour.set("10.0.0.1", () => fail("timeout"));
    const err = await s.t.request("POST", "/x").catch((e: unknown) => e);
    expect(failureKind(err)).toBe("timeout");
    expect(s.c.on("10.0.0.2")).toHaveLength(0);
    expect(s.t.active().node).toBe("pve2");
  });

  it("never fails over on http or tls failures", async () => {
    for (const kind of ["http", "tls"] as const) {
      const { c, t } = setup();
      c.behaviour.set("10.0.0.1", () => fail(kind));
      const err = await t.request("GET", "/nodes").catch((e: unknown) => e);
      expect(failureKind(err)).toBe(kind);
      expect(c.calls.filter((x) => x.probe || x.address !== "10.0.0.1")).toHaveLength(0);
      expect(t.active().primary).toBe(true);
    }
    // Untagged errors (local upload problems) are rethrown as is.
    const { c, t } = setup();
    c.behaviour.set("10.0.0.1", () => {
      throw new PveError("envoi annule");
    });
    const ac = new AbortController();
    await expect(t.upload("/up", {}, { path: "/f", name: "f", size: 1 }, () => {}, ac.signal)).rejects.toThrow(
      "envoi annule",
    );
    expect(c.calls).toHaveLength(1);
  });

  it("skips a candidate whose pin changed and reports it", async () => {
    const { c, t } = setup();
    c.behaviour.set("10.0.0.1", primaryDown("connect"));
    c.behaviour.set("10.0.0.2", () => fail("tls", "certificat change, empreinte BB"));
    await expect(t.request("GET", "/nodes")).resolves.toBe("10.0.0.3/nodes");
    expect(t.active().node).toBe("pve3");

    const s = setup();
    s.c.behaviour.set("10.0.0.1", () => fail("connect", "connect ECONNREFUSED 10.0.0.1:8006"));
    s.c.behaviour.set("10.0.0.2", () => fail("tls", "certificat change, empreinte BB"));
    s.c.behaviour.set("10.0.0.3", () => fail("connect"));
    const err = await s.t.request("GET", "/nodes").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PveError);
    expect(failureKind(err)).toBe("connect");
    expect((err as Error).message).toBe("connect ECONNREFUSED 10.0.0.1:8006 ; pve2 : certificat change");
  });

  it("shares one scan between concurrent requests", async () => {
    const { c, t } = setup();
    c.behaviour.set("10.0.0.1", primaryDown("connect"));
    const results = await Promise.all([t.request("GET", "/a"), t.request("GET", "/b"), t.request("GET", "/c")]);
    expect(results).toEqual(["10.0.0.2/a", "10.0.0.2/b", "10.0.0.2/c"]);
    // One scan: every candidate probed once, in parallel, whatever the number of waiters.
    expect(c.calls.filter((x) => x.probe).map((x) => x.address)).toEqual(["10.0.0.2", "10.0.0.3"]);
    expect(c.on("10.0.0.1")).toHaveLength(3);
  });

  it("fails fast while every node is in cooldown", async () => {
    const { c, t } = setup();
    for (const a of ["10.0.0.1", "10.0.0.2", "10.0.0.3"]) c.behaviour.set(a, () => fail("connect"));
    const first = await t.request("GET", "/nodes").catch((e: unknown) => e);
    expect(failureKind(first)).toBe("connect");
    const before = c.calls.length;

    c.advance(DOWN_COOLDOWN_MS - 1);
    const second = await t.request("GET", "/nodes").catch((e: unknown) => e);
    expect(failureKind(second)).toBe("connect");
    await expect(t.openWebSocket("/vnc")).rejects.toBeInstanceOf(PveError);
    expect(c.calls.length).toBe(before);

    // After the cooldown, one full scan: every node probed once, the entered node first.
    c.advance(1);
    await t.request("GET", "/nodes").catch(() => {});
    const scan = c.calls.slice(before);
    expect(scan.filter((x) => x.probe).map((x) => x.address)).toEqual(["10.0.0.1", "10.0.0.2", "10.0.0.3"]);
    expect(scan.filter((x) => !x.probe)).toHaveLength(0);

    // When the entered node is back, the next scan picks it and the request goes through.
    c.advance(DOWN_COOLDOWN_MS);
    c.behaviour.set("10.0.0.1", ok);
    await expect(t.request("GET", "/nodes")).resolves.toBe("10.0.0.1/nodes");
    expect(t.active().primary).toBe(true);
  });

  it("scans 20 black-holed fallbacks in one probe round, then fails fast for 60 s from the scan end", async () => {
    vi.useFakeTimers();
    const c = cluster();
    const list: NodeEndpoint[] = Array.from({ length: 20 }, (_, i) => ({
      node: `pve${i + 2}`,
      address: `10.0.1.${i + 2}`,
      tlsFingerprint: `AA:${i + 2}`,
    }));
    // Every probe hangs until its 3 s timeout; the entered node refuses requests at once.
    const blackHole = () =>
      new Promise((_, reject) =>
        setTimeout(() => reject(new PveError("timeout apres 3000 ms", undefined, "connect")), PROBE_TIMEOUT_MS),
      );
    c.behaviour.set("10.0.0.1", (call) => (call.probe ? blackHole() : fail("connect")));
    for (const f of list) c.behaviour.set(f.address, blackHole);
    const t = createFailoverTransport({
      primary: { node: "pve1", address: "10.0.0.1" },
      fallbacks: list,
      port: 8006,
      tokenId: "root@pam!app",
      secret: "s3cret",
      create: c.create,
      now: () => Date.now(),
    });
    /** Starts a request and returns how long it waited (ms) once settled, with its failure kind. */
    const timed = (start = Date.now()) => {
      const out: { ms?: number; kind?: FailureKind } = {};
      void t.request("GET", "/cluster/resources").catch((e: unknown) => {
        out.ms = Date.now() - start;
        out.kind = failureKind(e);
      });
      return out;
    };

    const first = timed();
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    expect(first.kind).toBe("connect");
    expect(first.ms).toBeLessThanOrEqual(PROBE_TIMEOUT_MS);
    // One round: the 20 fallbacks probed once each, in parallel.
    expect(c.calls.filter((x) => x.probe)).toHaveLength(20);
    const scanEnd = Date.now();
    const before = c.calls.length;

    // One request every 5 s: all fail at once with no transport call until 60 s after the scan end.
    while (Date.now() + 5000 < scanEnd + DOWN_COOLDOWN_MS) {
      await vi.advanceTimersByTimeAsync(5000);
      const r = timed();
      await vi.advanceTimersByTimeAsync(0);
      expect(r).toEqual({ ms: 0, kind: "connect" });
    }
    expect(c.calls.length).toBe(before);

    // Then one new scan of every node, entered node first, again one probe round.
    await vi.advanceTimersByTimeAsync(scanEnd + DOWN_COOLDOWN_MS - Date.now());
    const again = timed();
    const joined = timed();
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    expect(again.ms).toBeLessThanOrEqual(PROBE_TIMEOUT_MS);
    expect(joined.ms).toBeLessThanOrEqual(PROBE_TIMEOUT_MS);
    const scan = c.calls.slice(before);
    expect(scan.every((x) => x.probe)).toBe(true);
    expect(scan.map((x) => x.address)).toEqual(["10.0.0.1", ...list.map((f) => f.address)]);
  });

  it("prefers the first candidate in order when several answer", async () => {
    const { c, t } = setup();
    c.behaviour.set("10.0.0.1", primaryDown("connect"));
    // pve2 answers last but comes first in the list.
    c.behaviour.set("10.0.0.2", (call) => (call.probe ? new Promise((r) => setTimeout(() => r("8.3"), 20)) : ok(call)));
    await expect(t.request("GET", "/nodes")).resolves.toBe("10.0.0.2/nodes");
    expect(c.on("10.0.0.3", true)).toHaveLength(1);
    expect(t.active().node).toBe("pve2");
  });

  it("reports a changed certificate in the warning while another node serves", async () => {
    const { c, t } = setup();
    expect(t.warning()).toBeUndefined();
    c.behaviour.set("10.0.0.1", primaryDown("connect"));
    c.behaviour.set("10.0.0.2", () => fail("tls", "certificat change, empreinte BB"));
    await expect(t.request("GET", "/nodes")).resolves.toBe("10.0.0.3/nodes");
    expect(t.warning()).toBe("pve2 : certificat change");

    // The entered node comes back with a certificate that does not match: no return, and said so.
    c.behaviour.set("10.0.0.1", () => fail("tls", "certificat change, empreinte CC"));
    await expect(t.tryPrimary()).resolves.toBe(false);
    expect(t.active().node).toBe("pve3");
    expect(t.warning()).toBe("pve1 : certificat change, retour impossible ; pve2 : certificat change");

    // The entered node answers with its certificate again: its note goes.
    c.behaviour.set("10.0.0.1", ok);
    await expect(t.tryPrimary()).resolves.toBe(true);
    expect(t.warning()).toBe("pve2 : certificat change");

    // pve2 answers with its pin in a later scan: cleared.
    c.behaviour.set("10.0.0.2", ok);
    c.behaviour.set("10.0.0.1", primaryDown("connect"));
    c.advance(DOWN_COOLDOWN_MS);
    await expect(t.request("GET", "/nodes")).resolves.toBe("10.0.0.2/nodes");
    expect(t.warning()).toBeUndefined();

    // A node dropped by setFallbacks takes its note with it.
    const s = setup();
    s.c.behaviour.set("10.0.0.1", primaryDown("connect"));
    s.c.behaviour.set("10.0.0.2", () => fail("tls"));
    await s.t.request("GET", "/nodes");
    expect(s.t.warning()).toBe("pve2 : certificat change");
    s.t.setFallbacks([fallbacks[1]]);
    expect(s.t.warning()).toBeUndefined();
  });

  it("never replays websockets but switches for the next one", async () => {
    const { c, t } = setup();
    c.behaviour.set("10.0.0.1", primaryDown("connect"));
    const err = await t.openWebSocket("/nodes/pve1/qemu/100/vncwebsocket").catch((e: unknown) => e);
    expect(failureKind(err)).toBe("connect");
    expect(c.on("10.0.0.2").filter((x) => x.op === "ws")).toHaveLength(0);
    await expect(t.openWebSocket("/nodes/pve1/qemu/100/vncwebsocket")).resolves.toBe(
      "10.0.0.2/nodes/pve1/qemu/100/vncwebsocket",
    );

    // Uploads: never replayed either.
    const s = setup();
    s.c.behaviour.set("10.0.0.1", primaryDown("reset"));
    const ac = new AbortController();
    const up = await s.t
      .upload("/nodes/pve1/storage/local/upload", {}, { path: "/f", name: "f", size: 1 }, () => {}, ac.signal)
      .catch((e: unknown) => e);
    expect(failureKind(up)).toBe("reset");
    expect(s.c.on("10.0.0.2").filter((x) => x.op === "upload")).toHaveLength(0);
    expect(s.t.active().node).toBe("pve2");
  });

  it("tryPrimary comes back to the entered node", async () => {
    const { c, t } = setup();
    c.behaviour.set("10.0.0.1", primaryDown("connect"));
    await t.request("GET", "/nodes");
    expect(t.active().node).toBe("pve2");

    // Still down: stays on the fallback. Probed even inside its cooldown.
    await expect(t.tryPrimary()).resolves.toBe(false);
    expect(t.active().node).toBe("pve2");
    expect(c.on("10.0.0.1", true)).toHaveLength(1);

    c.behaviour.set("10.0.0.1", ok);
    await expect(t.tryPrimary()).resolves.toBe(true);
    expect(t.active()).toEqual({ node: "pve1", address: "10.0.0.1", primary: true });
    await expect(t.request("GET", "/nodes")).resolves.toBe("10.0.0.1/nodes");
  });

  it("setFallbacks keeps or resets the active node", async () => {
    const { c, t } = setup();
    c.behaviour.set("10.0.0.1", primaryDown("connect"));
    await t.request("GET", "/nodes");
    expect(t.active().node).toBe("pve2");

    t.setFallbacks([{ node: "pve2", address: "10.0.0.2", tlsFingerprint: "AA:02" }]);
    expect(t.active().node).toBe("pve2");

    t.setFallbacks([{ node: "pve3", address: "10.0.0.3", tlsFingerprint: "AA:03" }]);
    expect(t.active()).toEqual({ node: "pve1", address: "10.0.0.1", primary: true });

    // A fallback without a pin is ignored; a changed pin rebuilds its clients.
    const s = setup([{ node: "pve2", address: "10.0.0.2" }, ...fallbacks.slice(1)]);
    s.c.behaviour.set("10.0.0.1", primaryDown("connect"));
    await expect(s.t.request("GET", "/nodes")).resolves.toBe("10.0.0.3/nodes");
    expect(s.c.created.some((o) => o.address === "10.0.0.2")).toBe(false);
    s.t.setFallbacks([{ node: "pve3", address: "10.0.0.3", tlsFingerprint: "CC:03" }]);
    expect(s.t.active().node).toBe("pve3");
    await s.t.request("GET", "/nodes");
    expect(s.c.created.filter((o) => o.address === "10.0.0.3").map((o) => o.tlsFingerprint)).toContain("CC:03");
  });

  describe("gateway errors (load balancer)", () => {
    const gateway = (status: number) => () => {
      throw new PveError(`HTTP ${status}`, status, "http");
    };

    it("fails over on 502/503/504 from the entered node when its /version probe fails too", async () => {
      for (const status of [502, 503, 504]) {
        const { c, t } = setup();
        c.behaviour.set("10.0.0.1", gateway(status));
        await expect(t.request("GET", "/nodes")).resolves.toBe("10.0.0.2/nodes");
        expect(c.on("10.0.0.1", true)).toEqual([expect.objectContaining({ method: "GET", path: "/version" })]);
        expect(t.active()).toEqual({ node: "pve2", address: "10.0.0.2", primary: false });
      }
    });

    it("does not replay a mutation after a confirmed 503 but switches for the next call", async () => {
      const { c, t } = setup();
      c.behaviour.set("10.0.0.1", gateway(503));
      for (const method of ["POST", "PUT", "DELETE"] as const) {
        const s = setup();
        s.c.behaviour.set("10.0.0.1", gateway(503));
        const err = await s.t.request(method, "/nodes/pve1/qemu/100/status/start").catch((e: unknown) => e);
        expect(err).toBeInstanceOf(PveError);
        expect((err as PveError).status).toBe(503);
        expect(s.c.calls.filter((x) => !x.probe && x.address !== "10.0.0.1")).toHaveLength(0);
        expect(s.c.on("10.0.0.1").filter((x) => x.method === method)).toHaveLength(1);
        expect(s.t.active().node).toBe("pve2");
      }
      // Websockets and uploads are never replayed either.
      const ws = await t.openWebSocket("/vnc").catch((e: unknown) => e);
      expect((ws as PveError).status).toBe(503);
      expect(c.on("10.0.0.2").filter((x) => x.op === "ws")).toHaveLength(0);
      expect(t.active().node).toBe("pve2");
      const s = setup();
      s.c.behaviour.set("10.0.0.1", gateway(503));
      const ac = new AbortController();
      const up = await s.t
        .upload("/up", {}, { path: "/f", name: "f", size: 1 }, () => {}, ac.signal)
        .catch((e: unknown) => e);
      expect((up as PveError).status).toBe(503);
      expect(s.c.on("10.0.0.2").filter((x) => x.op === "upload")).toHaveLength(0);
    });

    it("does not fail over on a 503 when the /version probe answers", async () => {
      const { c, t } = setup();
      c.behaviour.set("10.0.0.1", (call) => (call.probe ? "8.3" : gateway(503)()));
      const err = await t.request("GET", "/nodes").catch((e: unknown) => e);
      expect((err as PveError).status).toBe(503);
      expect(c.on("10.0.0.1", true)).toHaveLength(1);
      expect(t.active().primary).toBe(true);
      expect(c.calls.filter((x) => x.address !== "10.0.0.1")).toHaveLength(0);
    });

    it("never fails over on a 503 from a fallback", async () => {
      const { c, t } = setup();
      c.behaviour.set("10.0.0.1", primaryDown("connect"));
      await t.request("GET", "/nodes");
      expect(t.active().node).toBe("pve2");
      const before = c.calls.length;
      c.behaviour.set("10.0.0.2", (call) => (call.probe ? fail("connect") : gateway(503)()));
      const err = await t.request("GET", "/nodes").catch((e: unknown) => e);
      expect((err as PveError).status).toBe(503);
      expect(c.calls.slice(before)).toEqual([expect.objectContaining({ address: "10.0.0.2", probe: false })]);
      expect(t.active().node).toBe("pve2");
    });

    it("counts a 503 /version of the entered node as failed in the scan and in tryPrimary", async () => {
      const { c, t } = setup();
      c.behaviour.set("10.0.0.1", gateway(503));
      await t.request("GET", "/nodes");
      expect(t.active().node).toBe("pve2");
      await expect(t.tryPrimary()).resolves.toBe(false);
      expect(t.active().node).toBe("pve2");

      // Every node down, then after the cooldown the entered node answers 503 to its probe: not picked.
      for (const a of ["10.0.0.2", "10.0.0.3"]) c.behaviour.set(a, () => fail("connect"));
      await t.request("GET", "/nodes").catch(() => {});
      c.advance(DOWN_COOLDOWN_MS);
      const err = await t.request("GET", "/nodes").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PveError);
      expect(t.active().primary).toBe(false);
    });
  });
});
