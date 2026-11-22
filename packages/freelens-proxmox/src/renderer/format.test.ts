import { describe, expect, it } from "vitest";
import {
  actionLabel,
  errorMessage,
  formatBytes,
  formatPercent,
  formatTaskType,
  formatUptime,
  stateLabel,
} from "./format";

describe("format", () => {
  it("formatBytes", () => {
    expect(formatBytes(undefined)).toBe("-");
    expect(formatBytes(0)).toBe("0 o");
    expect(formatBytes(512)).toBe("512 o");
    expect(formatBytes(2048)).toBe("2,0 Kio");
    expect(formatBytes(5 * 1024 ** 2)).toBe("5,0 Mio");
    expect(formatBytes(1.5 * 1024 ** 3)).toBe("1,5 Gio");
    expect(formatBytes(3 * 1024 ** 4)).toBe("3,0 Tio");
  });

  it("formatUptime", () => {
    expect(formatUptime(undefined)).toBe("-");
    expect(formatUptime(0)).toBe("-");
    expect(formatUptime(42)).toBe("42 s");
    expect(formatUptime(125)).toBe("2 min");
    expect(formatUptime(3 * 3600 + 120)).toBe("3 h 2 min");
    expect(formatUptime(2 * 86400 + 5 * 3600)).toBe("2 j 5 h");
  });

  it("formatPercent takes a ratio", () => {
    expect(formatPercent(undefined)).toBe("-");
    expect(formatPercent(0.1234)).toBe("12,3 %");
    expect(formatPercent(1)).toBe("100,0 %");
  });

  it("formatTaskType labels known types and keeps unknown ones", () => {
    expect(formatTaskType("qmstart")).toBe("Démarrage VM");
    expect(formatTaskType("vzshutdown")).toBe("Arrêt propre CT");
    expect(formatTaskType("vzdump")).toBe("Sauvegarde");
    expect(formatTaskType("aptupdate")).toBe("Mise à jour APT");
    expect(formatTaskType("srvreload")).toBe("srvreload");
    for (const t of [
      "qmstop",
      "qmreboot",
      "qmsuspend",
      "qmresume",
      "vzstart",
      "vzstop",
      "vzreboot",
      "vzsuspend",
      "vzresume",
      "qmshutdown",
    ]) {
      expect(formatTaskType(t)).not.toBe(t);
    }
  });

  it("stateLabel", () => {
    expect(stateLabel("running")).toBe("En marche");
    expect(stateLabel("stopped")).toBe("Arrêtée");
    expect(stateLabel("paused")).toBe("Suspendue");
    expect(stateLabel("suspended")).toBe("Suspendue");
    expect(stateLabel("online")).toBe("En ligne");
    expect(stateLabel("available")).toBe("Disponible");
    expect(stateLabel("weird")).toBe("weird");
  });

  it("actionLabel", () => {
    expect(actionLabel("start")).toBe("Démarrer");
    expect(actionLabel("resume")).toBe("Reprendre");
    expect(actionLabel("shutdown")).toBe("Arrêter proprement");
    expect(actionLabel("reboot")).toBe("Redémarrer");
    expect(actionLabel("suspend")).toBe("Suspendre");
    expect(actionLabel("stop")).toBe("Forcer l'arrêt");
  });

  it("errorMessage strips the electron prefix", () => {
    expect(errorMessage(new Error("Error invoking remote method 'x': Error: boom"))).toBe("boom");
    expect(errorMessage("plain")).toBe("plain");
  });
});
