/**
 * Copyright (c) Freelens Authors. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

// Builds the extension's two entry points, one per run: the renderer with
// `vite build`, the main entry with `vite build --mode main`. The renderer runs
// in a browser page and main in Node, so they cannot share settings, and each
// bundle carries its own copy of `src/common/` rather than a chunk the other
// process would have to load.

import { readFileSync } from "node:fs";
import { builtinModules, isBuiltin } from "node:module";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defaultServerConditions, defaultServerMainFields, defineConfig } from "vite";
import { cssModuleDeclarations } from "./build/vite-plugin-css-module-declarations.mjs";
import { hostModules } from "./build/vite-plugin-host-modules.mjs";
import { standardDecorators } from "./build/vite-plugin-standard-decorators.mjs";

const entryPoints = {
  renderer: {
    entry: "src/renderer/index.tsx",
    // First of the two runs in `build`, so it clears the output directory.
    // `dev` turns this off: in watch mode Vite empties the directory again on
    // every rebuild, which would delete the main entry.
    emptyOutDir: true,
    // Renderer code gets no guarantee of Node or Electron, so nothing is left
    // for the runtime to resolve.
    external: [],
    platform: /** @type {const} */ ("browser"),
  },
  main: {
    entry: "src/main/index.ts",
    emptyOutDir: false,
    // Node and Electron resolve their own modules at runtime.
    external: [
      "electron",
      /^electron\//,
      /^node:/,
      ...builtinModules,
      "cpu-features",
      "bufferutil",
      "utf-8-validate",
      /\.node$/,
    ],
    // Bundled CommonJS packages `require()` the builtins. For the browser
    // platform Rolldown turns such a call into a shim that throws in an ES
    // module, where there is no `require`; for Node it creates one with
    // `createRequire(import.meta.url)`.
    platform: /** @type {const} */ ("node"),
  },
  // The detached console page: a plain sandboxed window, not Freelens, so it
  // gets no host modules and bundles noVNC itself. Its HTML is emitted next to it.
  console: {
    entry: "src/console/console-app.ts",
    emptyOutDir: false,
    external: [],
    platform: /** @type {const} */ ("browser"),
    format: /** @type {const} */ ("es"),
    file: "console.js",
  },
  // The preload of that window: CommonJS, and it can only require "electron".
  preload: {
    entry: "src/preload/console-preload.ts",
    emptyOutDir: false,
    external: ["electron"],
    platform: /** @type {const} */ ("node"),
    format: /** @type {const} */ ("cjs"),
    file: "console-preload.cjs",
  },
};

/**
 * Fails the console build on an import, direct or transitive, of what the page
 * does not have: the host modules (it runs outside Freelens), Node and Electron.
 *
 * @type {import("vite").Plugin}
 */
const noHostInConsole = {
  name: "no-host-in-console",
  enforce: "pre",
  resolveId(source, importer) {
    const forbidden =
      isBuiltin(source) ||
      source === "electron" ||
      source.startsWith("electron/") ||
      /^(react|react-dom|mobx|mobx-react|@freelensapp\/extensions)(\/|$)/.test(source);
    if (forbidden) {
      this.error(
        `"${source}" is imported by ${importer}, but the detached console page gets no host module, Node or Electron`,
      );
    }
    return null;
  },
};

/**
 * Fails the preload build on any import but "electron" and relative files, so a
 * Node builtin is never externalised into a sandboxed preload.
 *
 * @type {import("vite").Plugin}
 */
const onlyElectronInPreload = {
  name: "only-electron-in-preload",
  enforce: "pre",
  resolveId(source, importer) {
    if (importer && source !== "electron" && !source.startsWith(".") && !source.startsWith("/")) {
      this.error(`"${source}" is imported by ${importer}, but the sandboxed preload can only require "electron"`);
    }
    return null;
  },
};

/**
 * Emits src/console/console.html as dist/console.html.
 *
 * @type {import("vite").Plugin}
 */
const emitConsoleHtml = {
  name: "emit-console-html",
  buildStart() {
    this.addWatchFile(resolve("src/console/console.html"));
  },
  generateBundle() {
    this.emitFile({
      type: "asset",
      fileName: "console.html",
      source: readFileSync(resolve("src/console/console.html"), "utf8"),
    });
  },
};

/**
 * Fails the renderer build on an import of Node or Electron. Vite would replace
 * a builtin with an empty module and only warn, so the import would be
 * `undefined` when the extension runs.
 *
 * @type {import("vite").Plugin}
 */
const noNodeInRenderer = {
  name: "no-node-in-renderer",
  enforce: "pre",
  resolveId(source, importer) {
    if (isBuiltin(source) || source === "electron" || source.startsWith("electron/")) {
      this.error(`"${source}" is imported by ${importer}, but renderer code gets no Node or Electron`);
    }
    return null;
  },
};

export default defineConfig(({ mode }) => {
  if (mode === "console" || mode === "preload") {
    const name = mode;
    const entryPoint = entryPoints[name];

    return {
      plugins: name === "console" ? [noHostInConsole, emitConsoleHtml] : [onlyElectronInPreload],
      ...(name === "preload"
        ? { resolve: { conditions: [...defaultServerConditions], mainFields: [...defaultServerMainFields] } }
        : {}),
      build: {
        target: "esnext",
        minify: false,
        sourcemap: true,
        emptyOutDir: false,
        lib: {
          entry: entryPoint.entry,
          formats: [entryPoint.format],
          fileName: () => entryPoint.file,
        },
        rolldownOptions: {
          external: entryPoint.external,
          platform: entryPoint.platform,
        },
      },
    };
  }

  const name = mode === "main" ? "main" : "renderer";
  const entryPoint = entryPoints[name];

  return {
    plugins: [
      // Oxc, which transpiles TypeScript for Vite, passes standard decorators
      // through unlowered, and neither Node nor Chromium runs them yet.
      standardDecorators(),
      hostModules(name),
      // JSX with the automatic runtime, so it imports `react/jsx-runtime`.
      react(),
      // The committed `*.module.d.scss.ts` declarations of the CSS modules.
      ...(name === "renderer" ? [noNodeInRenderer, cssModuleDeclarations()] : []),
    ],
    css: {
      modules: {
        localsConvention: "camelCaseOnly",
      },
    },
    ...(name === "renderer"
      ? {
          // Library mode leaves `process.env.NODE_ENV` for a consumer's
          // bundler to replace, but the bundle is loaded as it is, by a page
          // with no `process`.
          define: { "process.env.NODE_ENV": JSON.stringify("production") },
        }
      : {
          // Main runs in Node: pick the Node builds of bundled packages, not
          // their browser builds.
          resolve: { conditions: [...defaultServerConditions], mainFields: [...defaultServerMainFields] },
          // A bundled CommonJS package reads `__dirname` and `__filename`,
          // which Node passes to a CommonJS module and an ES module does not
          // have; Rolldown leaves them as they are.
          define: { __dirname: "import.meta.dirname", __filename: "import.meta.filename" },
        }),
    build: {
      target: "esnext",
      minify: false,
      sourcemap: true,
      emptyOutDir: entryPoint.emptyOutDir,
      lib: {
        entry: entryPoint.entry,
        formats: ["es"],
        fileName: () => `${name}.js`,
        // The host links `<entry>.css` next to the renderer entry. Library
        // mode extracts the CSS of the whole bundle into this one file.
        cssFileName: name,
      },
      rolldownOptions: {
        external: entryPoint.external,
        platform: entryPoint.platform,
      },
    },
  };
});
