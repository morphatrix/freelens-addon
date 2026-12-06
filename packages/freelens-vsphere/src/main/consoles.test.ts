import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { fixture } from "../../test/vim-server";
import { IPC } from "../common/types";
import { parseXml } from "../common/xml";
import { ConsoleManager } from "./consoles";

import type { WebSocket } from "ws";

import type { ConsoleOwner, ConsoleSession } from "./consoles";
import type { TlsOptions } from "./vim/tls";
import type { WebmksTicket } from "./vim/webmks";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const TICKET = "811d3474ed258990addf55c4cd188c47";

class FakeWs extends EventEmitter {
  readyState = 1;
  sent: Uint8Array[] = [];
  closed = 0;
  send(d: Uint8Array) {
    this.sent.push(d);
  }
  close() {
    this.closed++;
    this.readyState = 3;
  }
}

class FakeOwner extends EventEmitter implements ConsoleOwner {}

const ticketBody = () => {
  const resp = parseXml(fixture("AcquireTicket-webmks.xml")).children.find((c) => c.name === "Body")?.children[0];
  if (!resp) throw new Error("reponse absente");
  return resp;
};

function setup(over: { blocked?: boolean; open?: () => Promise<FakeWs>; hosts?: string[] } = {}) {
  const sockets: FakeWs[] = [];
  const bodies: string[] = [];
  const opened: { t: WebmksTicket; tls: TlsOptions }[] = [];
  const hosts = over.hosts ?? ["h1", "h2"];
  const session: ConsoleSession = {
    loginBlocked: over.blocked ?? false,
    call: async (b: string) => {
      bodies.push(b);
      return ticketBody();
    },
  };
  const emit = vi.fn();
  const mgr = new ConsoleManager({
    session: (id) => (hosts.includes(id) ? session : undefined),
    tls: (id) => (hosts.includes(id) ? { extraCa: `ca-${id}` } : undefined),
    emit,
    firstFrameTimeoutMs: 0,
    open: (t, tls) => {
      opened.push({ t, tls });
      if (over.open) return over.open() as unknown as Promise<WebSocket>;
      const ws = new FakeWs();
      sockets.push(ws);
      return Promise.resolve(ws as unknown as WebSocket);
    },
  });
  const ends = () => emit.mock.calls.filter((c) => c[0] === IPC.evConsoleEnd);
  return { mgr, sockets, bodies, opened, emit, session, ends };
}

describe("ConsoleManager", () => {
  it("demande un ticket, ouvre le WebSocket et relaie les trames dans les deux sens", async () => {
    const s = setup();
    await s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
    expect(s.bodies).toEqual([
      `<AcquireTicket><_this type="VirtualMachine">vm-14</_this><ticketType>webmks</ticketType></AcquireTicket>`,
    ]);
    expect(s.opened).toEqual([
      {
        t: {
          ticket: TICKET,
          host: "10.0.0.49",
          port: 443,
          sslThumbprint: "F0:1F:C8:F3:FC:D2:9F:8C:DA:89:DF:DB:53:4C:6A:EE:BF:D5:8F:38",
        },
        tls: { extraCa: "ca-h1" },
      },
    ]);
    const ws = s.sockets[0]!;
    ws.emit("message", Buffer.from("RFB 003.008\n"));
    expect(s.emit).toHaveBeenCalledWith(IPC.evConsoleBinary, A, new Uint8Array(Buffer.from("RFB 003.008\n")));
    const out = new Uint8Array([1, 2, 3]);
    s.mgr.send(A, out);
    expect(ws.sent).toEqual([out]);
  });

  it("une session avec sink envoie trames et fin au sink seulement", async () => {
    const s = setup();
    const sink = vi.fn();
    await s.mgr.start(new FakeOwner(), A, "h1", "vm-14", sink);
    await s.mgr.start(new FakeOwner(), B, "h1", "vm-15");
    s.sockets[0]!.emit("message", Buffer.from("x"));
    s.sockets[1]!.emit("message", Buffer.from("y"));
    expect(sink).toHaveBeenCalledWith(IPC.evConsoleBinary, A, new Uint8Array([120]));
    expect(s.emit).toHaveBeenCalledTimes(1);
    expect(s.emit).toHaveBeenCalledWith(IPC.evConsoleBinary, B, new Uint8Array([121]));
    s.sockets[0]!.emit("close", 1006);
    expect(sink).toHaveBeenLastCalledWith(IPC.evConsoleEnd, A, null);
    expect(s.ends()).toEqual([]);
  });

  it("send et stop venant d un autre webContents que le proprietaire sont ignores", async () => {
    const s = setup();
    const own = new FakeOwner();
    const other = new FakeOwner();
    await s.mgr.start(own, A, "h1", "vm-14");
    const ws = s.sockets[0]!;
    s.mgr.send(A, new Uint8Array([1]), other);
    expect(ws.sent).toEqual([]);
    s.mgr.stop(A, other);
    expect(ws.closed).toBe(0);
    s.mgr.send(A, new Uint8Array([2]), own);
    expect(ws.sent).toEqual([new Uint8Array([2])]);
    s.mgr.stop(A, own);
    expect(ws.closed).toBe(1);
  });

  it("stop d un autre webContents n annule pas une ouverture en cours", async () => {
    let resolve!: (ws: FakeWs) => void;
    const s = setup({ open: () => new Promise<FakeWs>((r) => (resolve = r)) });
    const own = new FakeOwner();
    const p = s.mgr.start(own, A, "h1", "vm-14");
    await vi.waitFor(() => expect(s.opened).toHaveLength(1));
    s.mgr.stop(A, new FakeOwner());
    const ws = new FakeWs();
    resolve(ws);
    await p;
    expect(ws.closed).toBe(0);
  });

  it("n emet jamais le ticket", async () => {
    const s = setup();
    await s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
    s.sockets[0]!.emit("close", 1000);
    expect(JSON.stringify(s.emit.mock.calls)).not.toContain(TICKET);
  });

  it("refuse une trame de plus de 1 Mio, ou qui n est pas binaire", async () => {
    const s = setup();
    await s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
    expect(() => s.mgr.send(A, new Uint8Array(1024 * 1024 + 1))).toThrow("trame trop grande");
    expect(() => s.mgr.send(A, "x" as unknown as Uint8Array)).toThrow("trame invalide");
    expect(() => s.mgr.send(A, [1, 2] as unknown as Uint8Array)).toThrow("trame invalide");
    s.mgr.send(A, new Uint8Array(1024 * 1024));
    expect(s.sockets[0]!.sent).toHaveLength(1);
  });

  it("valide session, hote et VM avant toute requete", async () => {
    const s = setup();
    const o = new FakeOwner();
    await expect(s.mgr.start(o, "pas-un-uuid", "h1", "vm-14")).rejects.toThrow("identifiant de session invalide");
    await expect(s.mgr.start(o, "AAAAAAAA-1111-4111-8111-111111111111", "h1", "vm-14")).rejects.toThrow(
      "identifiant de session invalide",
    );
    await expect(s.mgr.start(o, A, "inconnu", "vm-14")).rejects.toThrow("hote inconnu");
    await expect(s.mgr.start(o, A, "h1", "host-12")).rejects.toThrow("vm invalide");
    await expect(s.mgr.start(o, A, "h1", "vm-1<")).rejects.toThrow("vm invalide");
    expect(s.bodies).toEqual([]);
    expect(o.listenerCount("destroyed")).toBe(0);
  });

  it("refuse un identifiant deja utilise", async () => {
    const s = setup();
    await s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
    await expect(s.mgr.start(new FakeOwner(), A, "h1", "vm-15")).rejects.toThrow("identifiant de session deja utilise");
  });

  it("hote bloque: connexion bloquee, sans AcquireTicket", async () => {
    const s = setup({ blocked: true });
    await expect(s.mgr.start(new FakeOwner(), A, "h1", "vm-14")).rejects.toThrow("connexion bloquee");
    expect(s.bodies).toEqual([]);
    expect(s.opened).toEqual([]);
  });

  it("stop pendant l ouverture ferme le WebSocket des son ouverture et n emet rien", async () => {
    let resolve!: (ws: FakeWs) => void;
    const s = setup({ open: () => new Promise<FakeWs>((r) => (resolve = r)) });
    const p = s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
    await vi.waitFor(() => expect(s.opened).toHaveLength(1));
    s.mgr.stop(A);
    const ws = new FakeWs();
    resolve(ws);
    await expect(p).rejects.toThrow("session arretee");
    expect(ws.closed).toBe(1);
    ws.emit("message", Buffer.from("x"));
    ws.emit("close", 1000);
    expect(s.emit).not.toHaveBeenCalled();
  });

  it("stop d une session ouverte ferme sans rien emettre", async () => {
    const s = setup();
    await s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
    s.mgr.stop(A);
    expect(s.sockets[0]!.closed).toBe(1);
    s.sockets[0]!.emit("close", 1000);
    expect(s.emit).not.toHaveBeenCalled();
    s.mgr.send(A, new Uint8Array([1]));
    expect(s.sockets[0]!.sent).toEqual([]);
  });

  it("fermeture distante -> evConsoleEnd(id, null)", async () => {
    const s = setup();
    await s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
    s.sockets[0]!.emit("close", 1006);
    expect(s.ends()).toEqual([[IPC.evConsoleEnd, A, null]]);
  });

  it("erreur du WebSocket -> evConsoleEnd avec le message, une seule fois", async () => {
    const s = setup();
    await s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
    s.sockets[0]!.emit("error", new Error("ECONNRESET"));
    s.sockets[0]!.emit("close", 1006);
    expect(s.ends()).toEqual([[IPC.evConsoleEnd, A, "ECONNRESET"]]);
  });

  it("stopHost ferme les sessions de l hote et emet la raison", async () => {
    const s = setup();
    await s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
    await s.mgr.start(new FakeOwner(), B, "h2", "vm-14");
    s.mgr.stopHost("h1", "hote supprime ou modifie");
    expect(s.sockets[0]!.closed).toBe(1);
    expect(s.sockets[1]!.closed).toBe(0);
    expect(s.ends()).toEqual([[IPC.evConsoleEnd, A, "hote supprime ou modifie"]]);
  });

  it("stopHost pendant l ouverture: start echoue avec la raison", async () => {
    let resolve!: (ws: FakeWs) => void;
    const s = setup({ open: () => new Promise<FakeWs>((r) => (resolve = r)) });
    const p = s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
    await vi.waitFor(() => expect(s.opened).toHaveLength(1));
    s.mgr.stopHost("h1", "hote supprime ou modifie");
    const ws = new FakeWs();
    resolve(ws);
    await expect(p).rejects.toThrow("hote supprime ou modifie");
    expect(ws.closed).toBe(1);
  });

  it("stopAll ferme tout et emet la raison", async () => {
    const s = setup();
    await s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
    await s.mgr.start(new FakeOwner(), B, "h2", "vm-15");
    s.mgr.stopAll("extension desactivee");
    expect(s.sockets.map((w) => w.closed)).toEqual([1, 1]);
    expect(s.ends()).toEqual([
      [IPC.evConsoleEnd, A, "extension desactivee"],
      [IPC.evConsoleEnd, B, "extension desactivee"],
    ]);
  });

  it("owner detruit ou recharge -> ses sessions fermees, sans emission, ecouteurs retires", async () => {
    const s = setup();
    const o1 = new FakeOwner();
    const o2 = new FakeOwner();
    await s.mgr.start(o1, A, "h1", "vm-14");
    await s.mgr.start(o1, B, "h1", "vm-15");
    await s.mgr.start(o2, C, "h1", "vm-16");
    expect(o1.listenerCount("destroyed")).toBe(1);
    o1.emit("destroyed");
    expect(s.sockets.map((w) => w.closed)).toEqual([1, 1, 0]);
    expect(s.emit).not.toHaveBeenCalled();
    expect(o1.listenerCount("destroyed")).toBe(0);
    o2.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(s.sockets[2]!.closed).toBe(1);
    expect(o2.listenerCount("did-start-navigation")).toBe(0);
  });

  it("les ecouteurs de l owner partent avec sa derniere session", async () => {
    const s = setup();
    const o = new FakeOwner();
    await s.mgr.start(o, A, "h1", "vm-14");
    s.sockets[0]!.emit("close", 1000);
    expect(o.listenerCount("destroyed")).toBe(0);
    expect(o.listenerCount("render-process-gone")).toBe(0);
  });

  it("une session existante pour la meme VM est fermee", async () => {
    const s = setup();
    await s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
    await s.mgr.start(new FakeOwner(), B, "h1", "vm-14");
    expect(s.sockets[0]!.closed).toBe(1);
    expect(s.sockets[1]!.closed).toBe(0);
    expect(s.ends()).toEqual([[IPC.evConsoleEnd, A, "console ouverte dans un autre onglet"]]);
    s.mgr.send(B, new Uint8Array([9]));
    expect(s.sockets[1]!.sent).toHaveLength(1);
  });

  it("une ouverture en cours pour la meme VM est annulee", async () => {
    const resolvers: ((ws: FakeWs) => void)[] = [];
    const s = setup({ open: () => new Promise<FakeWs>((r) => resolvers.push(r)) });
    const p1 = s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
    await vi.waitFor(() => expect(s.opened).toHaveLength(1));
    const p2 = s.mgr.start(new FakeOwner(), B, "h1", "vm-14");
    await vi.waitFor(() => expect(s.opened).toHaveLength(2));
    const w1 = new FakeWs();
    const w2 = new FakeWs();
    resolvers[0]!(w1);
    resolvers[1]!(w2);
    await expect(p1).rejects.toThrow("console ouverte dans un autre onglet");
    await p2;
    expect(w1.closed).toBe(1);
    expect(w2.closed).toBe(0);
  });

  it("un nouveau start qui echoue laisse intacte la console qui marche", async () => {
    let fail = false;
    const s = setup();
    const sockets: FakeWs[] = [];
    const mgr = new ConsoleManager({
      session: () => s.session,
      tls: () => ({}),
      emit: s.emit,
      firstFrameTimeoutMs: 0,
      open: () => {
        if (fail) return Promise.reject(new Error("ESXi injoignable (10.0.0.49:443)"));
        const ws = new FakeWs();
        sockets.push(ws);
        return Promise.resolve(ws as unknown as WebSocket);
      },
    });
    await mgr.start(new FakeOwner(), A, "h1", "vm-14");
    fail = true;
    await expect(mgr.start(new FakeOwner(), B, "h1", "vm-14")).rejects.toThrow("ESXi injoignable");
    expect(sockets[0]!.closed).toBe(0);
    expect(s.ends()).toEqual([]);
    mgr.send(A, new Uint8Array([7]));
    expect(sockets[0]!.sent).toHaveLength(1);
  });

  it("la console existante reste ouverte tant que la nouvelle n est pas ouverte", async () => {
    let resolve!: (ws: FakeWs) => void;
    let first = true;
    const s = setup({
      open: () => {
        if (first) {
          first = false;
          return Promise.resolve(new FakeWs());
        }
        return new Promise<FakeWs>((r) => (resolve = r));
      },
    });
    await s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
    const p = s.mgr.start(new FakeOwner(), B, "h1", "vm-14");
    await vi.waitFor(() => expect(s.opened).toHaveLength(2));
    expect(s.ends()).toEqual([]);
    resolve(new FakeWs());
    await p;
    expect(s.ends()).toEqual([[IPC.evConsoleEnd, A, "console ouverte dans un autre onglet"]]);
  });

  it("ouverture rejetee apres annulation: start echoue avec la raison de l annulation", async () => {
    let reject!: (e: Error) => void;
    const s = setup({ open: () => new Promise<FakeWs>((_r, j) => (reject = j)) });
    const p = s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
    await vi.waitFor(() => expect(s.opened).toHaveLength(1));
    s.mgr.stopHost("h1", "hote supprime ou modifie");
    reject(new Error("ESXi injoignable (10.0.0.49:443)"));
    await expect(p).rejects.toThrow("hote supprime ou modifie");
    const q = s.mgr.start(new FakeOwner(), B, "h1", "vm-14");
    await vi.waitFor(() => expect(s.opened).toHaveLength(2));
    s.mgr.stop(B);
    reject(new Error("ESXi injoignable (10.0.0.49:443)"));
    await expect(q).rejects.toThrow("session arretee");
  });

  it("echec de l ouverture: start echoue, aucune session ne reste", async () => {
    const s = setup({ open: () => Promise.reject(new Error("ESXi injoignable (10.0.0.49:443)")) });
    const o = new FakeOwner();
    await expect(s.mgr.start(o, A, "h1", "vm-14")).rejects.toThrow("ESXi injoignable (10.0.0.49:443)");
    expect(o.listenerCount("destroyed")).toBe(0);
    await expect(s.mgr.start(o, A, "h1", "vm-14")).rejects.toThrow("ESXi injoignable");
  });

  it("stopVm termine les consoles du panneau de la VM avec la raison, pas celles des autres VM", async () => {
    const s = setup();
    await s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
    await s.mgr.start(new FakeOwner(), B, "h1", "vm-15");
    s.mgr.stopVm("h1", "vm-14", "console detachee");
    expect(s.sockets[0]!.closed).toBe(1);
    expect(s.sockets[1]!.closed).toBe(0);
    expect(s.ends()).toEqual([[IPC.evConsoleEnd, A, "console detachee"]]);
  });

  it("stopVm annule un start en cours avec la raison et laisse les sessions a sink propre", async () => {
    const s = setup();
    const sink = vi.fn();
    await s.mgr.start(new FakeOwner(), A, "h1", "vm-14", sink);
    s.mgr.stopVm("h1", "vm-14", "console detachee");
    expect(s.sockets[0]!.closed).toBe(0);
    let resolve!: (ws: FakeWs) => void;
    const t = setup({ open: () => new Promise<FakeWs>((r) => (resolve = r)) });
    const p = t.mgr.start(new FakeOwner(), B, "h1", "vm-14");
    await vi.waitFor(() => expect(t.opened).toHaveLength(1));
    t.mgr.stopVm("h1", "vm-14", "console detachee");
    const ws = new FakeWs();
    resolve(ws);
    await expect(p).rejects.toThrow("console detachee");
    expect(ws.closed).toBe(1);
  });
});

describe("ConsoleManager, silence de l ESXi", () => {
  const frame = (n: number) => Buffer.from([n]);

  function silentSetup(plan: ("silent" | "speak")[]) {
    const sockets: FakeWs[] = [];
    let bodies = 0;
    const session: ConsoleSession = {
      loginBlocked: false,
      call: async () => {
        bodies++;
        return ticketBody();
      },
    };
    const emit = vi.fn();
    const mgr = new ConsoleManager({
      session: () => session,
      tls: () => ({}),
      emit,
      firstFrameTimeoutMs: 5000,
      open: () => {
        const ws = new FakeWs();
        sockets.push(ws);
        const mode = plan[sockets.length - 1] ?? "silent";
        if (mode === "speak") {
          setTimeout(() => {
            ws.emit("message", frame(1));
            ws.emit("message", frame(2));
          }, 10);
        }
        return Promise.resolve(ws as unknown as WebSocket);
      },
    });
    return { mgr, sockets, emit, tickets: () => bodies };
  }

  const binaries = (emit: ReturnType<typeof vi.fn>) =>
    emit.mock.calls.filter((c) => c[0] === IPC.evConsoleBinary).map((c) => [...(c[2] as Uint8Array)]);

  it("premiere trame dans le delai: start aboutit, trames emises dans l ordre dont la premiere", async () => {
    vi.useFakeTimers();
    try {
      const s = silentSetup(["speak"]);
      const p = s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
      await vi.advanceTimersByTimeAsync(10);
      await p;
      expect(s.tickets()).toBe(1);
      expect(binaries(s.emit)).toEqual([[1], [2]]);
      s.sockets[0]!.emit("message", frame(3));
      expect(binaries(s.emit)).toEqual([[1], [2], [3]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("premiere tentative muette puis succes: deux tickets, premier socket ferme", async () => {
    vi.useFakeTimers();
    try {
      const s = silentSetup(["silent", "speak"]);
      const p = s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
      await vi.advanceTimersByTimeAsync(5020);
      await p;
      expect(s.tickets()).toBe(2);
      expect(s.sockets).toHaveLength(2);
      expect(s.sockets[0]!.closed).toBe(1);
      expect(s.sockets[1]!.closed).toBe(0);
      expect(binaries(s.emit)).toEqual([[1], [2]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("deux tentatives muettes: ESXi muet, les deux sockets fermes", async () => {
    vi.useFakeTimers();
    try {
      const s = silentSetup(["silent", "silent"]);
      const p = s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
      const assertion = expect(p).rejects.toThrow("ESXi muet (10.0.0.49:443)");
      await vi.advanceTimersByTimeAsync(10000);
      await assertion;
      expect(s.tickets()).toBe(2);
      expect(s.sockets.map((w) => w.closed)).toEqual([1, 1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stop pendant l attente: socket ferme, start echoue avec la raison de l annulation", async () => {
    vi.useFakeTimers();
    try {
      const s = silentSetup(["silent"]);
      const p = s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
      const assertion = expect(p).rejects.toThrow("session arretee");
      await vi.advanceTimersByTimeAsync(1000);
      s.mgr.stop(A);
      await assertion;
      expect(s.sockets).toHaveLength(1);
      expect(s.sockets[0]!.closed).toBe(1);
      expect(s.tickets()).toBe(1);
      await vi.advanceTimersByTimeAsync(10000);
      expect(s.tickets()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("changement d hote pendant l attente: raison de main", async () => {
    vi.useFakeTimers();
    try {
      const s = silentSetup(["silent"]);
      const p = s.mgr.start(new FakeOwner(), A, "h1", "vm-14");
      const assertion = expect(p).rejects.toThrow("hote supprime ou modifie");
      await vi.advanceTimersByTimeAsync(1000);
      s.mgr.stopHost("h1", "hote supprime ou modifie");
      await assertion;
      expect(s.sockets[0]!.closed).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
