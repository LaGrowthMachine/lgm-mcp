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

const LEAD_A = "64f0c2a1b3d4e5f6a7b8c9d1";
const LEAD_B = "64f0c2a1b3d4e5f6a7b8c9d2";
const LEAD_C = "64f0c2a1b3d4e5f6a7b8c9d3";
const WORKSPACE_ID = "64f0c2a1b3d4e5f6a7b8c9ff";

type AxiosConfig = { method: string; url: string; data?: Record<string, unknown>; timeout: number; headers: Record<string, string> };
type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };
type Row = {
  email?: string | null;
  linkedinUrl?: string | null;
  leadId?: string | null;
  firstname?: string;
  lastname?: string;
  companyName?: string;
  companyUrl?: string;
  from: string;
  leadIds: string[];
  result: string;
  reason?: string;
  candidateLeadIds?: string[];
  convertedToLeadRequest?: true;
  created: boolean;
};

const calls = (): AxiosConfig[] => mockedAxios.mock.calls.map(([config]) => config as AxiosConfig);
const row = (overrides: Partial<Row>): Row => ({
  email: null,
  linkedinUrl: null,
  leadId: null,
  from: "lead",
  leadIds: [],
  result: "UNSUBSCRIBED",
  created: false,
  ...overrides,
});
const apiAnswers = (data: Row[]) => {
  const count = (result: string) => data.filter((line) => line.result === result).length;
  mockedAxios.mockResolvedValue({
    status: 200,
    headers: {},
    data: {
      statusCode: 200,
      data,
      unsubscribed: count("UNSUBSCRIBED"),
      alreadyUnsubscribed: count("ALREADY_UNSUBSCRIBED"),
      notFound: count("NOT_FOUND"),
      ambiguous: count("AMBIGUOUS"),
      invalid: count("INVALID"),
      created: data.filter((line) => line.created).length,
      convertedToLeadRequest: data.filter((line) => line.convertedToLeadRequest).length,
    },
  });
};
const apiRefuses = (status: number, data: unknown) => mockedAxios.mockResolvedValue({ status, headers: {}, data });

const DESCRIPTION =
  "Unsubscribe one or more leads (up to 100) from the whole workspace (GDPR opt-out): no campaign will ever contact them again, on any channel. " +
  "Works for leads not yet in any campaign. `from: lead` (default) records the lead's own request, which your team cannot undo, even " +
  "for a lead your team had already unsubscribed: that decision becomes the lead's request; " +
  "`from: member` records a team decision, reversible in the app. An email or professional social network profile that matches no lead creates one, already " +
  "unsubscribed and outside any audience. A first name, last name and company only find an existing lead, never create one; when they " +
  "match several leads, nothing is unsubscribed: ask the user which one to unsubscribe, then call again with its leadId. Each new unsubscription triggers the workspace's \"lead unsubscribed\" Zapier zaps set to All " +
  "campaigns and, for a " +
  "lead linked to HubSpot or Pipedrive, its CRM action. Not a campaign tag: to tag a lead in one campaign, use set_lead_status. Confirm " +
  "with the user before calling.";

describe("unsubscribe_leads", () => {
  let client: Client;
  const call = async (args: Record<string, unknown>): Promise<ToolResult> =>
    (await client.callTool({ name: "unsubscribe_leads", arguments: args })) as ToolResult;
  const outcome = async (args: Record<string, unknown>) => {
    const result = await call(args);
    const text = result.content[0].text;
    const [heading, ...body] = text.split("\n\n");
    return { result, text, title: heading.replace(/^## /, ""), payload: JSON.parse(body.join("\n\n")) };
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

  beforeEach(() => mockedAxios.mockReset());

  it("states the side effects in its description, as decided by the PM", async () => {
    const { tools } = await client.listTools();

    expect(tools.find((tool) => tool.name === "unsubscribe_leads")?.description).toBe(DESCRIPTION);
  });

  it("sends the lines to the route, the workspace as a header, and lets the API apply its default origin", async () => {
    apiAnswers([row({ email: "jean@acme.com", leadIds: [LEAD_A] }), row({ leadId: LEAD_B, from: "member", leadIds: [LEAD_B] })]);
    await call({
      leads: [{ email: "jean@acme.com" }, { leadId: LEAD_B, from: "member" }],
      workspaceId: WORKSPACE_ID,
    });

    const [request] = calls();
    expect(calls()).toHaveLength(1);
    expect(request.method).toBe("POST");
    expect(new URL(request.url).pathname).toBe("/flow/leads/unsubscribe");
    expect(request.data).toEqual({ leads: [{ email: "jean@acme.com" }, { leadId: LEAD_B, from: "member" }] });
    expect(request.headers["X-LGM-Workspace"]).toBe(WORKSPACE_ID);
    expect(request.timeout).toBe(30_000);
  });

  it("returns one numbered row per line with the counts, without echoing the identifiers sent", async () => {
    apiAnswers([
      row({ email: "jean@acme.com", leadIds: [LEAD_A], created: true }),
      row({ email: "jean@acme.com", leadIds: [LEAD_A], result: "ALREADY_UNSUBSCRIBED" }),
    ]);
    const { title, payload, text } = await outcome({ leads: [{ email: "jean@acme.com" }, { email: "jean@acme.com" }] });

    expect(title).toBe("Leads Unsubscribed");
    expect(payload).toEqual({
      unsubscribed: 1,
      alreadyUnsubscribed: 1,
      convertedToLeadRequest: 0,
      notFound: 0,
      ambiguous: 0,
      invalid: 0,
      created: 1,
      data: [
        { line: 1, result: "UNSUBSCRIBED", leadIds: [LEAD_A], created: true },
        { line: 2, result: "ALREADY_UNSUBSCRIBED", leadIds: [LEAD_A], created: false },
      ],
    });
    ["jean@acme.com", "statusCode", '"from"', "null"].forEach((value) => expect(text).not.toContain(value));
  });

  it("lists every lead a line touched", async () => {
    apiAnswers([row({ email: "jean@acme.com", leadIds: [LEAD_A, LEAD_B] })]);
    const { payload } = await outcome({ leads: [{ email: "jean@acme.com" }] });

    expect(payload.data).toEqual([{ line: 1, result: "UNSUBSCRIBED", leadIds: [LEAD_A, LEAD_B], created: false }]);
  });

  it.each([
    ["an invalid line", row({ email: "acme.com", result: "INVALID", reason: "domain_not_allowed" })],
    ["a lead id not found", row({ leadId: LEAD_B, result: "NOT_FOUND" })],
  ])("says the leads were already unsubscribed when the other line is %s", async (_case, other) => {
    apiAnswers([row({ email: "jean@acme.com", leadIds: [LEAD_A], result: "ALREADY_UNSUBSCRIBED" }), other]);
    const { title, payload } = await outcome({ leads: [{ email: "jean@acme.com" }, { email: "other@acme.com" }] });

    expect(title).toBe("Leads Already Unsubscribed");
    expect(payload.hint).toBeDefined();
  });

  it("says the leads were already unsubscribed when every line was already unsubscribed", async () => {
    apiAnswers([row({ email: "jean@acme.com", leadIds: [LEAD_A], result: "ALREADY_UNSUBSCRIBED" })]);
    const { title, payload } = await outcome({ leads: [{ email: "jean@acme.com" }] });

    expect(title).toBe("Leads Already Unsubscribed");
    expect(payload.hint).toBeUndefined();
  });

  it("explains a lead id unknown in the workspace and where to find the right one", async () => {
    apiAnswers([row({ leadId: LEAD_B, result: "NOT_FOUND" })]);
    const { title, payload } = await outcome({ leads: [{ leadId: LEAD_B }] });

    expect(title).toBe("No Lead Unsubscribed");
    expect(payload.data).toEqual([{ line: 1, result: "NOT_FOUND", leadIds: [], created: false }]);
    expect(payload.hint).toContain("search_lead");
  });

  it("keeps the success title when some lines are not found", async () => {
    apiAnswers([row({ email: "jean@acme.com", leadIds: [LEAD_A] }), row({ leadId: LEAD_B, result: "NOT_FOUND" })]);
    const { title, payload } = await outcome({ leads: [{ email: "jean@acme.com" }, { leadId: LEAD_B }] });

    expect(title).toBe("Leads Unsubscribed");
    expect(payload.hint).toContain("search_lead");
  });

  it("returns an invalid line refused alone with its reason, next to the lines processed", async () => {
    apiAnswers([
      row({ email: "jean@acme.com", leadIds: [LEAD_A] }),
      row({ email: "acme.com", result: "INVALID", reason: "domain_not_allowed" }),
    ]);
    const { title, payload } = await outcome({ leads: [{ email: "jean@acme.com" }, { email: "acme.com" }] });

    expect(title).toBe("Leads Unsubscribed");
    expect(payload.invalid).toBe(1);
    expect(payload.data[1]).toEqual({ line: 2, result: "INVALID", reason: "domain_not_allowed", leadIds: [], created: false });
    expect(payload.hint).toContain("domain_not_allowed");
    expect(payload.hint).not.toContain("search_lead");
  });

  it("says no lead was unsubscribed when every line is invalid, the profile URL and its refusal in the MCP's words", async () => {
    apiAnswers([row({ linkedinUrl: "linkedin.com/in/undefined", result: "INVALID", reason: "invalid_linkedin_url" })]);
    const { title, payload } = await outcome({ leads: [{ professionalSocialNetworkUrl: "linkedin.com/in/undefined" }] });

    expect(calls()[0].data).toEqual({ leads: [{ linkedinUrl: "linkedin.com/in/undefined" }] });
    expect(title).toBe("No Lead Unsubscribed");
    expect(payload.data).toEqual([
      { line: 1, result: "INVALID", reason: "invalid_professional_social_network_url", leadIds: [], created: false },
    ]);
    expect(payload.hint).toContain("INVALID");
    expect(payload.hint).not.toContain("domain");
  });

  it("relays the validation message of a malformed call as is", async () => {
    apiRefuses(400, { error: '"leads[0].email" must be a string' });
    const result = await call({ leads: [{ email: "jean@acme.com" }] });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Error (400): "leads[0].email" must be a string');
  });

  it("does not hide a refusal of API access behind an input error", async () => {
    apiRefuses(400, { error: "Please upgrade to create an apikey" });
    const result = await call({ leads: [{ email: "jean@acme.com" }] });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Error (400): This feature is not available on your account.");
  });

  it("relays a refusal of the member's rights", async () => {
    apiRefuses(403, { error: "You are not allowed to do this action", code: "UNAUTHORIZE" });
    const result = await call({ leads: [{ email: "jean@acme.com" }] });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("You are not allowed to do this action");
  });

  it("does not retry a server error on its own, and says a new call is safe since LGM answered", async () => {
    apiRefuses(503, {});
    const result = await call({ leads: [{ email: "jean@acme.com" }] });

    expect(calls()).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("LGM answered, so this call has ended: calling unsubscribe_leads again with the same values is safe");
    expect(result.content[0].text).toContain("an ALREADY_UNSUBSCRIBED line means its leads are unsubscribed");
  });

  // Public doc: never send a call again while the first one may still be running, an unknown address could be created twice.
  const MAY_STILL_RUN =
    "the call may still be running on LGM's side: tell the user, and do not call unsubscribe_leads again for these leads on your " +
    "own, since a second call while the first one may still be running could create the same unknown lead twice. Call again with " +
    "the same values only if the user asks, once the first call has had time to finish";

  it("forbids a call while the first one may still run after a timeout, and says nothing about it being safe", async () => {
    jest.mocked(axios.isAxiosError).mockReturnValueOnce(true);
    mockedAxios.mockRejectedValue(Object.assign(new Error("timeout of 30000ms exceeded"), { code: "ECONNABORTED" }));
    const result = await call({ leads: [{ email: "jean@acme.com" }] });

    expect(calls()).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      `Error (408): LGM did not answer in time — ${MAY_STILL_RUN}: an ALREADY_UNSUBSCRIBED line means its leads are unsubscribed.`,
    );
    expect(result.content[0].text).not.toContain("is safe");
    expect(result.content[0].text).not.toContain("get_conversation_messages");
  });

  it.each([502, 504])("treats a %i from the gateway like a timeout, since LGM may still be processing behind it", async (status) => {
    apiRefuses(status, "<html>Bad Gateway</html>");
    const result = await call({ leads: [{ email: "jean@acme.com" }] });

    expect(calls()).toHaveLength(1);
    expect(result.content[0].text).toContain(MAY_STILL_RUN);
    expect(result.content[0].text).not.toContain("is safe");
  });

  it("handles a cut connection like a timeout, since the leads may have been unsubscribed", async () => {
    mockedAxios.mockRejectedValue(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
    const result = await call({ leads: [{ email: "jean@acme.com" }] });

    expect(calls()).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("socket hang up");
    expect(result.content[0].text).toContain(MAY_STILL_RUN);
    expect(result.content[0].text).not.toContain("is safe");
  });

  it.each([
    ["no line", { leads: [] }],
    ["101 lines", { leads: Array.from({ length: 101 }, (_, index) => ({ email: `lead${index}@acme.com` })) }],
    ["an unknown origin", { leads: [{ email: "jean@acme.com", from: "robot" }] }],
    ["an unknown field", { leads: [{ email: "jean@acme.com", form: "member" }] }],
    ["a line that is not an object", { leads: ["jean@acme.com"] }],
    ["a name over 255 characters", { leads: [{ firstname: "a".repeat(256), lastname: "Martin", companyName: "Acme" }] }],
    ["a name that is not a string", { leads: [{ firstname: 42, lastname: "Martin", companyName: "Acme" }] }],
  ])("refuses %s without calling the API", async (_case, args) => {
    const result = await call(args);

    expect(result.isError).toBe(true);
    expect(mockedAxios).not.toHaveBeenCalled();
  });

  it("refuses a line's profile URL under its name before the vocabulary, with its new name, without calling the API", async () => {
    const result = await call({ leads: [{ linkedinUrl: "https://www.linkedin.com/in/jean" }] });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Unknown argument: use professionalSocialNetworkUrl");
    expect(mockedAxios).not.toHaveBeenCalled();
  });

  describe("a line by name", () => {
    const PAUL = { firstname: "Paul", lastname: "Durand", companyName: "Acme" };

    it("sends the name fields as given, next to the other lines", async () => {
      apiAnswers([row({ ...PAUL, leadIds: [LEAD_A] }), row({ email: "jean@acme.com", leadIds: [LEAD_B] })]);
      await call({ leads: [{ ...PAUL, companyUrl: "https://acme.com" }, { email: "jean@acme.com" }] });

      expect(calls()[0].data).toEqual({ leads: [{ ...PAUL, companyUrl: "https://acme.com" }, { email: "jean@acme.com" }] });
    });

    it("unsubscribes the one lead found, without echoing the name", async () => {
      apiAnswers([row({ ...PAUL, leadIds: [LEAD_A] })]);
      const { title, payload, text } = await outcome({ leads: [PAUL] });

      expect(title).toBe("Leads Unsubscribed");
      expect(payload.data).toEqual([{ line: 1, result: "UNSUBSCRIBED", leadIds: [LEAD_A], created: false }]);
      ["Paul", "Durand", "Acme"].forEach((value) => expect(text).not.toContain(value));
    });

    it("returns the candidates of an ambiguous name and asks the user to choose one, then to call again with its leadId", async () => {
      apiAnswers([
        row({ ...PAUL, result: "AMBIGUOUS", reason: "several_leads_match", candidateLeadIds: [LEAD_A, LEAD_B] }),
        row({ email: "jean@acme.com", leadIds: [LEAD_C], result: "ALREADY_UNSUBSCRIBED" }),
      ]);
      const { title, payload, text } = await outcome({ leads: [PAUL, { email: "jean@acme.com" }] });

      expect(title).toBe("Leads Already Unsubscribed");
      expect(payload.ambiguous).toBe(1);
      expect(payload.data[0]).toEqual({
        line: 1,
        result: "AMBIGUOUS",
        reason: "several_leads_match",
        leadIds: [],
        candidateLeadIds: [LEAD_A, LEAD_B],
        created: false,
      });
      expect(payload.data[1]).not.toHaveProperty("candidateLeadIds");
      expect(payload.hint).toContain("ask which one to unsubscribe, then call again with its leadId");
      expect(payload.hint).toContain("search_lead with that leadId");
      expect(payload.hint).not.toContain("names a leadId that is not in this workspace");
      ["Paul", "Durand", "Acme"].forEach((value) => expect(text).not.toContain(value));
    });

    it("says no lead was unsubscribed when the only line is ambiguous", async () => {
      apiAnswers([row({ ...PAUL, result: "AMBIGUOUS", reason: "several_leads_match", candidateLeadIds: [LEAD_A, LEAD_B] })]);
      const { title } = await outcome({ leads: [PAUL] });

      expect(title).toBe("No Lead Unsubscribed");
    });

    it("explains a name that matches no lead, without the hint meant for an unknown lead id", async () => {
      apiAnswers([row({ ...PAUL, result: "NOT_FOUND", reason: "name_not_found" })]);
      const { title, payload } = await outcome({ leads: [PAUL] });

      expect(title).toBe("No Lead Unsubscribed");
      expect(payload.data).toEqual([{ line: 1, result: "NOT_FOUND", reason: "name_not_found", leadIds: [], created: false }]);
      expect(payload.hint).toContain("nothing was created for it: send the person's email or professional social network profile URL instead");
      expect(payload.hint).not.toContain("names a leadId that is not in this workspace");
      expect(payload.hint).not.toContain("AMBIGUOUS");
    });

    it("gives both hints when a lead id and a name are not found", async () => {
      apiAnswers([row({ ...PAUL, result: "NOT_FOUND", reason: "name_not_found" }), row({ leadId: LEAD_B, result: "NOT_FOUND" })]);
      const { payload } = await outcome({ leads: [PAUL, { leadId: LEAD_B }] });

      expect(payload.hint).toContain("name_not_found means");
      expect(payload.hint).toContain("names a leadId that is not in this workspace");
    });

    it("returns an incomplete name as an invalid line", async () => {
      apiAnswers([row({ firstname: "Paul", lastname: "Durand", result: "INVALID", reason: "incomplete_name" })]);
      const { payload } = await outcome({ leads: [{ firstname: "Paul", lastname: "Durand" }] });

      expect(payload.data).toEqual([{ line: 1, result: "INVALID", reason: "incomplete_name", leadIds: [], created: false }]);
      expect(payload.hint).toContain("An INVALID line was refused alone");
    });
  });

  it("sends a malformed lead id to the API, which refuses that line alone and processes the others", async () => {
    apiAnswers([row({ leadId: "123", result: "INVALID", reason: "invalid_lead_id" }), row({ email: "jean@acme.com", leadIds: [LEAD_A] })]);
    const { title, payload } = await outcome({ leads: [{ leadId: "123" }, { email: "jean@acme.com" }] });

    expect(calls()[0].data).toEqual({ leads: [{ leadId: "123" }, { email: "jean@acme.com" }] });
    expect(title).toBe("Leads Unsubscribed");
    expect(payload.data[0]).toEqual({ line: 1, result: "INVALID", reason: "invalid_lead_id", leadIds: [], created: false });
  });

  describe("a team decision turned into the lead's own request", () => {
    it("says so in the description of from", async () => {
      const { tools } = await client.listTools();
      const schema = tools.find((tool) => tool.name === "unsubscribe_leads")?.inputSchema as unknown as {
        properties: { leads: { items: { properties: { from: { description: string } } } } };
      };

      expect(schema.properties.leads.items.properties.from.description).toContain(
        "A lead the team had already unsubscribed becomes unsubscribed at its own request, which cannot be undone either.",
      );
    });

    it("does not say nothing changed when the only change is a conversion", async () => {
      apiAnswers([row({ email: "paul@acme.com", leadIds: [LEAD_A], result: "ALREADY_UNSUBSCRIBED", convertedToLeadRequest: true })]);
      const { title, payload } = await outcome({ leads: [{ email: "paul@acme.com" }] });

      expect(title).toBe("Leads Now Unsubscribed at Their Own Request");
      expect(payload.convertedToLeadRequest).toBe(1);
      expect(payload.data).toEqual([
        { line: 1, result: "ALREADY_UNSUBSCRIBED", leadIds: [LEAD_A], created: false, convertedToLeadRequest: true },
      ]);
      expect(payload.hint).toBe(
        "A line with convertedToLeadRequest had already been unsubscribed by a decision of your team: it is now recorded as the lead's " +
          "own request, and nobody in your team can resubscribe that lead from the app anymore. Tell the user.",
      );
    });

    it("keeps the success title and still reports the conversion next to a new unsubscription", async () => {
      apiAnswers([
        row({ email: "jean@acme.com", leadIds: [LEAD_B] }),
        row({ email: "paul@acme.com", leadIds: [LEAD_A], result: "ALREADY_UNSUBSCRIBED", convertedToLeadRequest: true }),
      ]);
      const { title, payload } = await outcome({ leads: [{ email: "jean@acme.com" }, { email: "paul@acme.com" }] });

      expect(title).toBe("Leads Unsubscribed");
      expect(payload.data[0]).not.toHaveProperty("convertedToLeadRequest");
      expect(payload.data[1].convertedToLeadRequest).toBe(true);
      expect(payload.hint).toContain("nobody in your team can resubscribe that lead from the app anymore");
    });

    it("says nothing about a conversion when there is none", async () => {
      apiAnswers([row({ email: "paul@acme.com", leadIds: [LEAD_A], result: "ALREADY_UNSUBSCRIBED" })]);
      const { title, payload, text } = await outcome({ leads: [{ email: "paul@acme.com" }] });

      expect(title).toBe("Leads Already Unsubscribed");
      expect(payload.convertedToLeadRequest).toBe(0);
      expect(text).not.toContain('"convertedToLeadRequest": true');
      expect(payload.hint).toBeUndefined();
    });
  });

  it("accepts 100 lines in one call", async () => {
    const leads = Array.from({ length: 100 }, (_, index) => ({ email: `lead${index}@acme.com` }));
    apiAnswers(leads.map((lead) => row({ email: lead.email, leadIds: [LEAD_A] })));
    const { title, payload } = await outcome({ leads });

    expect(title).toBe("Leads Unsubscribed");
    expect(payload.data).toHaveLength(100);
    expect(payload.data[99].line).toBe(100);
  });
});
