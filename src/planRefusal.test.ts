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

const LEAD_ID = "64f0c2a1b3d4e5f6a7b8c9d0";
const CONVERSATION_ID = "6650f1c2a1b2c3d4e5f60718";
const INBOX_REFUSAL = "The Inbox is not included in your current plan (available on Pro).";

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };

const connectClient = async (): Promise<Client> => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(serverTransport);
  const client = new Client({ name: "plan-refusal-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
};

const callTool = async (client: Client, name: string, args: Record<string, unknown>): Promise<ToolResult> =>
  (await client.callTool({ name, arguments: args })) as ToolResult;

const apiAnswers = (status: number, data: unknown) => mockedAxios.mockResolvedValue({ status, data, headers: {} });

describe("refusals of a feature the plan does not include", () => {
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

  it("relays the factual refusal of a send as is, not the generic 'not available on your account' text", async () => {
    apiAnswers(403, { error: INBOX_REFUSAL, errors: [{ code: "INBOX_NOT_AVAILABLE", message: INBOX_REFUSAL }] });

    const result = await callTool(client, "send_message", {
      channel: "PROFESSIONAL_SOCIAL_NETWORK",
      identityId: CONVERSATION_ID,
      memberId: CONVERSATION_ID,
      leadId: LEAD_ID,
      message: "Hello",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(`Error (403): ${INBOX_REFUSAL}`);
  });

  it("prefers the factual reason of the plan refusal over a sales wording in the main error", async () => {
    apiAnswers(403, {
      error: "Please upgrade to use the Inbox",
      errors: [{ code: "INBOX_NOT_AVAILABLE", message: INBOX_REFUSAL }],
    });

    const result = await callTool(client, "archive_conversation", { conversationId: CONVERSATION_ID });

    expect(result.content[0].text).toBe(`Error (403): ${INBOX_REFUSAL}`);
  });

  it("tells the assistant why the replies of the lead are missing from a conversation", async () => {
    const restricted = {
      code: "INBOX_NOT_AVAILABLE",
      message: `Replies from the lead are hidden. ${INBOX_REFUSAL}`,
      hiddenCount: 3,
    };
    apiAnswers(200, {
      statusCode: 200,
      total: 1,
      restricted,
      data: [{ id: "m1", channel: "LINKEDIN", status: "SENT", content: "Hello", createdAt: "2026-11-20T10:00:00.000Z", direction: "sent" }],
    });

    const result = await callTool(client, "get_conversation_messages", { conversationId: CONVERSATION_ID });

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain("Replies from the lead are hidden.");
    expect(result.content[0].text).toContain("available on Pro");
    expect(result.content[0].text).not.toContain("INBOX_NOT_AVAILABLE");
    expect(result.content[0].text).not.toContain("hiddenCount");
  });
});
