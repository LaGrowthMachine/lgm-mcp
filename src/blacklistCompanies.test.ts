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
const mockedAxios = axios as unknown as jest.Mock & { isAxiosError: jest.Mock };

const WORKSPACE_ID = "64f0c2a1b3d4e5f6a7b8c9ff";
const RETRY_IS_SAFE =
  "calling blacklist_companies again with the same values is safe and returns the outcome; entries already on the blacklist answer ALREADY_EXCLUDED.";

type AxiosConfig = { method: string; url: string; data?: Record<string, unknown>; timeout: number; headers: Record<string, string> };
type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };

const calls = (): AxiosConfig[] => mockedAxios.mock.calls.map(([config]) => config as AxiosConfig);
const apiAnswers = (status: number, data: unknown) => mockedAxios.mockResolvedValue({ status, data, headers: {} });

const ADD_RESPONSE = {
  statusCode: 200,
  data: [
    { value: "https://www.Acme.com/fr", normalizedValue: "acme.com", result: "ADDED", internalId: "6750c0ffee0000000000abcd" },
    { value: "gmail.com", normalizedValue: "gmail.com", result: "REFUSED", reason: "public_email_domain" },
    { value: "john@beta.com", result: "INVALID", reason: "email_not_allowed" },
  ],
  added: 1,
  alreadyExcluded: 0,
  invalid: 1,
  refused: 1,
  requestId: "req-42",
};

describe("blacklist_companies", () => {
  let client: Client;
  const call = async (args: Record<string, unknown>): Promise<ToolResult> =>
    (await client.callTool({ name: "blacklist_companies", arguments: args })) as ToolResult;
  const outcome = async (args: Record<string, unknown>) => {
    const result = await call(args);
    const [heading, ...body] = result.content[0].text.split("\n\n");
    return { result, title: heading.replace(/^## /, ""), payload: JSON.parse(body.join("\n\n")) };
  };

  beforeAll(async () => {
    process.env.LGM_API_KEY = "lgmc_test";
    process.env.LGM_DISABLE_TELEMETRY = "true";
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createMcpServer().connect(serverTransport);
    client = new Client({ name: "test", version: "0" });
    await client.connect(clientTransport);
  });

  afterAll(async () => {
    await client.close();
  });

  beforeEach(() => {
    mockedAxios.mockReset();
    mockedAxios.isAxiosError.mockReset();
  });

  it("adds the domains through the external route of the workspace", async () => {
    apiAnswers(200, ADD_RESPONSE);
    const { result, title, payload } = await outcome({
      domains: ["https://www.Acme.com/fr", "gmail.com", "john@beta.com"],
      workspaceId: WORKSPACE_ID,
    });

    const [request] = calls();
    expect(calls()).toHaveLength(1);
    expect(request.method).toBe("POST");
    expect(new URL(request.url).pathname).toBe("/flow/company-blacklist");
    expect(request.data).toEqual({ domains: ["https://www.Acme.com/fr", "gmail.com", "john@beta.com"] });
    expect(request.headers["X-LGM-Workspace"]).toBe(WORKSPACE_ID);
    expect(request.headers["x-lgm-integration"]).toBe("mcp");
    expect(request.timeout).toBe(30_000);
    expect(result.isError).toBeFalsy();
    expect(title).toBe("Companies Blacklisted");
    expect(payload).toEqual({
      added: 1,
      alreadyExcluded: 0,
      invalid: 1,
      refused: 1,
      data: [
        { value: "https://www.Acme.com/fr", normalizedValue: "acme.com", result: "ADDED" },
        { value: "gmail.com", normalizedValue: "gmail.com", result: "REFUSED", reason: "public_email_domain" },
        { value: "john@beta.com", result: "INVALID", reason: "email_not_allowed" },
      ],
    });
  });

  it("is the tool the server instructions route a whole company to, by its domain", () => {
    expect(client.getInstructions()).toContain(
      "To stop contacting a whole company (\"Ne contacte plus personne chez acme.com\", \"Blacklist our clients Acme and Beta Corp\") call blacklist_companies with its website or email domain:",
    );
  });

  it("takes domains only", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((candidate) => candidate.name === "blacklist_companies");
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual(["domains", "workspaceId"]);
    expect(tool?.inputSchema.required).toEqual(["domains"]);
    expect(tool?.description).not.toMatch(/company name/i);
  });

  it("does not announce a blacklisting when nothing was added", async () => {
    apiAnswers(200, {
      statusCode: 200,
      data: [{ value: "acme.com", normalizedValue: "acme.com", result: "ALREADY_EXCLUDED" }],
      added: 0,
      alreadyExcluded: 1,
      invalid: 0,
      refused: 0,
    });
    const { title, payload } = await outcome({ domains: ["acme.com"] });
    expect(title).toBe("No New Company Blacklisted");
    expect(payload.alreadyExcluded).toBe(1);
    expect(payload.data[0].result).toBe("ALREADY_EXCLUDED");
  });

  it("refuses an empty list without calling LGM", async () => {
    const result = await call({ domains: [] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Error: Send 1 to 100 domains per call: split a longer list into several calls.");
    expect(mockedAxios).not.toHaveBeenCalled();
  });

  it.each([
    ["no domains", {}],
    ["101 domains", { domains: Array.from({ length: 101 }, (_, index) => `d${index}.com`) }],
  ])("refuses %s without calling LGM", async (_label, args) => {
    const result = await call(args);
    expect(result.isError).toBe(true);
    expect(mockedAxios).not.toHaveBeenCalled();
  });

  it("never sends company names to LGM", async () => {
    apiAnswers(200, { statusCode: 200, data: [], added: 0, alreadyExcluded: 0, invalid: 0, refused: 0 });
    await call({ domains: ["acme.com"], companies: ["Acme"] });
    expect(calls()[0].data).toEqual({ domains: ["acme.com"] });
  });

  it("relays a malformed call refused by LGM", async () => {
    apiAnswers(400, { error: "domains must be an array of strings" });
    const result = await call({ domains: ["acme.com"] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Error (400): domains must be an array of strings");
  });

  it("relays a refused clearance", async () => {
    apiAnswers(403, { error: "You don't have the right to manage the workspace settings" });
    const result = await call({ domains: ["acme.com"] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Error (403): You don't have the right to manage the workspace settings");
  });

  it("does not replay a server error, and says a new call is safe", async () => {
    apiAnswers(502, "");
    const result = await call({ domains: ["acme.com"] });
    expect(calls()).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(`Error (502): LGM API unavailable. Please try again later. — ${RETRY_IS_SAFE}`);
  });

  it("after a timeout, asks to call again on the user's next message, without pointing to a conversation", async () => {
    mockedAxios.mockRejectedValue(Object.assign(new Error("timeout of 30000ms exceeded"), { code: "ECONNABORTED" }));
    mockedAxios.isAxiosError.mockReturnValue(true);
    const result = await call({ domains: ["acme.com"] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      "Error (408): LGM did not answer in time and may still be processing the request: tell the user, and call again on their next message, " +
        `not in this turn — ${RETRY_IS_SAFE}`,
    );
  });

  it("says a new call is safe after a network cut", async () => {
    mockedAxios.mockRejectedValue(new Error("socket hang up"));
    const result = await call({ domains: ["acme.com"] });
    expect(calls()).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(`Error: socket hang up — ${RETRY_IS_SAFE}`);
  });
});
