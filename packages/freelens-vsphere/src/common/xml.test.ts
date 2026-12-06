import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { child, children, parseXml, text, xmlEscape } from "./xml";

const fixture = (name: string): string => readFileSync(new URL(`../../test/fixtures/${name}`, import.meta.url), "utf8");

describe("xmlEscape", () => {
  it("echappe les cinq caracteres speciaux", () => {
    expect(xmlEscape(`p&ss<"w'>d!\\é`)).toBe("p&amp;ss&lt;&quot;w&apos;&gt;d!\\é");
  });

  it("aller-retour via parseXml sur un mot de passe difficile", () => {
    for (const pw of [`p&ss<"w'>d!\\é`, "&amp;", "]]>", "a\r\nb\t", "😀 &#x41;", "<![CDATA[x]]>"]) {
      const root = parseXml(`<a>${xmlEscape(pw)}</a>`);
      expect(root.text).toBe(pw);
    }
  });

  it("aller-retour dans une valeur d attribut", () => {
    const pw = `"'&<>\n\t`;
    expect(parseXml(`<a k="${xmlEscape(pw)}"/>`).attrs.k).toBe(pw);
    expect(parseXml(`<a k='${xmlEscape(pw)}'/>`).attrs.k).toBe(pw);
  });

  it("refuse les caracteres interdits en XML 1.0", () => {
    for (const bad of [
      "\u0000",
      "\u0008",
      "\u000b",
      "\u000c",
      "\u000e",
      "\u001f",
      "\ud800",
      "\udc00",
      "a\ud83d",
      "￾",
      "￿",
    ]) {
      expect(() => xmlEscape(`x${bad}y`)).toThrow("caractere interdit");
    }
  });

  it("ne repete pas le contenu dans l erreur", () => {
    expect(() => xmlEscape("secret\u0000")).toThrow(/^caractere interdit$/);
  });

  it("accepte tab, LF, CR et les paires de substitution valides", () => {
    expect(xmlEscape("😀")).toBe("😀");
    expect(xmlEscape("\r")).toBe("&#13;");
  });

  it("echappe tab et LF en references numeriques (sures en attribut)", () => {
    expect(xmlEscape("a\tb\nc")).toBe("a&#9;b&#10;c");
    expect(parseXml(`<a k="${xmlEscape("x\ty\nz")}"/>`).attrs.k).toBe("x\ty\nz");
  });
});

describe("parseXml", () => {
  it("parse AcquireCloneTicketResponse dans une enveloppe SOAP", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<soapenv:Body>
<AcquireCloneTicketResponse xmlns="urn:vim25"><returnval>cst-VCT-52a1-b7</returnval></AcquireCloneTicketResponse>
</soapenv:Body>
</soapenv:Envelope>`;
    const root = parseXml(xml);
    expect(root.name).toBe("Envelope");
    expect(Object.keys(root.attrs)).toEqual([]);
    const resp = child(child(root, "Body")!, "AcquireCloneTicketResponse")!;
    expect(text(resp, "returnval")).toBe("cst-VCT-52a1-b7");
  });

  it("xsi:type devient xsiType", () => {
    const n = parseXml(`<val xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xsd:int">35</val>`);
    expect(n.attrs.xsiType).toBe("xsd:int");
    expect(n.attrs.type).toBeUndefined();
    expect(n.text).toBe("35");
  });

  it("type et xsi:type coexistent", () => {
    const n = parseXml(`<val type="Folder" xsi:type="ManagedObjectReference">group-d1</val>`);
    expect(n.attrs).toEqual({ type: "Folder", xsiType: "ManagedObjectReference" });
  });

  it("type seul", () => {
    expect(parseXml(`<obj type="VirtualMachine">vm-14</obj>`).attrs.type).toBe("VirtualMachine");
  });

  it("entites nommees et numeriques", () => {
    const n = parseXml(`<a>&lt;&gt;&amp;&quot;&apos;&#65;&#x42;&#x1F600;</a>`);
    expect(n.text).toBe(`<>&"'AB😀`);
  });

  it("refuse entite inconnue ou numerique invalide", () => {
    expect(() => parseXml(`<a>&foo;</a>`)).toThrow("xml invalide");
    expect(() => parseXml(`<a>&#0;</a>`)).toThrow("xml invalide");
    expect(() => parseXml(`<a>&#xD800;</a>`)).toThrow("xml invalide");
    expect(() => parseXml(`<a>&#x110000;</a>`)).toThrow("xml invalide");
    expect(() => parseXml(`<a>&#;</a>`)).toThrow("xml invalide");
    expect(() => parseXml(`<a>&amp</a>`)).toThrow("xml invalide");
  });

  it("CDATA et commentaires", () => {
    const n = parseXml(`<?xml version="1.0"?><!-- c --><a>x<!-- y --><![CDATA[<&>]]>z</a><!-- fin -->`);
    expect(n.text).toBe("x<&>z");
  });

  it("auto-fermants et guillemets simples", () => {
    const n = parseXml(`<a><b k='v"1'/><c k = "w" /></a>`);
    expect(children(n, "b")).toHaveLength(1);
    expect(child(n, "b")!.attrs.k).toBe(`v"1`);
    expect(child(n, "c")!.attrs.k).toBe("w");
  });

  it("espaces entre elements : pas d enfant, texte conserve non trime", () => {
    const n = parseXml(`<a>\n  <b>1</b>\n  <b> 2 </b>\n</a>`);
    expect(n.children).toHaveLength(2);
    expect(children(n, "b").map((c) => c.text)).toEqual(["1", " 2 "]);
  });

  it("supprime les prefixes et les declarations xmlns", () => {
    const n = parseXml(`<s:a xmlns:s="u" xmlns="v" s:k="1"><s:b/></s:a>`);
    expect(n.name).toBe("a");
    expect(n.attrs).toEqual({ k: "1" });
    expect(child(n, "b")).toBeDefined();
  });

  it("helpers : absent donne undefined", () => {
    const n = parseXml(`<a><b>1</b></a>`);
    expect(child(n, "z")).toBeUndefined();
    expect(text(n, "z")).toBeUndefined();
    expect(text(n, "b")).toBe("1");
  });

  it("refuse DOCTYPE sans traiter d entite", () => {
    expect(() => parseXml(`<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a>&x;</a>`)).toThrow(
      "doctype refuse",
    );
    expect(() => parseXml(`<?xml version="1.0"?><!doctype a><a/>`)).toThrow("doctype refuse");
  });

  it("refuse xml tronque ou mal forme", () => {
    for (const bad of [
      "",
      "   ",
      "<a>",
      "<a><b></a>",
      "<a></b>",
      "<a",
      `<a k="v`,
      "<a k=v/>",
      `<a k="1" k="2"/>`,
      `<a k="<"/>`,
      "<a><!-- x </a>",
      "<a><![CDATA[x</a>",
      "<a/><b/>",
      "<a/>texte",
      "texte<a/>",
      "</a>",
      "<a><![FOO[x]]></a>",
      "<1a/>",
      "<a><?pi</a>",
      "<a/><!-- x",
    ]) {
      expect(() => parseXml(bad), bad).toThrow(/^xml invalide$/);
    }
  });

  it("refuse une imbrication trop profonde", () => {
    expect(() => parseXml("<a>".repeat(5000) + "</a>".repeat(5000))).toThrow("xml trop profond");
  });

  it("refuse plus de 32 Mio", () => {
    expect(() => parseXml(`<a>${"x".repeat(32 * 1024 * 1024)}</a>`)).toThrow("xml trop grand");
  });

  it("n echoue pas sur __proto__ en nom d attribut", () => {
    const n = parseXml(`<a __proto__="x"/>`);
    expect(n.attrs.__proto__).toBe("x");
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it("fixture : faute InvalidLogin", () => {
    const root = parseXml(fixture("Login-InvalidLogin.xml"));
    const fault = child(child(root, "Body")!, "Fault")!;
    expect(text(fault, "faultcode")).toBe("ServerFaultCode");
    expect(child(child(fault, "detail")!, "InvalidLoginFault")!.attrs.xsiType).toBe("InvalidLogin");
  });

  it("fixture : inventaire", () => {
    const root = parseXml(fixture("RetrievePropertiesEx-inventory.xml"));
    const resp = child(child(root, "Body")!, "RetrievePropertiesExResponse")!;
    const objs = children(child(resp, "returnval")!, "objects");
    expect(objs.length).toBeGreaterThan(3);
    const first = objs[0];
    expect(child(first, "obj")!.attrs.type).toBe("Datacenter");
    expect(text(first, "obj")).toBe("datacenter-3");
    const parent = children(first, "propSet")[1];
    expect(text(parent, "name")).toBe("parent");
    expect(child(parent, "val")!.attrs).toEqual({ type: "Folder", xsiType: "ManagedObjectReference" });
  });

  it("fixture : vimServiceVersions sans enveloppe", () => {
    const root = parseXml(fixture("vimServiceVersions.xml"));
    expect(root.name).toBe("namespaces");
    expect(text(child(root, "namespace")!, "name")).toBe("urn:vim25");
    expect(text(child(root, "namespace")!, "version")).toBe("8.0.3.0");
  });
});
