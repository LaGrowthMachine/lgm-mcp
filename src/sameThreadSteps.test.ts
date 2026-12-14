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
const OPENING_STEP_ID = "c8e1f2d3-0000-4e5f-9a10-000000000001";
const FOLLOW_UP_STEP_ID = "c8e1f2d3-0000-4e5f-9a10-000000000002";

type ToolResult = { content: Array<{ text: string }>; isError?: boolean };

const answer = (data: unknown) => ({ status: 200, data, headers: {} });
const payloadOf = (result: ToolResult): Record<string, unknown> & { data: Array<Record<string, unknown>> } =>
  JSON.parse(result.content[0].text.replace(/^## .*\n\n/, ""));

describe("the tools that tell Claude which emails are follow-ups sent in the same thread", () => {
  let client: Client;
  const call = async (name: string, args: Record<string, unknown>): Promise<ToolResult> =>
    (await client.callTool({ name, arguments: args })) as ToolResult;

  beforeAll(async () => {
    process.env.LGM_API_KEY = "lgmc_test";
    process.env.LGM_DISABLE_TELEMETRY = "true";
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createMcpServer().connect(serverTransport);
    client = new Client({ name: "test", version: "0" });
    await client.connect(clientTransport);
  });

  beforeEach(() => {
    mockedAxios.mockReset();
  });

  it("get_campaign_steps returns which email step is a follow-up sent in the same thread and the steps around each one, and nothing else than its allowed fields", async () => {
    const stepsAround = (noReplyAfter5Days: Record<string, unknown>) => [
      {
        stepId: OPENING_STEP_ID, type: "EMAIL_SEND", channel: "EMAIL", position: 1, hasMessage: true, templateId: "t1", sameThread: false,
        previousSteps: [{ stepId: "START", conditions: [], via: [] }],
        nextSteps: [{ stepId: FOLLOW_UP_STEP_ID, conditions: [noReplyAfter5Days], via: [] }],
      },
      {
        stepId: FOLLOW_UP_STEP_ID, type: "EMAIL_SEND", channel: "EMAIL", position: 2, hasMessage: true, templateId: "t2", sameThread: true,
        previousSteps: [{ stepId: OPENING_STEP_ID, conditions: [noReplyAfter5Days], via: [] }],
        nextSteps: [],
      },
    ];
    const [openingStep, followUpStep] = stepsAround({ type: "IF_AFTER_DELAY", condition: "LINKEDIN_HAS_NOT_REPLY", delayMinutes: 7200 });
    mockedAxios.mockResolvedValue(
      answer({ statusCode: 200, total: 2, data: [{ ...openingStep, internalNote: "x" }, { ...followUpStep, internalNote: "x" }] }),
    );

    const result = await call("get_campaign_steps", { campaignId: CAMPAIGN_ID });

    expect(payloadOf(result)).toEqual({
      total: 2,
      data: stepsAround({ type: "IF_AFTER_DELAY", condition: "PROFESSIONAL_SOCIAL_NETWORK_HAS_NOT_REPLY", delayMinutes: 7200 }),
    });
  });

  it("get_campaign_messages returns each message with its step, its position and whether it is sent in the same thread, and nothing else than its allowed fields", async () => {
    const followUp = {
      id: "t2",
      stepId: FOLLOW_UP_STEP_ID,
      position: 2,
      type: "TEXT",
      channel: "EMAIL",
      contentHtml: "<span>Je me permets de relancer.</span>",
      subjectHtml: "Ancien objet",
      newHtml: "<p>Je me permets de relancer.</p>",
      subjectNewHtml: "<p>Ancien objet</p>",
      sameThread: true,
      order: 0,
    };
    const withoutStep = { id: "t9", stepId: null, position: null, type: "TEXT", channel: "EMAIL", newHtml: "<p>Ancien message</p>", sameThread: false, order: 1 };
    mockedAxios.mockResolvedValue(
      answer({ statusCode: 200, total: 2, data: [{ ...followUp, active: true }, { ...withoutStep, active: true }] }),
    );

    const result = await call("get_campaign_messages", { campaignId: CAMPAIGN_ID });

    expect(payloadOf(result)).toEqual({ total: 2, data: [followUp, withoutStep] });
  });

  it("get_campaign_messages still answers when the API does not return the step of a message", async () => {
    mockedAxios.mockResolvedValue(
      answer({ statusCode: 200, total: 1, data: [{ id: "t1", type: "TEXT", channel: "EMAIL", newHtml: "<p>Bonjour</p>", order: 0 }] }),
    );

    const result = await call("get_campaign_messages", { campaignId: CAMPAIGN_ID });

    expect(result.isError).toBeFalsy();
    expect(payloadOf(result).data[0]).toEqual({ id: "t1", type: "TEXT", channel: "EMAIL", newHtml: "<p>Bonjour</p>", order: 0 });
  });
});
