/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import { execFileSync } from "child_process";
import { mkdtempSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import vm from "vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../server";
import { SEQUENCE_GRAPH_EXAMPLE } from "../sequenceGraphContract";
import { SEQUENCE_PREVIEW_RESOURCE_URI, SEQUENCE_PREVIEW_TOOL } from "./registerSequencePreview";

const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }>; structuredContent?: SequencePreview.Model };

const connectClient = async (): Promise<Client> => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(serverTransport);
  const client = new Client({ name: "sequence-preview-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
};

const emailId = Object.keys(SEQUENCE_GRAPH_EXAMPLE.nodes).find(
  (id) => SEQUENCE_GRAPH_EXAMPLE.nodes[id as keyof typeof SEQUENCE_GRAPH_EXAMPLE.nodes].type === "GOOGLE_SEND_EMAIL",
) as string;

describe("preview_campaign_sequence", () => {
  let client: Client;

  beforeAll(async () => {
    process.env.LGM_API_KEY = "lgmc_test";
    process.env.LGM_DISABLE_TELEMETRY = "true";
    client = await connectClient();
  });

  it("is an MCP App tool, read-only, linked to the preview resource, shown once per save", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((candidate) => candidate.name === SEQUENCE_PREVIEW_TOOL);

    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(tool?._meta?.ui).toEqual({ resourceUri: SEQUENCE_PREVIEW_RESOURCE_URI });
    expect(tool?._meta?.["ui/resourceUri"]).toBe(SEQUENCE_PREVIEW_RESOURCE_URI);
    expect(tool?.description).toContain("once per save");
    expect(tool?.description).not.toContain("replace_campaign_sequence");
    expect(tool?.description).toContain("show the updated sequence again before saving");
    expect(tool?.description).toContain("an Ok the user types in answer to it");
    expect(tool?.description).toContain("end it with that same question");
  });

  it("answers with the text recap and the model the widget draws", async () => {
    const result = (await client.callTool({
      name: SEQUENCE_PREVIEW_TOOL,
      arguments: {
        name: "DAF SaaS France – LinkedIn + Email",
        graph: SEQUENCE_GRAPH_EXAMPLE,
        contents: { [emailId]: { subject: "Quick question", body: "<p>Hello</p>" } },
        language: "german",
      },
    })) as ToolResult;

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('Campaign "DAF SaaS France – LinkedIn + Email" — 4 steps, 1 with a content written.');
    expect(result.content[0].text).toContain('subject: "Quick question"');
    expect(result.structuredContent?.labels.title).toBe("Vorschau der Sequenz");
    expect(result.structuredContent?.links.map((link) => link.label)).toContain("sobald die Einladung angenommen wird (max. 7 Tage)");
    expect(result.content[0].text).toContain("as soon as the invitation is accepted (within 7 days): Send Message");
    expect(result.content[0].text).not.toContain("sobald");
    expect(result.structuredContent?.steps).toHaveLength(5);
    expect(result.structuredContent?.steps.find((step) => step.id === emailId)?.content).toEqual({ subject: "Quick question", body: "Hello" });
  });

  it("takes the explanation of a step that carries no message, and refuses one longer than a sentence", async () => {
    const visitId = Object.keys(SEQUENCE_GRAPH_EXAMPLE.nodes).find(
      (id) => SEQUENCE_GRAPH_EXAMPLE.nodes[id as keyof typeof SEQUENCE_GRAPH_EXAMPLE.nodes].type === "PROFESSIONAL_SOCIAL_NETWORK_VISIT_PROFILE",
    ) as string;
    const callWith = (explanation: string) =>
      client.callTool({ name: SEQUENCE_PREVIEW_TOOL, arguments: { name: "Explained", graph: SEQUENCE_GRAPH_EXAMPLE, contents: { [visitId]: { explanation } } } });

    const shown = (await callWith("  A silent visit: the lead sees your name before the invitation. ")) as ToolResult;
    const tooLong = await callWith("a".repeat(301)).then((result) => (result as ToolResult).isError === true, () => true);
    const { tools } = await client.listTools();

    expect(shown.isError).toBeFalsy();
    expect(shown.structuredContent?.steps.find((step) => step.id === visitId)?.explanation).toBe("A silent visit: the lead sees your name before the invitation.");
    expect(shown.content[0].text).toContain('explanation: "A silent visit: the lead sees your name before the invitation."');
    expect(tooLong).toBe(true);
    expect(tools.find((candidate) => candidate.name === SEQUENCE_PREVIEW_TOOL)?.description).toContain("`explanation`");
  });

  it("refuses a content that no step of the graph can show, with the reason", async () => {
    const result = (await client.callTool({
      name: SEQUENCE_PREVIEW_TOOL,
      arguments: { name: "Mistyped", graph: SEQUENCE_GRAPH_EXAMPLE, contents: { "arrow-id-by-mistake": { body: "<p>Hello</p>" } } },
    })) as ToolResult;

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("The preview cannot be drawn:");
    expect(result.content[0].text).toContain("the step arrow-id-by-mistake is not the id of a step of the graph");
  });

  it("refuses a graph with an unknown step type before drawing anything", async () => {
    const refused = await client
      .callTool({
        name: SEQUENCE_PREVIEW_TOOL,
        arguments: { name: "Broken", graph: { nodes: { START: { id: "START", type: "NOT_A_BRICK", data: {} } }, arrows: {} } },
      })
      .then((result) => (result as ToolResult).isError === true, () => true);

    expect(refused).toBe(true);
  });

  it("serves the widget page as an MCP App resource whose scripts run in a browser", async () => {
    const { contents } = await client.readResource({ uri: SEQUENCE_PREVIEW_RESOURCE_URI });
    const page = contents[0];
    const text = "text" in page ? String(page.text) : "";
    const scripts = [...text.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)].map((match) => match[1]);

    expect(page.mimeType).toBe(MCP_APP_MIME_TYPE);
    expect(text).toContain("<!doctype html>");
    expect(scripts).toHaveLength(2);

    // The MCP Apps client bundle, once its export block is turned into a global, exposes the App class.
    const sandbox: Record<string, unknown> = {};
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.document = { addEventListener: () => undefined, createElement: () => ({}) };
    sandbox.navigator = { userAgent: "jest" };
    sandbox.location = { href: "about:blank", origin: "null" };
    vm.runInNewContext(scripts[0], sandbox);
    const mcpApps = sandbox.__mcpApps as { App?: unknown } | undefined;
    expect(typeof mcpApps?.App).toBe("function");

    // The widget is a plain script: no CommonJS wrapper, no module import, the app name of the connection.
    expect(scripts[1]).toContain("lgm-sequence-preview");
    expect(scripts[1]).not.toMatch(/\b(require|exports|module\.exports)\b/);
    expect(scripts[1]).not.toMatch(/^\s*import\s/m);
  });

  it("tells the browser the colour scheme of each theme, so a dark host paints no white backdrop beside the card", async () => {
    const { contents } = await client.readResource({ uri: SEQUENCE_PREVIEW_RESOURCE_URI });
    const page = contents[0];
    const text = "text" in page ? String(page.text) : "";
    const styles = text.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";

    expect(styles).toMatch(/:root \{\s*color-scheme: light;/);
    expect(styles).toMatch(/:root\[data-theme="dark"\] \{\s*color-scheme: dark;/);
    expect(styles).toMatch(/@media \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme="light"\]\) \{\s*color-scheme: dark;/);
  });
});

// The tests above read the widget from its source; what is shipped is the file compiled by tsconfig.widget.json.
describe("the widget as it is shipped", () => {
  const ROOT = join(__dirname, "..", "..");

  it("compiles with its own tsconfig into a plain browser script", () => {
    const outDir = mkdtempSync(join(tmpdir(), "sequence-preview-widget-"));
    const tsc = require.resolve("typescript/bin/tsc");
    execFileSync(process.execPath, [tsc, "-p", join(ROOT, "tsconfig.widget.json"), "--outDir", outDir], { stdio: "pipe" });
    const script = readFileSync(join(outDir, "widget.browser.js"), "utf8");

    expect(() => new vm.Script(script)).not.toThrow();
    expect(script).toContain("lgm-sequence-preview");
    expect(script).not.toMatch(/\b(require|exports|module\.exports)\b/);
  }, 60_000);

  it("is built by every script that compiles the server", () => {
    const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    const compilingWithoutTheWidget = Object.keys(scripts).filter((name) => name !== "build" && /\btsc\b/.test(scripts[name]));

    expect(scripts.build).toContain("tsc -p tsconfig.widget.json");
    expect(compilingWithoutTheWidget).toEqual([]);
  });
});
