import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { fixture, makeCa, makeLeaf } from "../../../test/vim-server";
import { parseXml } from "../../common/xml";
import { VimFault } from "./soap";
import { acquireWebmksTicket, openWebmks } from "./webmks";
import type { AddressInfo } from "node:net";

import type { XmlNode } from "../../common/xml";
import type { WebmksTicket } from "./webmks";

const TICKET = "811d3474ed258990addf55c4cd188c47";

const body = (xml: string): XmlNode => {
  const resp = parseXml(xml).children.find((c) => c.name === "Body")?.children[0];
  if (!resp) throw new Error("reponse absente");
  return resp;
};

const reply = (fields: Record<string, string | undefined>): string => {
  const inner = Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `<${k}>${v}</${k}>`)
    .join("");
  return `<?xml version="1.0"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><AcquireTicketResponse xmlns="urn:vim25"><returnval>${inner}</returnval></AcquireTicketResponse></soapenv:Body></soapenv:Envelope>`;
};

const caller = (xml: string | Error) => {
  const bodies: string[] = [];
  return {
    bodies,
    s: {
      call: async (b: string) => {
        bodies.push(b);
        if (xml instanceof Error) throw xml;
        return body(xml);
      },
    },
  };
};

describe("acquireWebmksTicket", () => {
  it("demande un ticket webmks et lit ticket, host, port et sslThumbprint", async () => {
    const { s, bodies } = caller(fixture("AcquireTicket-webmks.xml"));
    const t = await acquireWebmksTicket(s, "vm-14");
    expect(bodies).toEqual([
      `<AcquireTicket><_this type="VirtualMachine">vm-14</_this><ticketType>webmks</ticketType></AcquireTicket>`,
    ]);
    expect(t).toEqual({
      ticket: TICKET,
      host: "10.0.0.49",
      port: 443,
      sslThumbprint: "F0:1F:C8:F3:FC:D2:9F:8C:DA:89:DF:DB:53:4C:6A:EE:BF:D5:8F:38",
    });
  });

  it("refuse une VM qui n est pas un MoRef de VM, sans requete", async () => {
    const { s, bodies } = caller(fixture("AcquireTicket-webmks.xml"));
    await expect(acquireWebmksTicket(s, "host-12")).rejects.toThrow("vm invalide");
    await expect(acquireWebmksTicket(s, "vm-1<")).rejects.toThrow("vm invalide");
    expect(bodies).toEqual([]);
  });

  const ok = { ticket: TICKET, host: "10.0.0.49", port: "443", sslThumbprint: "AA:BB" };
  it.each([
    ["ticket absent", { ...ok, ticket: undefined }],
    ["ticket non hexa", { ...ok, ticket: "811d3474ed258990addf55c4cd188c4Z" }],
    ["ticket trop court", { ...ok, ticket: "811d3474" }],
    ["ticket avec chemin", { ...ok, ticket: "../811d3474ed258990addf55c4cd188c47" }],
    ["host absent", { ...ok, host: undefined }],
    ["host invalide", { ...ok, host: "evil/host" }],
    ["host avec port", { ...ok, host: "10.0.0.49:8443" }],
    ["port absent", { ...ok, port: undefined }],
    ["port nul", { ...ok, port: "0" }],
    ["port trop grand", { ...ok, port: "65536" }],
    ["port non entier", { ...ok, port: "44.3" }],
  ])("%s -> ticket console invalide", async (_name, fields) => {
    const { s } = caller(reply(fields));
    await expect(acquireWebmksTicket(s, "vm-14")).rejects.toThrow("ticket console invalide");
  });

  it("propage une faute vCenter", async () => {
    const { s } = caller(new VimFault("NoPermission", "droit manquant"));
    await expect(acquireWebmksTicket(s, "vm-14")).rejects.toBeInstanceOf(VimFault);
  });
});

describe("openWebmks", () => {
  let dir: string;
  let vmca: { cert: string; key: string };
  let cert: { cert: string; key: string };
  let sha1: string;
  let server: https.Server;
  let wss: WebSocketServer;
  let port: number;
  let requests: { url?: string; protocol?: string }[] = [];
  let big = false;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "webmks-test-"));
    // Like the lab: the ESXi leaf is issued by the VMCA, for a name that is not the address connected to.
    vmca = makeCa(dir, "Test VMCA");
    cert = makeLeaf(dir, vmca);
    sha1 = new X509Certificate(cert.cert).fingerprint;
    server = https.createServer({ cert: cert.cert, key: cert.key }, (req, res) => {
      requests.push({ url: req.url });
      res.writeHead(404);
      res.end();
    });
    wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (req, socket, head) => {
      requests.push({ url: req.url, protocol: String(req.headers["sec-websocket-protocol"] ?? "") });
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.send(Buffer.from("RFB 003.008\n"));
        // Measured on the lab: a full framebuffer update is one message of about 4 MB.
        if (big) ws.send(Buffer.alloc(5 * 1024 * 1024, 7));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    requests = [];
    big = false;
  });

  const ticket = (over: Partial<WebmksTicket> = {}): WebmksTicket => ({
    ticket: TICKET,
    host: "127.0.0.1",
    port,
    sslThumbprint: "00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33",
    ...over,
  });

  const firstMessage = (ws: import("ws").WebSocket) =>
    new Promise<string>((resolve) => ws.once("message", (d: Buffer) => resolve(d.toString("latin1"))));

  it("accepte la chaine de la CA du vCenter (extraCa), sans verification de nom", async () => {
    const ws = await openWebmks(ticket(), { ca: [], extraCa: vmca.cert });
    try {
      expect(ws.protocol).toBe("binary");
      expect(await firstMessage(ws)).toBe("RFB 003.008\n");
      expect(requests).toEqual([{ url: `/ticket/${TICKET}`, protocol: "binary" }]);
    } finally {
      ws.close();
    }
  });

  it("refuse un certificat d une CA systeme pour un autre nom, avec une mauvaise empreinte", async () => {
    // The leaf is valid for localhost only; the connection goes to 127.0.0.1.
    await expect(openWebmks(ticket(), { ca: [vmca.cert] })).rejects.toThrow("certificat ESXi non reconnu");
    expect(requests).toEqual([]);
  });

  it("accepte un certificat d une CA systeme quand le nom correspond", async () => {
    const ws = await openWebmks(ticket({ host: "localhost" }), { ca: [vmca.cert] });
    try {
      expect(ws.protocol).toBe("binary");
      expect(requests).toEqual([{ url: `/ticket/${TICKET}`, protocol: "binary" }]);
    } finally {
      ws.close();
    }
  });

  it("refuse une chaine de la CA du vCenter quand l extraCa est une autre autorite", async () => {
    const other = makeCa(dir, "Other CA");
    await expect(openWebmks(ticket(), { ca: [], extraCa: other.cert })).rejects.toThrow("certificat ESXi non reconnu");
    expect(requests).toEqual([]);
  });

  it("accepte un certificat auto-signe dont le SHA-1 egale sslThumbprint", async () => {
    const self = makeCa(dir, "Self ESXi");
    const srv = https.createServer({ cert: self.cert, key: self.key });
    const w = new WebSocketServer({ noServer: true });
    srv.on("upgrade", (req, socket, head) => w.handleUpgrade(req, socket, head, () => {}));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const p = (srv.address() as AddressInfo).port;
    try {
      await expect(openWebmks(ticket({ port: p }), { ca: [] })).rejects.toThrow("certificat ESXi non reconnu");
      const ws = await openWebmks(ticket({ port: p, sslThumbprint: new X509Certificate(self.cert).fingerprint }), {
        ca: [],
      });
      ws.close();
    } finally {
      for (const c of w.clients) c.terminate();
      w.close();
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("recoit un message de 5 Mo (mise a jour complete de l ecran)", async () => {
    big = true;
    const ws = await openWebmks(ticket(), { ca: [], extraCa: vmca.cert });
    try {
      const sizes = await new Promise<number[]>((resolve, reject) => {
        const got: number[] = [];
        ws.on("message", (d: Buffer) => {
          got.push(d.length);
          if (got.length === 2) resolve(got);
        });
        ws.on("close", (code: number) => reject(new Error(`ferme ${code}`)));
      });
      expect(sizes).toEqual([12, 5 * 1024 * 1024]);
    } finally {
      ws.close();
    }
  });

  it("accepte sans CA quand le SHA-1 du certificat egale sslThumbprint (sans casse)", async () => {
    const ws = await openWebmks(ticket({ sslThumbprint: sha1.toLowerCase() }), { ca: [] });
    try {
      expect(ws.protocol).toBe("binary");
      expect(requests).toEqual([{ url: `/ticket/${TICKET}`, protocol: "binary" }]);
    } finally {
      ws.close();
    }
  });

  it("refuse ni CA ni empreinte, sans aucune requete HTTP", async () => {
    await expect(openWebmks(ticket(), { ca: [] })).rejects.toThrow("certificat ESXi non reconnu");
    await expect(openWebmks(ticket({ sslThumbprint: "" }), { ca: [] })).rejects.toThrow("certificat ESXi non reconnu");
    expect(requests).toEqual([]);
  });

  it("ignore l epinglage SHA-256 du vCenter pour l ESXi", async () => {
    const fp256 = new X509Certificate(cert.cert).fingerprint256;
    await expect(openWebmks(ticket(), { ca: [], tlsFingerprint: fp256 })).rejects.toThrow(
      "certificat ESXi non reconnu",
    );
    expect(requests).toEqual([]);
  });

  it("port ferme -> ESXi injoignable", async () => {
    const tmp = net.createServer();
    await new Promise<void>((r) => tmp.listen(0, "127.0.0.1", r));
    const closed = (tmp.address() as AddressInfo).port;
    await new Promise<void>((r) => tmp.close(() => r()));
    await expect(openWebmks(ticket({ port: closed }), { ca: [] })).rejects.toThrow(
      `ESXi injoignable (127.0.0.1:${closed})`,
    );
  });

  it("serveur muet -> ESXi injoignable apres le delai", async () => {
    const sockets: net.Socket[] = [];
    const mute = net.createServer((sock) => {
      sockets.push(sock);
    });
    await new Promise<void>((r) => mute.listen(0, "127.0.0.1", r));
    const p = (mute.address() as AddressInfo).port;
    try {
      await expect(openWebmks(ticket({ port: p }), { ca: [] }, 150)).rejects.toThrow(
        `ESXi injoignable (127.0.0.1:${p})`,
      );
    } finally {
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((r) => mute.close(() => r()));
    }
  });

  it("refuse un ticket invalide sans connexion", async () => {
    await expect(openWebmks(ticket({ ticket: "../x" }), { ca: [] })).rejects.toThrow("ticket console invalide");
    expect(requests).toEqual([]);
  });
});
