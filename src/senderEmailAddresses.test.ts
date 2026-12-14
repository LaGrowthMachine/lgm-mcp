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
const IDENTITY_ID = "6650f1c2a1b2c3d4e5f60718";
const ADDRESS_A = "6650f1c2a1b2c3d4e5f60a01";
const ADDRESS_B = "6650f1c2a1b2c3d4e5f60a02";
const ADDRESS_C = "6650f1c2a1b2c3d4e5f60a03";

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };
type AxiosConfig = { method: string; url: string; data?: unknown };

const connectClient = async (): Promise<Client> => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(serverTransport);
  const client = new Client({ name: "sender-email-addresses-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
};

const callTool = async (client: Client, name: string, args: Record<string, unknown>): Promise<ToolResult> =>
  (await client.callTool({ name, arguments: args })) as ToolResult;

const flowCalls = (): AxiosConfig[] => mockedAxios.mock.calls.map(([config]) => config as AxiosConfig);

const apiAnswers = (status: number, data: unknown) => mockedAxios.mockResolvedValue({ status, data, headers: {} });

describe("sender email address tools", () => {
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

  it("registers the listing as a read and the choice as an idempotent replacement", async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

    expect(byName.list_identity_email_addresses.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(byName.set_campaign_sender_email_addresses.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("asks only for several connected addresses and an email step, and says a new identity resets the choice", async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

    expect(byName.set_campaign_sender_email_addresses.description).toContain("with a single connected address or no email step, there is nothing to choose");
    expect(byName.set_campaign_identity.description).toContain("replacing any choice made with set_campaign_sender_email_addresses");
    expect(client.getInstructions()).toContain("with a single one, ask nothing; with none, tell the user that an email address must be connected before launch");
  });

  describe("list_identity_email_addresses", () => {
    it("GETs the addresses of the identity and offers only the connected ones", async () => {
      apiAnswers(200, {
        identityId: IDENTITY_ID,
        identityName: "Léa Martin",
        limits: { maxSlotsPerId: 5, usedSlots: 3, remainingSlots: 2, canAddEmailAccount: true },
        emailSlots: [
          { slotId: ADDRESS_A, email: "lea@acme.com", provider: "GOOGLE", active: true, hasPendingChange: false, canReconnect: false },
          { slotId: ADDRESS_B, email: "lea.martin@acme.com", provider: "GOOGLE", active: true, hasPendingChange: false, canReconnect: false },
          { slotId: ADDRESS_C, email: "old@acme.com", provider: "OUTLOOK", active: false, hasPendingChange: false, canReconnect: true },
        ],
      });

      const result = await callTool(client, "list_identity_email_addresses", { identityId: IDENTITY_ID });

      expect(result.isError).toBeFalsy();
      const [request] = flowCalls();
      expect(request.method).toBe("GET");
      expect(new URL(request.url).pathname).toBe(`/flow/identities/${IDENTITY_ID}/email-slots`);
      expect(result.content[0].text).toContain('"email": "lea@acme.com"');
      expect(result.content[0].text).toContain('"email": "lea.martin@acme.com"');
      expect(result.content[0].text).not.toContain("old@acme.com");
      expect(result.content[0].text).toContain(`"id": "${ADDRESS_A}"`);
      expect(result.content[0].text).toContain('"disconnectedCount": 1');
      expect(result.content[0].text).not.toContain("limits");
    });

    it("reports an unknown identity as an error", async () => {
      apiAnswers(404, { error: "Resource not found." });

      const result = await callTool(client, "list_identity_email_addresses", { identityId: IDENTITY_ID });

      expect(result.isError).toBe(true);
    });
  });

  describe("set_campaign_sender_email_addresses", () => {
    it("POSTs the chosen ids to the campaign settings and answers with the saved choice", async () => {
      apiAnswers(200, {
        statusCode: 200,
        data: {
          id: CAMPAIGN_ID,
          name: "Q4 outreach",
          identityId: IDENTITY_ID,
          senderEmailAddressesCount: 2,
          senderEmailAddressIds: [ADDRESS_A, ADDRESS_B],
          enrich: false,
        },
      });

      const result = await callTool(client, "set_campaign_sender_email_addresses", {
        campaignId: CAMPAIGN_ID,
        senderEmailAddressIds: [ADDRESS_A, ADDRESS_B],
      });

      expect(result.isError).toBeFalsy();
      const [request] = flowCalls();
      expect(request.method).toBe("POST");
      expect(new URL(request.url).pathname).toBe(`/flow/campaigns/${CAMPAIGN_ID}/settings`);
      expect(request.data).toEqual({ senderEmailAddressIds: [ADDRESS_A, ADDRESS_B] });
      expect(result.content[0].text).toContain("Campaign Sender Email Addresses Updated");
      expect(result.content[0].text).toContain(ADDRESS_B);
      expect(result.content[0].text).not.toContain("enrich");
    });

    it("refuses an empty choice before calling LGM", async () => {
      const result = await callTool(client, "set_campaign_sender_email_addresses", { campaignId: CAMPAIGN_ID, senderEmailAddressIds: [] });

      expect(result.isError).toBe(true);
      expect(mockedAxios).not.toHaveBeenCalled();
    });

    it("explains an address that is not a connected one of the campaign identity", async () => {
      apiAnswers(400, {
        error: "The sender email address is not available",
        errors: [{ code: "SENDER_EMAIL_ADDRESS_NOT_AVAILABLE", message: "The sender email address is not available" }],
      });

      const result = await callTool(client, "set_campaign_sender_email_addresses", { campaignId: CAMPAIGN_ID, senderEmailAddressIds: [ADDRESS_C] });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        "Error (400): The sender email addresses cannot be changed: The sender email address is not available — " +
          "choose among the connected addresses that list_identity_email_addresses returns for the campaign identity",
      );
    });

    it("explains that a launched campaign keeps its addresses", async () => {
      apiAnswers(400, {
        error: "Once started, you can not change the sender email addresses of a campaign",
        errors: [{ code: "CAMPAIGN_ALREADY_LAUNCHED", message: "The campaign has already been launched", status: "RUNNING" }],
      });

      const result = await callTool(client, "set_campaign_sender_email_addresses", { campaignId: CAMPAIGN_ID, senderEmailAddressIds: [ADDRESS_A] });

      expect(result.content[0].text).toContain("a launched campaign keeps its sender email addresses; duplicate_campaign creates a draft copy");
    });
  });
});
