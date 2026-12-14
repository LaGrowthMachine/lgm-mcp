/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";

// The page of the preview_campaign_sequence MCP App: one self-contained HTML, since the host serves it in a sandboxed
// iframe whose default policy allows inline scripts and styles but no external origin. The MCP Apps client bundle is
// inlined with its final `export { … }` turned into a global, and the widget script (compiled by tsconfig.widget.json) follows it.
const MCP_APPS_GLOBAL = "__mcpApps";

let cachedPage: string | undefined;

const bundleAsGlobal = (bundle: string): string => {
  const exportBlock = bundle.match(/export\s*\{([^}]*)\};?\s*$/);
  if (!exportBlock || exportBlock.index === undefined) {
    throw new Error("The MCP Apps bundle does not end with an export block");
  }
  const entries = exportBlock[1]
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const [local, exported] = entry.split(/\s+as\s+/);
      return `${exported ?? local}: ${local}`;
    });
  return `${bundle.slice(0, exportBlock.index)}globalThis.${MCP_APPS_GLOBAL} = {${entries.join(",")}};`;
};

const widgetScript = (): string => {
  const compiled = join(__dirname, "widget.browser.js");
  if (existsSync(compiled)) {
    return readFileSync(compiled, "utf8");
  }
  const source = join(__dirname, "widget.browser.ts");
  if (!existsSync(source)) {
    throw new Error(`The sequence preview widget is not built: ${compiled} is missing, build with "npm run build"`);
  }
  // Run from the sources (ts-node, jest) the widget is not compiled: it is transpiled on the fly.
  const typescript: typeof import("typescript") = require("typescript");
  return typescript.transpileModule(readFileSync(source, "utf8"), { compilerOptions: { target: typescript.ScriptTarget.ES2022 } }).outputText;
};

// An inline script must not contain the end of its own tag.
const inlineSafe = (script: string): string => script.replace(/<\/script/gi, "<\\/script");

// The look of the sequence mockup (LGM colours, Figtree when the device has it): the page cannot load a font, the
// host's frame lets no external origin through. The dark theme is the same card on LGM's dark purple.
// Each theme declares its `color-scheme`: a page left on the default light scheme inside a dark host gets an opaque
// white backdrop from the browser, which shows wherever the card does not cover the transparent body.
const STYLES = `
:root {
  color-scheme: light;
  --seq-card: #ffffff;
  --seq-border: #e8e4eb;
  --seq-divider: #efedf1;
  --seq-ink: #1c0e20;
  --seq-text: #332b36;
  --seq-muted: #665e68;
  --seq-faint: #6f6672;
  --seq-graph: #f3f0f7;
  --seq-detail: #f8f7f6;
  --seq-accent: #723589;
  --seq-accent-text: #723589;
  --seq-accent-soft: #f1e9f6;
  --seq-accent-halo: rgba(114, 53, 137, 0.18);
  --seq-yes: #1e6b34;
  --seq-condition-border: #b9b3bf;
  --seq-alert: #a8480b;
  --seq-font: Figtree, var(--font-sans, system-ui), -apple-system, "Segoe UI", sans-serif;
}
/* Dark: the theme the host sends, or the system's one while the host has not said. */
:root[data-theme="dark"] {
  color-scheme: dark;
  --seq-card: #211a25;
  --seq-border: #3a303f;
  --seq-divider: #33293a;
  --seq-ink: #f6f1f8;
  --seq-text: #e5dde8;
  --seq-muted: #b8adbc;
  --seq-faint: #a69bab;
  --seq-graph: #2b2231;
  --seq-detail: #2a222e;
  --seq-accent: #b98ad0;
  --seq-accent-text: #d2a8e6;
  --seq-accent-soft: #3b2a45;
  --seq-accent-halo: rgba(185, 138, 208, 0.25);
  --seq-yes: #6fcf8a;
  --seq-condition-border: #6f6577;
  --seq-alert: #f0a35e;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --seq-card: #211a25;
    --seq-border: #3a303f;
    --seq-divider: #33293a;
    --seq-ink: #f6f1f8;
    --seq-text: #e5dde8;
    --seq-muted: #b8adbc;
    --seq-faint: #a69bab;
    --seq-graph: #2b2231;
    --seq-detail: #2a222e;
    --seq-accent: #b98ad0;
    --seq-accent-text: #d2a8e6;
    --seq-accent-soft: #3b2a45;
    --seq-accent-halo: rgba(185, 138, 208, 0.25);
    --seq-yes: #6fcf8a;
    --seq-condition-border: #6f6577;
    --seq-alert: #f0a35e;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: transparent; color: var(--seq-text); font-family: var(--seq-font); font-size: 14px; }
.root { padding: 1px; }
.card { max-width: 680px; display: flex; flex-direction: column; gap: 20px; padding: 24px; border: 1px solid var(--seq-border); border-radius: 16px; background: var(--seq-card); }
@media (max-width: 480px) { .card { gap: 16px; padding: 16px; } }
.brand { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-bottom: 14px; border-bottom: 1px solid var(--seq-divider); }
.brand-name { display: flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 700; color: var(--seq-ink); }
.brand-section { font-size: 12px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--seq-faint); }
.heading { display: flex; flex-direction: column; gap: 2px; }
.heading-title { margin: 0; font-size: 18px; font-weight: 700; color: var(--seq-ink); overflow-wrap: anywhere; }
.heading-summary { margin: 0; font-size: 13px; color: var(--seq-muted); }
.graph-panel { padding: 16px 0; border-radius: 12px; background: var(--seq-graph); overflow-x: auto; }
.graph { position: relative; margin: 0 auto; }
.graph > svg { position: absolute; left: 0; top: 0; }
.link-line { fill: none; stroke: var(--seq-ink); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
#arrowhead path { fill: var(--seq-ink); }
.link-condition, .link-delay { paint-order: stroke; stroke: var(--seq-graph); stroke-width: 4px; stroke-linejoin: round; }
/* Words written on a link hide it entirely behind them, the gaps between the words included. */
.on-line { stroke-width: 10px; }
.link-condition { font-size: 11px; font-weight: 600; fill: var(--seq-muted); }
.link-condition.branch-yes { fill: var(--seq-yes); }
.link-delay { font-size: 10px; font-weight: 500; fill: var(--seq-faint); }
.brick-cell { position: absolute; width: 84px; display: flex; flex-direction: column; align-items: center; gap: 4px; }
.brick { position: relative; width: 48px; height: 48px; padding: 0; display: flex; align-items: center; justify-content: center; border: none; border-radius: 10px; color: #ffffff; font: inherit; cursor: pointer; box-shadow: 0 1px 3px rgba(28, 14, 32, 0.18); }
.brick.family-start { border-radius: 999px; background: #3cc878; cursor: default; }
.brick.family-professional_social_network { background: #287dff; }
.brick.family-email { background: #ff645a; }
.brick.family-x { background: #000000; }
.brick.family-call { background: #1db961; }
.brick.family-wait, .brick.family-tool { background: #8e8b93; }
.brick.family-condition { border: 1.5px solid var(--seq-condition-border); background: var(--seq-card); color: var(--seq-text); }
:root[data-theme="dark"] .brick.family-x { border: 1px solid #6f6577; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) .brick.family-x { border: 1px solid #6f6577; } }
.brick.selected { box-shadow: 0 0 0 3px var(--seq-graph), 0 0 0 5px var(--seq-accent); }
.brick.asked { box-shadow: 0 0 0 3px var(--seq-graph), 0 0 0 5px var(--seq-accent), 0 0 0 9px var(--seq-accent-halo); }
.brick:focus-visible { outline: 2px solid var(--seq-accent); outline-offset: 6px; }
.brick-badge { position: absolute; top: -4px; right: -4px; width: 12px; height: 12px; border: 2px solid var(--seq-graph); border-radius: 999px; background: #e9a23b; }
.glyph-in, .glyph-x { font-family: Arial, sans-serif; font-size: 20px; font-weight: 800; }
.glyph-in { letter-spacing: -0.5px; }
.glyph-condition { font-size: 14px; font-weight: 700; font-style: italic; }
.brick-name { display: -webkit-box; max-width: 80px; overflow: hidden; font-size: 11px; font-weight: 600; line-height: 13px; color: var(--seq-text); text-align: center; overflow-wrap: anywhere; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
.brick-wait { margin-top: -3px; font-size: 10px; font-weight: 500; line-height: 12px; color: var(--seq-faint); }
.detail { display: flex; flex-direction: column; gap: 8px; padding: 14px 16px; border-radius: 12px; background: var(--seq-detail); }
.detail-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.detail-title { margin: 0; font-size: 13px; font-weight: 700; color: var(--seq-ink); }
.text-button { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; padding: 0 10px; border: none; border-radius: 8px; background: transparent; color: var(--seq-accent-text); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; }
.text-button:hover { background: var(--seq-accent-soft); }
.pill:focus { outline: none; }
.pill { display: inline-flex; align-items: center; gap: 6px; min-height: 28px; padding: 0 10px; border-radius: 999px; background: var(--seq-accent-soft); color: var(--seq-accent-text); font-size: 12px; font-weight: 600; }
.detail-subject, .detail-text { margin: 0; font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; }
.detail-subject strong { margin-right: 4px; font-weight: 700; color: var(--seq-ink); }
.detail-text { white-space: pre-wrap; }
.detail-muted { margin: 0; font-size: 13px; color: var(--seq-muted); }
.detail-heading { margin: 6px 0 0; font-size: 12px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--seq-faint); }
.detail-list { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; font-size: 13px; color: var(--seq-muted); }
.status { flex-basis: 100%; margin: 0; font-size: 12px; color: var(--seq-alert); }
.status:empty { display: none; }
.footer { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; }
.footer-note { flex: 1 1 200px; margin: 0; font-size: 13px; color: var(--seq-muted); }
.text-button:disabled { opacity: 0.6; cursor: default; }
.notice { margin: 0; color: var(--seq-muted); white-space: pre-wrap; }
`;

const buildPage = (): string => {
  const bundle = readFileSync(require.resolve("@modelcontextprotocol/ext-apps/app-with-deps"), "utf8");
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>Sequence preview</title><style>${STYLES}</style></head>`,
    '<body><div id="root" class="root"></div>',
    `<script type="module">${inlineSafe(bundleAsGlobal(bundle))}</script>`,
    `<script type="module">${inlineSafe(widgetScript())}</script>`,
    "</body></html>",
  ].join("\n");
};

export const sequencePreviewHtml = (): string => {
  if (cachedPage === undefined) {
    cachedPage = buildPage();
  }
  return cachedPage;
};

// Called by every entry point before it serves anything: a build that lacks the widget stops the start (and the
// deployment) instead of failing in the conversation that opens the preview.
export const buildSequencePreviewPage = (): void => {
  sequencePreviewHtml();
};
