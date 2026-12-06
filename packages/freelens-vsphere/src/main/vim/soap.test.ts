import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { faultXml, fixture, startServer, xmlReply } from "../../../test/vim-server";
import { createSoapTransport, negotiateApiVersion, VimFault } from "./soap";

import type { TestServer } from "../../../test/vim-server";

let srv: TestServer;

beforeAll(async () => {
  srv = await startServer();
});

afterAll(async () => {
  await srv.close();
});

beforeEach(() => srv.resetCalls());

const base = () => ({ address: "localhost", port: srv.port, apiVersion: "8.0.3.0", ca: [srv.caPem] });

const rejection = async (p: Promise<unknown>): Promise<Error> =>
  p.then(
    () => {
      throw new Error("expected rejection");
    },
    (e: Error) => e,
  );

describe("createSoapTransport", () => {
  it("POST /sdk avec enveloppe, en-tetes et premier enfant de Body", async () => {
    let seen: { url?: string; method?: string; ct?: string; action?: string } = {};
    srv.setHandler((req, res) => {
      seen = {
        url: req.url,
        method: req.method,
        ct: String(req.headers["content-type"]),
        action: String(req.headers.soapaction),
      };
      xmlReply(res, 200, fixture("CurrentTime.xml"));
    });
    const t = createSoapTransport(base());
    const node = await t.call(`<CurrentTime><_this type="ServiceInstance">ServiceInstance</_this></CurrentTime>`);
    expect(node.name).toBe("CurrentTimeResponse");
    expect(node.children[0].text).toBe("2026-12-06T12:51:22.888491Z");
    expect(seen).toEqual({
      url: "/sdk",
      method: "POST",
      ct: "text/xml; charset=utf-8",
      action: "urn:vim25/8.0.3.0",
    });
    const body = srv.bodies[0];
    expect(body).toContain('xmlns:vim="urn:vim25"');
    expect(body).toContain('xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"');
    expect(body).toContain("<soapenv:Body><CurrentTime>");
  });

  it("garde le cookie de session et le renvoie, clearCookie l oublie", async () => {
    const cookies: (string | undefined)[] = [];
    srv.setHandler((req, res) => {
      cookies.push(req.headers.cookie);
      xmlReply(res, 200, fixture("CurrentTime.xml"), {
        "set-cookie": 'vmware_soap_session="abc123"; Path=/; HttpOnly; Secure;',
      });
    });
    const t = createSoapTransport(base());
    await t.call("<CurrentTime/>");
    await t.call("<CurrentTime/>");
    t.clearCookie();
    await t.call("<CurrentTime/>");
    expect(cookies).toEqual([undefined, 'vmware_soap_session="abc123"', undefined]);
  });

  it("faute InvalidLogin en VimFault, sans faultstring brute anglaise", async () => {
    srv.setHandler((_req, res) => xmlReply(res, 500, fixture("Login-InvalidLogin.xml")));
    const err = await rejection(createSoapTransport(base()).call("<Login/>"));
    expect(err).toBeInstanceOf(VimFault);
    expect((err as VimFault).fault).toBe("InvalidLogin");
    expect(err.message).toBe("identifiants refuses");
  });

  it("faute NotAuthenticated", async () => {
    srv.setHandler((_req, res) => xmlReply(res, 500, fixture("NotAuthenticated.xml")));
    const err = (await rejection(createSoapTransport(base()).call("<X/>"))) as VimFault;
    expect(err.fault).toBe("NotAuthenticated");
    expect(err.privilegeId).toBeUndefined();
  });

  it("xsi:type prefixe (vim25:NotAuthenticated, vim25:InvalidLogin) reconnu", async () => {
    for (const type of ["NotAuthenticated", "InvalidLogin"]) {
      srv.setHandler((_req, res) =>
        xmlReply(res, 500, faultXml(type, "x").replace(`xsi:type="${type}"`, `xsi:type="vim25:${type}"`)),
      );
      const err = (await rejection(createSoapTransport(base()).call("<X/>"))) as VimFault;
      expect(err.fault).toBe(type);
    }
  });

  it("faute NoPermission avec privilegeId", async () => {
    srv.setHandler((_req, res) =>
      xmlReply(
        res,
        500,
        faultXml(
          "NoPermission",
          "Permission to perform this operation was denied.",
          `<object type="VirtualMachine">vm-42</object><privilegeId>VirtualMachine.Interact.PowerOn</privilegeId>`,
        ),
      ),
    );
    const err = (await rejection(createSoapTransport(base()).call("<X/>"))) as VimFault;
    expect(err.fault).toBe("NoPermission");
    expect(err.privilegeId).toBe("VirtualMachine.Interact.PowerOn");
    expect(err.message).toBe("droit manquant VirtualMachine.Interact.PowerOn");
  });

  it("faute inconnue: type et texte nettoye", async () => {
    srv.setHandler((_req, res) => xmlReply(res, 500, faultXml("InvalidState", "The operation is not allowed")));
    const err = (await rejection(createSoapTransport(base()).call("<X/>"))) as VimFault;
    expect(err.fault).toBe("InvalidState");
    expect(err.message).toBe("faute vCenter InvalidState: The operation is not allowed");
  });

  it("HTTP 500 sans faute et reponse non XML", async () => {
    srv.setHandler((_req, res) => xmlReply(res, 500, "oops"));
    expect((await rejection(createSoapTransport(base()).call("<X/>"))).message).toBe("HTTP 500");
    srv.setHandler((_req, res) => xmlReply(res, 200, "<html>"));
    expect((await rejection(createSoapTransport(base()).call("<X/>"))).message).toBe("reponse invalide");
  });

  it("certificat non fiable refuse sans requete HTTP", async () => {
    srv.setHandler((_req, res) => xmlReply(res, 200, fixture("CurrentTime.xml")));
    const { ca: _ca, ...o } = base();
    const err = await rejection(createSoapTransport(o).call("<X/>"));
    expect(err.message).toMatch(/^connexion impossible/);
    expect(srv.calls()).toBe(0);
  });

  it("extraCa rend la VMCA fiable", async () => {
    srv.setHandler((_req, res) => xmlReply(res, 200, fixture("CurrentTime.xml")));
    const { ca: _ca, ...o } = base();
    const node = await createSoapTransport({ ...o, extraCa: srv.caPem }).call("<X/>");
    expect(node.name).toBe("CurrentTimeResponse");
  });

  it("nom verifie: IP contre SAN DNS refuse", async () => {
    srv.setHandler((_req, res) => xmlReply(res, 200, fixture("CurrentTime.xml")));
    await expect(createSoapTransport({ ...base(), address: "127.0.0.1" }).call("<X/>")).rejects.toThrow(
      /connexion impossible/,
    );
    expect(srv.calls()).toBe(0);
  });

  it("empreinte epinglee acceptee sans CA", async () => {
    srv.setHandler((_req, res) => xmlReply(res, 200, fixture("CurrentTime.xml")));
    const { ca: _ca, ...o } = base();
    const pin = srv.fingerprint.toLowerCase().replaceAll(":", "");
    const node = await createSoapTransport({ ...o, tlsFingerprint: pin }).call("<X/>");
    expect(node.name).toBe("CurrentTimeResponse");
  });

  it("empreinte differente refusee avant toute requete", async () => {
    srv.setHandler((_req, res) => xmlReply(res, 200, fixture("CurrentTime.xml")));
    const bad = srv.fingerprint.replace(/^../, (h) => (h === "AA" ? "BB" : "AA"));
    const err = await rejection(
      createSoapTransport({ ...base(), tlsFingerprint: bad }).call("<Login><password>s3cret</password></Login>"),
    );
    expect(err.message).toContain("certificat change");
    expect(err.message).not.toContain("s3cret");
    await new Promise((r) => setTimeout(r, 100));
    expect(srv.calls()).toBe(0);
  });

  it("empreinte invalide refusee sans repli sur les CA", async () => {
    const err = await rejection(createSoapTransport({ ...base(), tlsFingerprint: "AB:CD" }).call("<X/>"));
    expect(err.message).toBe("empreinte invalide");
    expect(srv.calls()).toBe(0);
  });

  it("version d api invalide refusee", async () => {
    const err = await rejection(createSoapTransport({ ...base(), apiVersion: "8.0\r\nX: y" }).call("<X/>"));
    expect(err.message).toBe("version d api invalide");
    expect(srv.calls()).toBe(0);
  });

  it("timeout", async () => {
    srv.setHandler(() => {});
    const err = await rejection(createSoapTransport({ ...base(), timeoutMs: 150 }).call("<X/>"));
    expect(err.message).toBe("timeout apres 150 ms");
  });

  it("timeout par appel prioritaire", async () => {
    srv.setHandler(() => {});
    const err = await rejection(createSoapTransport({ ...base(), timeoutMs: 5000 }).call("<X/>", { timeoutMs: 120 }));
    expect(err.message).toBe("timeout apres 120 ms");
  });

  it("reponse trop volumineuse", async () => {
    srv.setHandler((_req, res) => xmlReply(res, 200, `<a>${"x".repeat(5000)}</a>`));
    const err = await rejection(createSoapTransport({ ...base(), maxBodyBytes: 1000 }).call("<X/>"));
    expect(err.message).toBe("reponse trop volumineuse");
  });
});

describe("negotiateApiVersion", () => {
  const versions = (v: string) =>
    `<?xml version="1.0" encoding="UTF-8" ?><namespaces version="1.0"><namespace><name>urn:vim25</name><version>${v}</version></namespace></namespaces>`;

  it("8.0.3.0 accepte depuis la fixture reelle", async () => {
    let url = "";
    srv.setHandler((req, res) => {
      url = String(req.url);
      xmlReply(res, 200, fixture("vimServiceVersions.xml"));
    });
    expect(await negotiateApiVersion("localhost", srv.port, { ca: [srv.caPem] })).toBe("8.0.3.0");
    expect(url).toBe("/sdk/vimServiceVersions.xml");
  });

  it("9.0.0.0 accepte", async () => {
    srv.setHandler((_req, res) => xmlReply(res, 200, versions("9.0.0.0")));
    expect(await negotiateApiVersion("localhost", srv.port, { ca: [srv.caPem] })).toBe("9.0.0.0");
  });

  it("7.0.3.0 refuse", async () => {
    srv.setHandler((_req, res) => xmlReply(res, 200, versions("7.0.3.0")));
    await expect(negotiateApiVersion("localhost", srv.port, { ca: [srv.caPem] })).rejects.toThrow(
      "vCenter trop ancien (7.0.3.0), 8.0 minimum",
    );
  });

  it("version absente ou malformee refusee", async () => {
    srv.setHandler((_req, res) => xmlReply(res, 200, versions("8.x")));
    await expect(negotiateApiVersion("localhost", srv.port, { ca: [srv.caPem] })).rejects.toThrow(
      "version vCenter illisible",
    );
  });

  it("epinglage respecte", async () => {
    srv.setHandler((_req, res) => xmlReply(res, 200, versions("8.0.3.0")));
    expect(await negotiateApiVersion("localhost", srv.port, { tlsFingerprint: srv.fingerprint })).toBe("8.0.3.0");
    const bad = srv.fingerprint.replace(/^../, (h) => (h === "AA" ? "BB" : "AA"));
    srv.resetCalls();
    await expect(negotiateApiVersion("localhost", srv.port, { tlsFingerprint: bad })).rejects.toThrow(
      "certificat change",
    );
    expect(srv.calls()).toBe(0);
  });
});
