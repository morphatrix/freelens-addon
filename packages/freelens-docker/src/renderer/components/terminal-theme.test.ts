import { describe, expect, it } from "vitest";
import { terminalTheme } from "./terminal-theme";

const reader = (vars: Record<string, string>) => (name: string) => vars[name] ?? "";

describe("terminalTheme", () => {
  it("takes the Freelens terminal variables when present", () => {
    const theme = terminalTheme(
      reader({
        "--terminalBackground": "#111111",
        "--terminalForeground": "#eeeeee",
        "--terminalCursor": "#ff00ff",
        "--terminalBlack": "#000001",
        "--terminalBrightWhite": "#fffffe",
        "--mainBackground": "#222222",
        "--textColorPrimary": "#dddddd",
      }),
    );
    expect(theme.background).toBe("#111111");
    expect(theme.foreground).toBe("#eeeeee");
    expect(theme.cursor).toBe("#ff00ff");
    expect(theme.black).toBe("#000001");
    expect(theme.brightWhite).toBe("#fffffe");
  });

  it("falls back to mainBackground and textColorPrimary", () => {
    const theme = terminalTheme(reader({ "--mainBackground": "#222222", "--textColorPrimary": "#dddddd" }));
    expect(theme.background).toBe("#222222");
    expect(theme.foreground).toBe("#dddddd");
    expect(theme.cursor).toBe("#dddddd");
  });

  it("leaves an absent ANSI color unset so xterm keeps its default", () => {
    const theme = terminalTheme(reader({}));
    expect(theme.red).toBeUndefined();
    expect(theme.brightMagenta).toBeUndefined();
  });

  it("reads the 16 ANSI colors under their Freelens names", () => {
    const asked: string[] = [];
    terminalTheme((n) => {
      asked.push(n);
      return "";
    });
    for (const c of ["Black", "Red", "Green", "Yellow", "Blue", "Magenta", "Cyan", "White"]) {
      expect(asked).toContain(`--terminal${c}`);
      expect(asked).toContain(`--terminalBright${c}`);
    }
  });
});
