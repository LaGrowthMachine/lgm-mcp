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

const LEAD_COMPANY_BLACKLISTED_MESSAGE =
  "This lead's company is blacklisted: La Growth Machine sends them no message. " +
  "Remove the company from your company blacklist to write to them.";

const ID = "64f0c2a1b3d4e5f6a7b8c9d0";
type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };

const SENDS: Array<[string, Record<string, unknown>]> = [
  ["send_message", { channel: "PROFESSIONAL_SOCIAL_NETWORK", identityId: ID, memberId: ID, leadId: ID, message: "Hi" }],
  ["send_message", { channel: "EMAIL", identityId: ID, leadId: ID, html: "<p>Hi</p>", message: "Hi", subject: "Hello" }],
  ["complete_message_task", { manualTaskId: ID, message: "Hi" }],
];

describe("a message to a lead whose company is in the company blacklist", () => {
  let client: Client;
  const call = async (name: string, args: Record<string, unknown>): Promise<ToolResult> =>
    (await client.callTool({ name, arguments: args })) as ToolResult;

  beforeAll(async () => {
    process.env.LGM_API_KEY = "lgmc_test";
    process.env.LGM_DISABLE_TELEMETRY = "true";
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createMcpServer().connect(serverTransport);
    client = new Client({ name: "blacklisted-company-lead-send-test", version: "0" });
    await client.connect(clientTransport);
  });

  afterAll(async () => {
    await client.close();
    delete process.env.LGM_API_KEY;
    delete process.env.LGM_DISABLE_TELEMETRY;
  });

  beforeEach(() => {
    mockedAxios.mockReset();
    mockedAxios.mockResolvedValue({
      status: 400,
      data: { error: LEAD_COMPANY_BLACKLISTED_MESSAGE, code: "LEAD_COMPANY_BLACKLISTED" },
      headers: {},
    });
  });

  it.each(SENDS)("%s %j relays the API refusal as is, after a single call", async (name, args) => {
    const result = await call(name, args);

    expect(mockedAxios).toHaveBeenCalledTimes(1);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(`Error (400): ${LEAD_COMPANY_BLACKLISTED_MESSAGE}`);
  });

  it("the send tools say the lead is refused and the user is told, without a retry", async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool.description ?? ""]));
    const refusal =
      "LGM sends no message either to a lead whose company is in the company blacklist, on any channel: the call is refused with an error saying so, and nothing is sent. " +
      "Relay that error to the user, and do not retry on this channel or another one.";

    expect(byName.send_message).toContain(refusal);
    expect(byName.complete_message_task).toContain(
      "LGM sends no message either to a lead whose company is in the company blacklist, on any channel: the completion is refused with an error saying so, nothing is sent and the task stays open. " +
        "Relay that error to the user, and do not retry on this channel or another one.",
    );
  });
});
