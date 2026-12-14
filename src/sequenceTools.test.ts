/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import axios from "axios";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "./server";
import { readFileSync } from "fs";
import { join } from "path";
import {
  CREATABLE_BRICKS,
  NO_CUSTOM_CAMPAIGN_RULE,
  ONE_DAY_MS,
  SEQUENCE_GRAPH_ERROR_RULES,
  SEQUENCE_GRAPH_EXAMPLE,
} from "./sequenceGraphContract";
import { SEQUENCE_PREVIEW_RESOURCE_URI } from "./sequencePreview/registerSequencePreview";

jest.mock("axios");
const mockedAxios = axios as unknown as jest.Mock;

const CAMPAIGN_ID = "64f0c2a1b3d4e5f6a7b8c9d0";
const IDENTITY_ID = "6650f1c2a1b2c3d4e5f60718";
const AUDIENCE_ID = "6650f1c2a1b2c3d4e5f60719";
const MODIFIED_AT = Date.UTC(2026, 10, 3, 9, 0);
const GRAPH = SEQUENCE_GRAPH_EXAMPLE;
// The same graph as lgm-apis holds it: what the mocked API receives and answers.
const API_GRAPH = {
  nodes: {
    START: { id: "START", type: "START", data: {} },
    "1a9f6c2e-3b7d-4e8f-9a0b-1c2d3e4f5a6b": { id: "1a9f6c2e-3b7d-4e8f-9a0b-1c2d3e4f5a6b", type: "LINKEDIN_VISIT_PROFILE", data: {} },
    "2b8e5d1f-4c6a-4f9e-8b1c-2d3e4f5a6b7c": { id: "2b8e5d1f-4c6a-4f9e-8b1c-2d3e4f5a6b7c", type: "LINKEDIN_ADD_CONTACT", data: {} },
    "3c7d4e0a-5b5f-4a1d-9c2d-3e4f5a6b7c8d": { id: "3c7d4e0a-5b5f-4a1d-9c2d-3e4f5a6b7c8d", type: "LINKEDIN_DIRECT_MESSAGE", data: {} },
    "4d6c3f1b-6a4e-4b2c-8d3e-4f5a6b7c8d9e": { id: "4d6c3f1b-6a4e-4b2c-8d3e-4f5a6b7c8d9e", type: "GOOGLE_SEND_EMAIL", data: {} },
  },
  arrows: {
    ...GRAPH.arrows,
    "7a3908e1-9d1f-4e5b-9a6b-7c8d9e0f1a2b": {
      ...GRAPH.arrows["7a3908e1-9d1f-4e5b-9a6b-7c8d9e0f1a2b"],
      conditions: { delay: "DURING_DELAY", condition: "LINKEDIN_ON_ACCEPT_REQUEST", delayValue: 7 * ONE_DAY_MS },
    },
    "8b28f7f0-0e0a-4f6c-8b7c-8d9e0f1a2b3c": {
      ...GRAPH.arrows["8b28f7f0-0e0a-4f6c-8b7c-8d9e0f1a2b3c"],
      conditions: { delay: "IF_AFTER_DELAY", condition: "LINKEDIN_DENY_REQUEST", delayValue: 7 * ONE_DAY_MS },
    },
  },
};
// A "Has attribute?" brick checking the lead's profile URL, whose attributeId names the network in the API's words.
const HAS_ATTRIBUTE_ID = "5e5b2a0c-7f3d-4c3b-9e4f-5a6b7c8d9e0f";
const withHasAttribute = (graph: typeof API_GRAPH, attributeId: string) => ({
  ...graph,
  nodes: { ...graph.nodes, [HAS_ATTRIBUTE_ID]: { id: HAS_ATTRIBUTE_ID, type: "LGM_HAS_ATTRIBUTE", data: { attributeId } } },
});
const SEQUENCE_TOOLS = [
  "get_campaign_sequence",
  "get_public_campaign_sequence",
  "get_shared_campaign_sequence",
  "validate_campaign_sequence",
  "create_campaign_with_sequence",
  "replace_campaign_sequence",
];

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };
type AxiosConfig = { method: string; url: string; data?: unknown; headers?: Record<string, string> };

const connectClient = async (): Promise<Client> => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(serverTransport);
  const client = new Client({ name: "sequence-tools-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
};

const callTool = async (client: Client, name: string, args: Record<string, unknown>): Promise<ToolResult> =>
  (await client.callTool({ name, arguments: args })) as ToolResult;

const flowCalls = (): AxiosConfig[] => mockedAxios.mock.calls.map(([config]) => config as AxiosConfig);

const apiAnswers = (status: number, data: unknown) => mockedAxios.mockResolvedValue({ status, data, headers: {} });

const sequenceResponse = (modifiedAt: number) => ({
  statusCode: 200,
  campaign: { id: CAMPAIGN_ID, name: "From scratch", status: "READY", language: "english", identityId: IDENTITY_ID, audienceId: null },
  sequence: { graph: API_GRAPH, ending: "auto", customEnding: [], modifiedAt },
  readOnly: { nodeIds: [], arrowIds: [] },
});

describe("sequence graph tools", () => {
  let client: Client;

  beforeAll(async () => {
    process.env.LGM_API_KEY = "lgmc_test";
    process.env.LGM_DISABLE_TELEMETRY = "true";
    client = await connectClient();
  });

  afterAll(async () => {
    await client.close();
    delete process.env.LGM_API_KEY;
    delete process.env.LGM_DISABLE_TELEMETRY;
  });

  beforeEach(() => {
    mockedAxios.mockReset();
  });

  it("registers the reads as read-only inside LGM, the creation as additive and the replacement as destructive", async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

    expect(byName.get_sequence_graph_guide.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(byName.get_campaign_sequence.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(byName.get_public_campaign_sequence.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(byName.get_shared_campaign_sequence.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(byName.validate_campaign_sequence.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(byName.create_campaign_with_sequence.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(byName.replace_campaign_sequence.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  it("tells in every sequence tool to read the guide first, and routes the intents in the instructions", async () => {
    const { tools } = await client.listTools();
    for (const name of SEQUENCE_TOOLS) {
      expect(tools.find((tool) => tool.name === name)?.description).toContain("Read get_sequence_graph_guide first");
    }
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("call get_sequence_graph_guide first");
    expect(instructions).toContain("replace_campaign_sequence with the modifiedAt read as expectedSequenceModifiedAt");
    expect(instructions).toContain("a model to adapt is read with get_public_campaign_sequence");
    expect(instructions).not.toContain("then pass the chosen template id to duplicate_campaign");
  });

  // The rule of .claude/rules/tool-descriptions.md: no name, key, enum value or pattern the host reads carries
  // LinkedIn, case-insensitively.
  it("never names LinkedIn in what the host reads: tools, instructions, guides and the preview widget", async () => {
    const { tools } = await client.listTools();
    const sequenceGuide = await client.callTool({ name: "get_sequence_graph_guide", arguments: {} });
    const bigqueryGuide = await client.callTool({ name: "get_bigquery_logs_guide", arguments: {} });
    const { contents: widget } = await client.readResource({ uri: SEQUENCE_PREVIEW_RESOURCE_URI });

    expect(JSON.stringify(tools)).not.toMatch(/linkedin/i);
    expect(client.getInstructions()).not.toMatch(/linkedin/i);
    expect(JSON.stringify(sequenceGuide)).not.toMatch(/linkedin/i);
    expect(JSON.stringify(bigqueryGuide)).not.toMatch(/linkedin/i);
    expect(JSON.stringify(widget)).not.toMatch(/linkedin/i);
    for (const file of ["README.md", "manifest.json", "docs/tool-annotations.json"]) {
      expect(readFileSync(join(__dirname, "..", file), "utf8")).not.toMatch(/linkedin/i);
    }
  });

  it("reads the plan's capabilities with list_workspaces before a graph is built, in the instructions and in create_campaign_with_sequence", async () => {
    const { tools } = await client.listTools();
    const create = tools.find((tool) => tool.name === "create_campaign_with_sequence");

    expect(client.getInstructions()).toContain("first call list_workspaces and read its capabilities");
    expect(create?.description).toContain("Before building a graph, call list_workspaces and read its capabilities");
  });

  it("gives one rule for a plan that cannot build a sequence: in the instructions, the guide and create_campaign_with_sequence", async () => {
    const { tools } = await client.listTools();
    const guide = (await client.callTool({ name: "get_sequence_graph_guide", arguments: {} })) as { content: Array<{ text: string }> };

    expect(client.getInstructions()).toContain(NO_CUSTOM_CAMPAIGN_RULE);
    expect(guide.content[0].text).toContain(NO_CUSTOM_CAMPAIGN_RULE);
    expect(tools.find((tool) => tool.name === "create_campaign_with_sequence")?.description).toContain(NO_CUSTOM_CAMPAIGN_RULE);
  });

  it("reads the capabilities of the workspace given in workspaceId: list_workspaces sends it as X-LGM-Workspace", async () => {
    apiAnswers(200, { multiWorkspace: true, capabilities: { customCampaign: false, call: false }, workspaces: [] });

    const result = await callTool(client, "list_workspaces", { workspaceId: "ws_pro" });

    expect(result.isError).toBeFalsy();
    expect(flowCalls().at(-1)?.headers?.["X-LGM-Workspace"]).toBe("ws_pro");
    expect(result.content[0].text).toContain('"customCampaign": false');
  });

  describe("get_sequence_graph_guide", () => {
    it("returns the guide with every creatable brick and every error code, without calling the API", async () => {
      const result = await callTool(client, "get_sequence_graph_guide", {});

      expect(result.isError).toBeFalsy();
      expect(flowCalls()).toHaveLength(0);
      for (const brick of CREATABLE_BRICKS) {
        expect(result.content[0].text).toContain(`### \`${brick.type}\``);
      }
      for (const rule of SEQUENCE_GRAPH_ERROR_RULES) {
        expect(result.content[0].text).toContain(`\`${rule.code}\``);
      }
    });
  });

  describe("get_campaign_sequence", () => {
    it("GETs the sequence of the campaign and returns it raw, with the reminder to keep the ids and the read-only bricks", async () => {
      apiAnswers(200, sequenceResponse(MODIFIED_AT));

      const result = await callTool(client, "get_campaign_sequence", { campaignId: CAMPAIGN_ID });

      expect(result.isError).toBeFalsy();
      const [request] = flowCalls();
      expect(request.method).toBe("GET");
      expect(new URL(request.url).pathname).toBe(`/flow/campaigns/${CAMPAIGN_ID}/sequence`);
      expect(result.content[0].text).toContain("## Campaign Sequence");
      expect(result.content[0].text).toContain("Keep every id (nodes and arrows)");
      expect(result.content[0].text).toContain("send them back exactly as read");
      expect(result.content[0].text).toContain(`"modifiedAt": ${MODIFIED_AT}`);
      expect(result.content[0].text).toContain('"readOnly"');
      expect(result.content[0].text).toContain('"type": "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT"');
    });

    it("returns the attribute of a Has attribute? brick in the MCP's words", async () => {
      apiAnswers(200, { ...sequenceResponse(MODIFIED_AT), sequence: { ...sequenceResponse(MODIFIED_AT).sequence, graph: withHasAttribute(API_GRAPH, "linkedinUrl") } });

      const result = await callTool(client, "get_campaign_sequence", { campaignId: CAMPAIGN_ID });

      expect(result.content[0].text).toContain('"attributeId": "professionalSocialNetworkUrl"');
    });

    it("refuses a malformed campaign id without calling the API", async () => {
      const result = await callTool(client, "get_campaign_sequence", { campaignId: "abc" });

      expect(result.isError).toBe(true);
      expect(flowCalls()).toHaveLength(0);
    });

    it("passes the API message through when the campaign is not in the workspace", async () => {
      apiAnswers(404, { error: "The campaign was not found in the workspace" });

      const result = await callTool(client, "get_campaign_sequence", { campaignId: CAMPAIGN_ID });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe("Error (404): The campaign was not found in the workspace");
    });
  });

  describe("get_public_campaign_sequence", () => {
    it("GETs the sequence of the public model", async () => {
      apiAnswers(200, { ...sequenceResponse(MODIFIED_AT), campaign: { ...sequenceResponse(MODIFIED_AT).campaign, identityId: null } });

      const result = await callTool(client, "get_public_campaign_sequence", { campaignId: CAMPAIGN_ID });

      expect(result.isError).toBeFalsy();
      const [request] = flowCalls();
      expect(request.method).toBe("GET");
      expect(new URL(request.url).pathname).toBe(`/flow/campaigns/public/${CAMPAIGN_ID}/sequence`);
      expect(result.content[0].text).toContain("## Public Campaign Sequence");
      expect(result.content[0].text).toContain('"identityId": null');
    });
  });

  describe("get_shared_campaign_sequence", () => {
    it("GETs the sequence of the campaign shared with the access code", async () => {
      apiAnswers(200, { ...sequenceResponse(MODIFIED_AT), campaign: { ...sequenceResponse(MODIFIED_AT).campaign, identityId: null } });

      const result = await callTool(client, "get_shared_campaign_sequence", { code: "AB12 CD34" });

      expect(result.isError).toBeFalsy();
      const [request] = flowCalls();
      expect(request.method).toBe("GET");
      expect(new URL(request.url).pathname).toBe("/flow/campaigns/accessible/AB12%20CD34/sequence");
      expect(result.content[0].text).toContain("## Shared Campaign Sequence");
    });
  });

  describe("validate_campaign_sequence", () => {
    it("POSTs the graph under sequence with the campaign and identity, without ending keys when omitted, and reports a valid graph", async () => {
      apiAnswers(200, { statusCode: 200, valid: true, errors: [] });

      const result = await callTool(client, "validate_campaign_sequence", { graph: GRAPH, campaignId: CAMPAIGN_ID, identityId: IDENTITY_ID });

      expect(result.isError).toBeFalsy();
      const [request] = flowCalls();
      expect(request.method).toBe("POST");
      expect(new URL(request.url).pathname).toBe("/flow/campaigns/sequence/validate");
      expect(request.data).toEqual({ campaignId: CAMPAIGN_ID, identityId: IDENTITY_ID, sequence: { graph: API_GRAPH } });
      expect(Object.keys((request.data as { sequence: object }).sequence)).toEqual(["graph"]);
      expect(result.content[0].text).toContain("## Sequence Valid");
      expect(result.content[0].text).toContain('"valid": true');
    });

    it("sends the attribute of a Has attribute? brick in the API's words", async () => {
      apiAnswers(200, { statusCode: 200, valid: true, errors: [] });

      await callTool(client, "validate_campaign_sequence", { graph: withHasAttribute(GRAPH as typeof API_GRAPH, "professionalSocialNetworkUrl") });

      expect(flowCalls()[0].data).toEqual({ sequence: { graph: withHasAttribute(API_GRAPH, "linkedinUrl") } });
    });

    it("lists each broken rule with its code, the steps concerned and the fix", async () => {
      apiAnswers(200, {
        statusCode: 200,
        valid: false,
        errors: [
          { code: "DELAY_TOO_SHORT", message: "A delay lasts at least 1 day (86400000 ms)", stepIds: ["8b28f7f0-0e0a-4f6c-8b7c-8d9e0f1a2b3c"] },
          { code: "START_NOT_CONNECTED", message: "The START step is not linked to any step", stepIds: [] },
        ],
      });

      const result = await callTool(client, "validate_campaign_sequence", { graph: GRAPH });

      expect(result.isError).toBeFalsy();
      expect(flowCalls()[0].data).toEqual({ sequence: { graph: API_GRAPH } });
      expect(result.content[0].text).toContain("## Sequence Refused");
      expect(result.content[0].text).toContain('"code": "DELAY_TOO_SHORT"');
      expect(result.content[0].text).toContain('"8b28f7f0-0e0a-4f6c-8b7c-8d9e0f1a2b3c"');
      expect(result.content[0].text).toContain('"fix": "lengthen it"');
      expect(result.content[0].text).toContain('"fix": "add an AND_THEN arrow from START to the first step"');
    });

    it("sends the ending read when given", async () => {
      apiAnswers(200, { statusCode: 200, valid: true, errors: [] });

      await callTool(client, "validate_campaign_sequence", { graph: GRAPH, ending: "auto", customEnding: [] });

      expect(flowCalls()[0].data).toEqual({ sequence: { graph: API_GRAPH, ending: "auto", customEnding: [] } });
    });

    it.each([
      [
        "an arrow whose condition does not match its delay",
        {
          ...GRAPH,
          arrows: {
            bad: { id: "bad", from: "START", to: "1a9f6c2e-3b7d-4e8f-9a0b-1c2d3e4f5a6b", conditions: { delay: "DURING_DELAY", condition: "GOOGLE_NO_REPLY", delayValue: ONE_DAY_MS } },
          },
        },
      ],
      ["a node with an unknown data key", { ...GRAPH, nodes: { ...GRAPH.nodes, START: { id: "START", type: "START", data: { template: "x" } } } }],
      ["a node of an unknown type", { ...GRAPH, nodes: { ...GRAPH.nodes, START: { id: "START", type: "PROFESSIONAL_SOCIAL_NETWORK_SEND_INMAIL", data: {} } } }],
    ])("refuses %s without calling the API", async (_label, graph) => {
      const result = await callTool(client, "validate_campaign_sequence", { graph });

      expect(result.isError).toBe(true);
      expect(flowCalls()).toHaveLength(0);
    });
  });

  describe("create_campaign_with_sequence", () => {
    it("POSTs the campaign with its sequence and answers with the draft, the sequence metadata and the next steps, without echoing the graph", async () => {
      apiAnswers(200, sequenceResponse(0));

      const result = await callTool(client, "create_campaign_with_sequence", {
        name: "From scratch",
        graph: GRAPH,
        identityId: IDENTITY_ID,
        language: "french",
        audienceId: AUDIENCE_ID,
      });

      expect(result.isError).toBeFalsy();
      const [request] = flowCalls();
      expect(request.method).toBe("POST");
      expect(new URL(request.url).pathname).toBe("/flow/campaigns");
      expect(request.data).toEqual({
        name: "From scratch",
        identityId: IDENTITY_ID,
        language: "french",
        audienceId: AUDIENCE_ID,
        sequence: { graph: API_GRAPH },
      });
      expect(result.content[0].text).toContain("## Campaign Created");
      expect(result.content[0].text).toContain("The campaign is a draft, nothing is sent yet");
      expect(result.content[0].text).toContain("add_campaign_step_message");
      expect(result.content[0].text).toContain(`"id": "${CAMPAIGN_ID}"`);
      expect(result.content[0].text).toContain('"modifiedAt": 0');
      expect(result.content[0].text).toContain('"nodeCount": 5');
      expect(result.content[0].text).toContain('"arrowCount": 4');
      expect(result.content[0].text).not.toContain('"nodes"');
    });

    it("sends only the name and the sequence when the optional settings are omitted", async () => {
      apiAnswers(200, sequenceResponse(0));

      await callTool(client, "create_campaign_with_sequence", { name: "Minimal", graph: GRAPH });

      expect(flowCalls()[0].data).toEqual({ name: "Minimal", sequence: { graph: API_GRAPH } });
    });

    it("lists every rule the graph breaks, with its code, the steps concerned and the fix", async () => {
      apiAnswers(400, {
        error: "The sequence is refused",
        errors: [
          { code: "START_NOT_CONNECTED", message: "The START step is not linked to any step", stepIds: [] },
          {
            code: "CONDITION_NOT_ALLOWED",
            message: "A IF_AFTER_DELAY/GOOGLE_NO_REPLY link cannot leave a LINKEDIN_DIRECT_MESSAGE step",
            stepIds: ["7a3908e1-9d1f-4e5b-9a6b-7c8d9e0f1a2b"],
          },
        ],
      });

      const result = await callTool(client, "create_campaign_with_sequence", { name: "Broken", graph: GRAPH });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        "Error (400): The campaign cannot be created:\n" +
          "- START_NOT_CONNECTED: The START step is not linked to any step — add an AND_THEN arrow from START to the first step\n" +
          "- CONDITION_NOT_ALLOWED: A IF_AFTER_DELAY/GOOGLE_NO_REPLY link cannot leave a LINKEDIN_DIRECT_MESSAGE step " +
          "(stepIds: 7a3908e1-9d1f-4e5b-9a6b-7c8d9e0f1a2b) — pick an exit from the source brick's list",
      );
    });

    it.each([
      ["CAMPAIGN_NAME_TAKEN", "A campaign with this name already exists in the workspace", "choose another name"],
      ["CUSTOM_CAMPAIGN_NOT_AVAILABLE", "Custom campaigns are not available on this account", "duplicate_campaign of a public model"],
      ["AUDIENCE_NOT_FOUND", "The audience was not found in the workspace", "use an audienceId from list_audiences"],
    ])("explains a %s refusal with the way out", async (code, message, hint) => {
      apiAnswers(400, { error: message, errors: [{ code, message }] });

      const result = await callTool(client, "create_campaign_with_sequence", { name: "Taken", graph: GRAPH });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(`${code}: ${message} — `);
      expect(result.content[0].text).toContain(hint);
    });

    it("refuses an empty name without calling the API", async () => {
      const result = await callTool(client, "create_campaign_with_sequence", { name: "  ", graph: GRAPH });

      expect(result.isError).toBe(true);
      expect(flowCalls()).toHaveLength(0);
    });
  });

  describe("replace_campaign_sequence", () => {
    it("PUTs the sequence with the modifiedAt read and answers with the sequence metadata", async () => {
      apiAnswers(200, sequenceResponse(MODIFIED_AT));

      const result = await callTool(client, "replace_campaign_sequence", { campaignId: CAMPAIGN_ID, graph: GRAPH, expectedSequenceModifiedAt: 0 });

      expect(result.isError).toBeFalsy();
      const [request] = flowCalls();
      expect(request.method).toBe("PUT");
      expect(new URL(request.url).pathname).toBe(`/flow/campaigns/${CAMPAIGN_ID}/sequence`);
      expect(request.data).toEqual({ sequence: { graph: API_GRAPH }, expectedSequenceModifiedAt: 0 });
      expect(result.content[0].text).toContain("## Campaign Sequence Replaced");
      expect(result.content[0].text).toContain(`"modifiedAt": ${MODIFIED_AT}`);
      expect(result.content[0].text).not.toContain('"nodes"');
    });

    it.each([
      ["without expectedSequenceModifiedAt", {}],
      ["with a negative expectedSequenceModifiedAt", { expectedSequenceModifiedAt: -1 }],
      ["with a null expectedSequenceModifiedAt", { expectedSequenceModifiedAt: null }],
    ])("refuses a replacement %s without calling the API", async (_label, expected) => {
      const result = await callTool(client, "replace_campaign_sequence", { campaignId: CAMPAIGN_ID, graph: GRAPH, ...expected });

      expect(result.isError).toBe(true);
      expect(flowCalls()).toHaveLength(0);
    });

    it("explains a conflict: the sequence was saved since it was read", async () => {
      apiAnswers(409, { error: "The campaign sequence was modified since it was read", campaignId: CAMPAIGN_ID });

      const result = await callTool(client, "replace_campaign_sequence", { campaignId: CAMPAIGN_ID, graph: GRAPH, expectedSequenceModifiedAt: MODIFIED_AT });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        "Error (409): The sequence of the campaign was saved since it was read: call get_campaign_sequence again, apply the change on the " +
          "graph it returns and send its sequence.modifiedAt as expectedSequenceModifiedAt.",
      );
    });

    it("explains that a launched campaign keeps its workflow, from the code of the refusal", async () => {
      apiAnswers(400, {
        error: "Only the sequence of a draft campaign can be replaced",
        errors: [{ code: "CAMPAIGN_ALREADY_LAUNCHED", message: "The campaign has already been launched" }],
      });

      const result = await callTool(client, "replace_campaign_sequence", { campaignId: CAMPAIGN_ID, graph: GRAPH, expectedSequenceModifiedAt: MODIFIED_AT });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        "Error (400): The sequence cannot be replaced: CAMPAIGN_ALREADY_LAUNCHED: The campaign has already been launched — " +
          "the campaign is already launched: its sequence is changed in the LGM app",
      );
    });

    it("lists the read-only brick that was changed with its id", async () => {
      apiAnswers(400, {
        error: "The sequence is refused",
        errors: [{ code: "READ_ONLY_BRICK_CHANGED", message: "The step cannot be edited through this API, send it back exactly as saved", stepIds: ["voice"] }],
      });

      const result = await callTool(client, "replace_campaign_sequence", { campaignId: CAMPAIGN_ID, graph: GRAPH, expectedSequenceModifiedAt: MODIFIED_AT });

      expect(result.content[0].text).toBe(
        "Error (400): The sequence cannot be replaced: READ_ONLY_BRICK_CHANGED: The step cannot be edited through this API, send it back exactly as saved " +
          "(stepIds: voice) — copy it from get_campaign_sequence unchanged (type, data, from, to, conditions)",
      );
    });
  });

  describe("custom campaigns missing from the plan", () => {
    const CUSTOM_CAMPAIGN_REFUSAL = "Custom campaigns are not included in your current plan (available on Pro).";

    it.each([
      ["validate_campaign_sequence", { graph: GRAPH }],
      ["create_campaign_with_sequence", { name: "Custom", graph: GRAPH }],
      ["replace_campaign_sequence", { campaignId: CAMPAIGN_ID, graph: GRAPH, expectedSequenceModifiedAt: MODIFIED_AT }],
    ])("%s relays the plan sentence like the Inbox, with the way out but without the code", async (tool, args) => {
      apiAnswers(403, {
        error: CUSTOM_CAMPAIGN_REFUSAL,
        errors: [{ code: "CUSTOM_CAMPAIGN_NOT_AVAILABLE", message: CUSTOM_CAMPAIGN_REFUSAL }],
      });

      const result = await callTool(client, tool, args);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        `Error (403): ${CUSTOM_CAMPAIGN_REFUSAL} - duplicate_campaign of a public model (list_public_campaigns) stays available`,
      );
    });
  });
});
