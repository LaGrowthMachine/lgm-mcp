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

const IDENTITY_ID = "64f0c2a1b3d4e5f6a7b8c9d0";
const MEMBER_ID = "64f0c2a1b3d4e5f6a7b8c9d1";
const LEAD_ID = "64f0c2a1b3d4e5f6a7b8c9d2";
type ToolResult = { content: Array<{ text: string }>; isError?: boolean };

const SOCIAL = {
  channel: "PROFESSIONAL_SOCIAL_NETWORK",
  identityId: IDENTITY_ID,
  memberId: MEMBER_ID,
  leadId: LEAD_ID,
  message: "Free for a call Tuesday?",
};
const EMAIL = {
  channel: "EMAIL",
  identityId: IDENTITY_ID,
  leadId: LEAD_ID,
  html: "<p>See you Tuesday</p>",
  message: "See you Tuesday",
  subject: "Our call",
};

describe("send_message sends on the route of its channel", () => {
  let client: Client;
  const call = async (args: Record<string, unknown>): Promise<ToolResult> =>
    (await client.callTool({ name: "send_message", arguments: args })) as ToolResult;
  const sent = () => {
    expect(mockedAxios).toHaveBeenCalledTimes(1);
    const [config] = mockedAxios.mock.calls[0];
    return { method: config.method, path: new URL(config.url).pathname, body: config.data };
  };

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
    mockedAxios.mockResolvedValue({ status: 200, data: { lead: { id: LEAD_ID, firstname: "Jane" } }, headers: {} });
  });

  it("PROFESSIONAL_SOCIAL_NETWORK posts the message to /inbox/linkedin", async () => {
    const result = await call({ ...SOCIAL, attachments: ["https://files.example/a.pdf"] });

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain("Message Sent");
    expect(sent()).toEqual({
      method: "POST",
      path: "/flow/inbox/linkedin",
      body: {
        identityId: IDENTITY_ID,
        memberId: MEMBER_ID,
        leadId: LEAD_ID,
        message: "Free for a call Tuesday?",
        attachments: ["https://files.example/a.pdf"],
      },
    });
  });

  it("PROFESSIONAL_SOCIAL_NETWORK sends a voice note to a profile URL", async () => {
    const { leadId: _leadId, message: _message, ...rest } = SOCIAL;
    await call({ ...rest, professionalSocialNetworkUrl: "https://www.linkedin.com/in/jane", audioUrl: "https://files.example/v.mp3" });

    expect(sent().body).toEqual({
      identityId: IDENTITY_ID,
      memberId: MEMBER_ID,
      linkedinUrl: "https://www.linkedin.com/in/jane",
      audioUrl: "https://files.example/v.mp3",
    });
  });

  it("email posts html and message as the two bodies to /inbox/email", async () => {
    const result = await call({ ...EMAIL, cc: "boss@acme.com" });

    expect(result.isError).toBeFalsy();
    expect(sent()).toEqual({
      method: "POST",
      path: "/flow/inbox/email",
      body: {
        message: { html: "<p>See you Tuesday</p>", text: "See you Tuesday" },
        identityId: IDENTITY_ID,
        leadId: LEAD_ID,
        subject: "Our call",
        cc: "boss@acme.com",
      },
    });
  });

  it("email replies in the last thread to a lead found by its address", async () => {
    const { leadId: _leadId, subject: _subject, ...rest } = EMAIL;
    await call({ ...rest, leadEmail: "jane@acme.com", replyInLastThread: true });

    expect(sent().body).toEqual({
      message: { html: "<p>See you Tuesday</p>", text: "See you Tuesday" },
      identityId: IDENTITY_ID,
      leadEmail: "jane@acme.com",
      replyInLastThread: true,
    });
  });

  // Each channel sends its own fields: another channel's is dropped and the message goes out without it.
  const SENT = {
    PROFESSIONAL_SOCIAL_NETWORK: {
      method: "POST",
      path: "/flow/inbox/linkedin",
      body: { identityId: IDENTITY_ID, memberId: MEMBER_ID, leadId: LEAD_ID, message: "Free for a call Tuesday?" },
    },
    EMAIL: {
      method: "POST",
      path: "/flow/inbox/email",
      body: { message: { html: "<p>See you Tuesday</p>", text: "See you Tuesday" }, identityId: IDENTITY_ID, leadId: LEAD_ID, subject: "Our call" },
    },
  };

  it.each([
    ["EMAIL", "attachments", ["https://files.example/a.pdf"]],
    ["EMAIL", "audioUrl", "https://files.example/v.mp3"],
    ["EMAIL", "memberId", MEMBER_ID],
    ["EMAIL", "professionalSocialNetworkUrl", "https://www.linkedin.com/in/jane"],
    ["PROFESSIONAL_SOCIAL_NETWORK", "subject", "Our call"],
    ["PROFESSIONAL_SOCIAL_NETWORK", "cc", "boss@acme.com"],
    ["PROFESSIONAL_SOCIAL_NETWORK", "bcc", "boss@acme.com"],
    ["PROFESSIONAL_SOCIAL_NETWORK", "leadEmail", "jane@acme.com"],
    ["PROFESSIONAL_SOCIAL_NETWORK", "html", "<p>Hi</p>"],
    ["PROFESSIONAL_SOCIAL_NETWORK", "replyInLastThread", true],
    ["PROFESSIONAL_SOCIAL_NETWORK", "replyToMessageId", "m1"],
  ] as const)("channel %s drops %s, a field of another channel, and sends", async (channel, field, value) => {
    const result = await call({ ...(channel === "EMAIL" ? EMAIL : SOCIAL), [field]: value });

    expect(result.isError).toBeFalsy();
    expect(sent()).toEqual(SENT[channel]);
  });

  const omit = (args: Record<string, unknown>, ...keys: string[]) =>
    Object.fromEntries(Object.entries(args).filter(([key]) => !keys.includes(key)));

  it.each([
    ["PROFESSIONAL_SOCIAL_NETWORK without memberId", omit(SOCIAL, "memberId"), "Provide memberId (from list_members)."],
    ["PROFESSIONAL_SOCIAL_NETWORK without lead", omit(SOCIAL, "leadId"), "Provide either leadId or professionalSocialNetworkUrl."],
    ["PROFESSIONAL_SOCIAL_NETWORK without message or audioUrl", omit(SOCIAL, "message"), "Provide either message or audioUrl."],
    ["EMAIL without html", omit(EMAIL, "html"), "Provide both html and message (the plain-text body)."],
    ["EMAIL without message", omit(EMAIL, "message"), "Provide both html and message (the plain-text body)."],
    ["EMAIL without lead", omit(EMAIL, "leadId"), "Provide either leadId or leadEmail."],
    [
      "email without subject, replyToMessageId or replyInLastThread",
      omit(EMAIL, "subject"),
      "Provide one of: subject (for a new email), replyToMessageId, or replyInLastThread=true.",
    ],
  ])("refuses %s before any API call", async (_case, args, error) => {
    const result = await call(args);

    expect(mockedAxios).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(error);
  });

  it("refuses a channel it does not know", async () => {
    const result = await call({ ...SOCIAL, channel: "sms" });

    expect(mockedAxios).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
  });
});
