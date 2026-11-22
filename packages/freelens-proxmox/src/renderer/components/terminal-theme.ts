import type { ITheme } from "@xterm/xterm";

const ANSI = ["Black", "Red", "Green", "Yellow", "Blue", "Magenta", "Cyan", "White"] as const;

/**
 * Builds the xterm theme from the Freelens terminal variables. `css` returns the value of a CSS
 * variable, empty when it is not set. Background and foreground fall back to the page colors; an
 * ANSI color that is not set stays undefined so xterm keeps its own default.
 */
export function terminalTheme(css: (name: string) => string): ITheme {
  const get = (name: string) => css(name).trim() || undefined;
  const foreground = get("--terminalForeground") ?? get("--textColorPrimary");
  const theme: Record<string, string | undefined> = {
    background: get("--terminalBackground") ?? get("--mainBackground"),
    foreground,
    cursor: get("--terminalCursor") ?? foreground,
  };
  for (const c of ANSI) {
    theme[c.toLowerCase()] = get(`--terminal${c}`);
    theme[`bright${c}`] = get(`--terminalBright${c}`);
  }
  return theme as ITheme;
}

/** The theme for the current Freelens theme, read from the root element. */
export function currentTerminalTheme(): ITheme {
  const style = getComputedStyle(document.documentElement);
  return terminalTheme((name) => style.getPropertyValue(name));
}
