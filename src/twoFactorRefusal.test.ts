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

const WORKSPACE_ID = "64f0c2a1b3d4e5f6a7b8c9d0";

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };
type AxiosConfig = { method: string; url: string; data?: unknown; headers: Record<string, string> };

const connectClient = async (): Promise<Client> => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(serverTransport);
  const client = new Client({ name: "two-factor-refusal-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
};

const callTool = async (client: Client, name: string, args: Record<string, unknown>): Promise<ToolResult> =>
  (await client.callTool({ name, arguments: args })) as ToolResult;

const flowCalls = (): AxiosConfig[] => mockedAxios.mock.calls.map(([config]) => config as AxiosConfig);

const apiAnswers = (status: number, data: unknown) => mockedAxios.mockResolvedValue({ status, data, headers: {} });

const refusedForStaleProof = () =>
  apiAnswers(403, {
    error: "Two-factor verification required",
    twoFactorRequired: true,
    reason: "impersonate",
    errors: [{ code: "TWO_FACTOR_REQUIRED", message: "Two-factor verification required", reason: "impersonate" }],
  });

const NOT_ENROLLED_MESSAGE =
  "Two-factor authentication is required to reach another workspace. Enable it in the LGM app, under Settings then Security, then try again.";

const refusedForNoEnrolment = () =>
  apiAnswers(403, {
    error: NOT_ENROLLED_MESSAGE,
    errors: [{ code: "TWO_FACTOR_NOT_ENROLLED", message: NOT_ENROLLED_MESSAGE }],
  });

describe("un refus de second facteur sur n importe quel tool", () => {
  let client: Client;

  beforeAll(async () => {
    client = await connectClient();
  });

  beforeEach(() => {
    mockedAxios.mockReset();
  });

  // Regle 4.2(b) de l'annuaire ChatGPT : le connecteur ne sollicite jamais de code MFA/OTP.
  it("interdit de demander un code et renvoie vers l app LGM, en un seul appel a l API", async () => {
    refusedForStaleProof();

    const result = await callTool(client, "list_campaigns", { workspaceId: WORKSPACE_ID });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Do NOT ask for a code");
    expect(result.content[0].text).toContain("LGM app");
    expect(result.content[0].text).not.toContain("verify_two_factor");
    expect(flowCalls()).toHaveLength(1);
  });

  // LAGM-17361 : la preuve se fait sur une page LGM, dont lgm-apis joint le lien au refus.
  it("donne le lien de la page LGM quand le refus en porte un, sans jamais demander de code", async () => {
    const verifyUrl = "https://app.lagrowthmachine.com/mcp-2fa?connection=3f2b8c1e-9a4d-4e7b-b6c2-1d5e8f0a7c93";
    apiAnswers(403, {
      error: "Two-factor verification required",
      errors: [{ code: "TWO_FACTOR_REQUIRED", message: "Two-factor verification required", reason: "impersonate", verifyUrl }],
    });

    const result = await callTool(client, "list_campaigns", { workspaceId: WORKSPACE_ID });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(verifyUrl);
    expect(result.content[0].text).toContain("Do NOT ask for a code");
    expect(result.content[0].text).not.toContain("LGM app instead");
  });

  it("ignore un lien qui n est pas en https", async () => {
    apiAnswers(403, {
      error: "Two-factor verification required",
      errors: [{ code: "TWO_FACTOR_REQUIRED", message: "Two-factor verification required", verifyUrl: "javascript:alert(1)" }],
    });

    const result = await callTool(client, "list_campaigns", { workspaceId: WORKSPACE_ID });

    expect(result.content[0].text).not.toContain("javascript:");
    expect(result.content[0].text).toContain("LGM app instead");
  });

  it("vaut pour tout tool, le refus venant de l authentification et non d un controller", async () => {
    refusedForStaleProof();

    const result = await callTool(client, "list_audiences", { workspaceId: WORKSPACE_ID });

    expect(result.content[0].text).toContain("Do NOT ask for a code");
  });

  it("vaut aussi pour les tools qui detaillent leurs propres refus", async () => {
    refusedForStaleProof();

    const result = await callTool(client, "pause_campaign", { workspaceId: WORKSPACE_ID, campaignId: "64f0c2a1b3d4e5f6a7b8c9d1" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Do NOT ask for a code");
  });

  it("interdit de demander un code quand le compte n est pas enrole", async () => {
    refusedForNoEnrolment();

    const result = await callTool(client, "list_campaigns", { workspaceId: WORKSPACE_ID });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Settings then Security");
    expect(result.content[0].text).toContain("Do NOT ask for a code");
    expect(result.content[0].text).not.toContain("verify_two_factor");
  });

  it.each([
    ["enrich_lead", { workspaceId: WORKSPACE_ID, leadId: "64f0c2a1b3d4e5f6a7b8c9d1", enrichType: "PHONE_ENRICH" }],
    ["enrich_post", { workspaceId: WORKSPACE_ID, postUrl: "https://www.linkedin.com/posts/someone_activity-1" }],
  ])("fait passer le refus avant l apercu du cout de %s, qui ne rend plus un solde inconnu", async (tool, args) => {
    refusedForStaleProof();

    const result = await callTool(client, tool, args);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Do NOT ask for a code");
    expect(result.content[0].text).not.toContain("Balance unknown");
    expect(result.content[0].text).not.toContain("confirmation required");
  });

  it("interdit aussi de demander un code dans l apercu du cout quand le compte n est pas enrole", async () => {
    refusedForNoEnrolment();

    const result = await callTool(client, "enrich_lead", { workspaceId: WORKSPACE_ID, leadId: "64f0c2a1b3d4e5f6a7b8c9d1" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Do NOT ask for a code");
    expect(result.content[0].text).not.toContain("Balance unknown");
  });

  it("garde l apercu sans solde quand /credits tombe pour une autre raison", async () => {
    apiAnswers(500, { error: "Internal error" });

    const result = await callTool(client, "enrich_lead", { workspaceId: WORKSPACE_ID, leadId: "64f0c2a1b3d4e5f6a7b8c9d1" });

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain("Balance unknown");
  });

  it("laisse les autres refus 403 inchanges", async () => {
    apiAnswers(403, { error: "Something else entirely" });

    const result = await callTool(client, "list_campaigns", { workspaceId: WORKSPACE_ID });

    expect(result.content[0].text).toBe("Error (403): Something else entirely");
  });
});

describe("verify_two_factor", () => {
  it("n est plus expose : aucun tool ne prend de code d authentification", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name)).not.toContain("verify_two_factor");
    expect(JSON.stringify(tools)).not.toMatch(/authenticator|recovery code/i);
  });
});
