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

jest.mock("axios");
const mockedAxios = axios as unknown as jest.Mock;

const CAMPAIGN_ID = "64f0c2a1b3d4e5f6a7b8c9d0";
const TEMPLATE_ID = "6650f1c2a1b2c3d4e5f60718";
const STEP_ID = "3c7d4e0a-5b5f-4a1d-9c2d-3e4f5a6b7c8d";
const MESSAGE = '<p>Hi <var name="firstname"/>, noticed your work at <var name="companyName"/>.</p>';
const SCRIPT = "Hello, this is Marie from LGM. Do you have two minutes to talk about your outbound?";

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };
type AxiosConfig = { method: string; url: string; data?: unknown };

const connectClient = async (): Promise<Client> => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(serverTransport);
  const client = new Client({ name: "campaign-step-content-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
};

const callTool = async (client: Client, name: string, args: Record<string, unknown>): Promise<ToolResult> =>
  (await client.callTool({ name, arguments: args })) as ToolResult;

const flowCalls = (): AxiosConfig[] => mockedAxios.mock.calls.map(([config]) => config as AxiosConfig);

const apiAnswers = (status: number, data: unknown) => mockedAxios.mockResolvedValue({ status, data, headers: {} });

const written = (extra: Record<string, unknown> = {}) => ({
  statusCode: 200,
  data: { id: TEMPLATE_ID, stepId: STEP_ID, channel: "LINKEDIN", contentHtml: MESSAGE, subjectHtml: "", ...extra },
});

describe("campaign step contents: add_campaign_step_message and edit_campaign_message", () => {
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

  it("marks both tools destructive, since overwrite replaces a written content", async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

    expect(byName.add_campaign_step_message.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(byName.edit_campaign_message.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("documents the note of an invitation, the script of a call, the allowed variables and the real note limit", async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    const schema = JSON.stringify(byName.add_campaign_step_message.inputSchema);

    expect(byName.add_campaign_step_message.description).toContain("the note of a professional social network connection request");
    expect(byName.add_campaign_step_message.description).toContain("the script of a call step as `script`");
    expect(byName.edit_campaign_message.description).toContain("`overwrite: true`");
    expect(schema).toContain('<var name=\\"companyName\\"/>');
    expect(schema).not.toContain('<var name=\\"company\\"/>');
    expect(schema).toContain("trackedRootUrl and signature in emails only");
    expect(byName.list_manual_tasks.description).toContain("300 for a Premium or Sales Navigator account, otherwise the limit set on the identity");
    expect(byName.list_manual_tasks.description).not.toContain("200 otherwise");
  });

  describe("add_campaign_step_message", () => {
    it("POSTs a message as newHtml only, without script, and says overwrite false", async () => {
      apiAnswers(200, written());

      const result = await callTool(client, "add_campaign_step_message", { campaignId: CAMPAIGN_ID, stepId: STEP_ID, newHtml: MESSAGE });

      expect(result.isError).toBeFalsy();
      const [request] = flowCalls();
      expect(request.method).toBe("POST");
      expect(new URL(request.url).pathname).toBe(`/flow/campaigns/${CAMPAIGN_ID}/steps/${STEP_ID}/message`);
      expect(request.data).toEqual({ newHtml: MESSAGE, overwrite: false });
      expect(result.content[0].text).toContain("Campaign Step Message Added");
    });

    it("POSTs a call script as script, and overwrite only when true", async () => {
      apiAnswers(200, written({ channel: "LINKEDIN", contentHtml: "", script: SCRIPT }));

      const result = await callTool(client, "add_campaign_step_message", { campaignId: CAMPAIGN_ID, stepId: STEP_ID, script: SCRIPT, overwrite: true });

      expect(result.isError).toBeFalsy();
      expect(flowCalls()[0].data).toEqual({ script: SCRIPT, overwrite: true });
      expect(result.content[0].text).toContain(`"script": "${SCRIPT}"`);
    });

    it("sends overwrite false explicitly", async () => {
      apiAnswers(200, written());

      await callTool(client, "add_campaign_step_message", { campaignId: CAMPAIGN_ID, stepId: STEP_ID, newHtml: MESSAGE, subjectNewHtml: "<p>Hello</p>", overwrite: false });

      expect(flowCalls()[0].data).toEqual({ newHtml: MESSAGE, subjectNewHtml: "<p>Hello</p>", overwrite: false });
    });

    it("refuses a call without newHtml nor script before calling the API", async () => {
      const result = await callTool(client, "add_campaign_step_message", { campaignId: CAMPAIGN_ID, stepId: STEP_ID });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe("Error: Send newHtml for a message or an invitation note, or script for a call step.");
      expect(flowCalls()).toHaveLength(0);
    });

    it("refuses a script longer than 1500 characters before calling the API", async () => {
      const result = await callTool(client, "add_campaign_step_message", { campaignId: CAMPAIGN_ID, stepId: STEP_ID, script: "a".repeat(1501) });

      expect(result.isError).toBe(true);
      expect(flowCalls()).toHaveLength(0);
    });

    it("tells to pass overwrite when the content is already written", async () => {
      apiAnswers(400, { error: 'This content is already written: send "overwrite": true to replace it', code: "CONTENT_ALREADY_WRITTEN" });

      const result = await callTool(client, "add_campaign_step_message", { campaignId: CAMPAIGN_ID, stepId: STEP_ID, newHtml: MESSAGE });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        'Error (400): The content cannot be written: CONTENT_ALREADY_WRITTEN: This content is already written: send "overwrite": true to replace it — ' +
          "call again with overwrite true to replace it, once the user confirms the replacement",
      );
    });

    it("lists the allowed variables when one is unknown", async () => {
      apiAnswers(400, {
        error: "Unknown variable: company. Allowed variables: firstname, companyName, customAttribute1 (Secteur).",
        code: "UNKNOWN_VARIABLE",
        unknownVariables: ["company"],
        allowedVariables: ["firstname", "companyName", "customAttribute1 (Secteur)"],
      });

      const result = await callTool(client, "add_campaign_step_message", { campaignId: CAMPAIGN_ID, stepId: STEP_ID, newHtml: MESSAGE });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("UNKNOWN_VARIABLE: Unknown variable: company. Allowed variables: firstname, companyName, customAttribute1 (Secteur).");
      expect(result.content[0].text).toContain("rename the variable to one of the allowed names (firstname, companyName, customAttribute1 (Secteur))");
      expect(result.content[0].text).toContain("trackedRootUrl and signature exist only in emails");
    });

    it("asks for the subject when an email is written without one", async () => {
      apiAnswers(400, { error: 'An email needs a subject: send it in "subjectNewHtml"', code: "EMAIL_SUBJECT_REQUIRED" });

      const result = await callTool(client, "add_campaign_step_message", { campaignId: CAMPAIGN_ID, stepId: STEP_ID, newHtml: MESSAGE });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('EMAIL_SUBJECT_REQUIRED: An email needs a subject: send it in "subjectNewHtml"');
      expect(result.content[0].text).toContain("— an email needs a subject: send it in subjectNewHtml as a single <p>…</p>");
    });

    it("gives the note limit of the identity when the note is too long", async () => {
      apiAnswers(400, {
        error: "The invitation note is 320 characters long as the editor counts it; this identity allows 300.",
        code: "INVITATION_NOTE_TOO_LONG",
        maxLength: 300,
        length: 320,
      });

      const result = await callTool(client, "add_campaign_step_message", { campaignId: CAMPAIGN_ID, stepId: STEP_ID, newHtml: MESSAGE });

      expect(result.content[0].text).toContain("INVITATION_NOTE_TOO_LONG: The invitation note is 320 characters long");
      expect(result.content[0].text).toContain("— shorten the note to 300 characters as the LGM editor counts them: the longest alternative of each spin and each variable as written");
    });

    it.each([
      [
        "LINKEDIN_INVITE_NOTE_NOT_AVAILABLE",
        "PROFESSIONAL_SOCIAL_NETWORK_INVITE_NOTE_NOT_AVAILABLE",
        "set_campaign_identity switches to an identity with a Premium or Sales Navigator account",
      ],
      ["CALL_SCRIPT_REQUIRED", "CALL_SCRIPT_REQUIRED", "send its script as plain text in script"],
      ["CALL_SCRIPT_INVALID", "CALL_SCRIPT_INVALID", "1500 characters at most"],
      ["MESSAGE_CONTENT_REQUIRED", "MESSAGE_CONTENT_REQUIRED", "send it in newHtml"],
      ["STEP_CHANGED", "STEP_CHANGED", "list the steps again (get_campaign_steps)"],
    ])("appends the fix of a %s refusal", async (code, shownCode, fix) => {
      apiAnswers(400, { error: "Refused", code });

      const result = await callTool(client, "add_campaign_step_message", { campaignId: CAMPAIGN_ID, stepId: STEP_ID, newHtml: MESSAGE });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(`${shownCode}: Refused — `);
      expect(result.content[0].text).toContain(fix);
    });

    it("passes a refusal without code through unchanged", async () => {
      apiAnswers(400, { error: "Invalid message content. newHtml: text outside a block." });

      const result = await callTool(client, "add_campaign_step_message", { campaignId: CAMPAIGN_ID, stepId: STEP_ID, newHtml: "plain" });

      expect(result.content[0].text).toBe("Error (400): Invalid message content. newHtml: text outside a block.");
    });
  });

  describe("edit_campaign_message", () => {
    it("POSTs the new content with overwrite to the template route", async () => {
      apiAnswers(200, { statusCode: 200, data: { id: TEMPLATE_ID, channel: "EMAIL", contentHtml: MESSAGE, subjectHtml: "<p>Hello</p>" } });

      const result = await callTool(client, "edit_campaign_message", {
        campaignId: CAMPAIGN_ID,
        templateId: TEMPLATE_ID,
        newHtml: MESSAGE,
        subjectNewHtml: "<p>Hello</p>",
        overwrite: true,
      });

      expect(result.isError).toBeFalsy();
      const [request] = flowCalls();
      expect(request.method).toBe("POST");
      expect(new URL(request.url).pathname).toBe(`/flow/campaigns/${CAMPAIGN_ID}/messages/${TEMPLATE_ID}`);
      expect(request.data).toEqual({ newHtml: MESSAGE, subjectNewHtml: "<p>Hello</p>", overwrite: true });
      expect(result.content[0].text).toContain("Campaign Message Updated");
    });

    it("POSTs a call script as script", async () => {
      apiAnswers(200, { statusCode: 200, data: { id: TEMPLATE_ID, channel: "LINKEDIN", contentHtml: "", subjectHtml: "", script: SCRIPT } });

      await callTool(client, "edit_campaign_message", { campaignId: CAMPAIGN_ID, templateId: TEMPLATE_ID, script: SCRIPT, overwrite: true });

      expect(flowCalls()[0].data).toEqual({ script: SCRIPT, overwrite: true });
    });

    it("refuses a call without newHtml nor script before calling the API", async () => {
      const result = await callTool(client, "edit_campaign_message", { campaignId: CAMPAIGN_ID, templateId: TEMPLATE_ID, overwrite: true });

      expect(result.isError).toBe(true);
      expect(flowCalls()).toHaveLength(0);
    });

    it("tells to pass overwrite when the content is already written", async () => {
      apiAnswers(400, { error: 'This content is already written: send "overwrite": true to replace it', code: "CONTENT_ALREADY_WRITTEN" });

      const result = await callTool(client, "edit_campaign_message", { campaignId: CAMPAIGN_ID, templateId: TEMPLATE_ID, newHtml: MESSAGE });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("The content cannot be replaced: CONTENT_ALREADY_WRITTEN:");
      expect(result.content[0].text).toContain("call again with overwrite true to replace it");
    });
  });
});
