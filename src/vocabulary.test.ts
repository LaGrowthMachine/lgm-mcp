/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import axios from "axios";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { BIGQUERY_LOGS_GUIDE } from "./bigqueryGuide";
import { ARROW_CONDITIONS, LEAD_ATTRIBUTES_TO_CHECK, NODE_TYPES } from "./sequenceGraphContract";
import { createMcpServer } from "./server";
import { API_VALUES, CHANNEL_VALUES, fromApi, identifiersToApi, pathToApi, toApi } from "./vocabulary";
import { IDENTIFIER, keysAndValues } from "./vocabulary.testing";

jest.mock("axios");
const mockedAxios = axios as unknown as jest.Mock;

const ID = "64f0c2a1b3d4e5f6a7b8c9d0";
const STEP_ID = "59ae5c2d-961a-4eac-abe3-885652f7630c";

// Shapes of real lgm-apis answers observed on stable, ids and names replaced.
const API_PAYLOADS: Record<string, unknown> = {
  "get_campaign": {
    id: ID,
    name: "Q4 – LinkedIn draft",
    channels: ["LGM", "LINKEDIN"],
    preEnrichActivated: true,
    preEnrich: { linkedinEnrich: true, emailEnrich: true, phoneEnrich: false },
  },
  "get_campaign_stats": {
    replies: { contacted: 0, linkedinContacted: 0, emailContacted: 0, linkedinReplied: 0, linkedinContactedReplyPercent: 0 },
    channel: { email: { activated: false, sent: 0 }, linkedin: { activated: true, sent: 0 } },
  },
  "get_campaign_leads_stats": {
    leads: [{ id: ID, firstname: "Jane", linkedin_visit: 0, linkedin_dm_sent: 0, linkedin_audio_sent: 0, linkedin_replied: 0, email_sent: 0 }],
  },
  "list_identities": {
    identities: [{ id: ID, name: "Jo", linkedinConnected: true, isSalesNav: false, linkedinAccountType: "sales_navigator", linkedinReconnectRequired: false }],
  },
  "get_campaign_steps": {
    data: [
      {
        stepId: STEP_ID,
        type: "LINKEDIN_DIRECT_MESSAGE",
        channel: "LINKEDIN",
        templateName: "LINKEDIN message - step 5",
        previousSteps: [
          {
            stepId: "START",
            conditions: [{ type: "DURING_DELAY", condition: "LINKEDIN_ACCEPT_REQUEST-AND-LINKEDIN_HAS_NOT_REPLY", delayMinutes: 43200 }],
            via: ["LINKEDIN_ADD_CONTACT", "LGM_ADD_DELAY"],
          },
        ],
      },
    ],
  },
  "get_campaign_messages": {
    data: [
      {
        id: ID,
        channel: "LINKEDIN",
        contentHtml: "Hi {{firstname}}, saw your profile {{linkedinUrl}} on LinkedIn\n",
        newHtml: '<p>Hi <var name="firstname"/>, saw your profile <var name="linkedinUrl"/> on LinkedIn</p>',
      },
    ],
  },
  "search_lead": {
    lead: { id: ID, firstname: "LinkedIn", lastname: "Member", companyName: "LinkedIn", linkedinUrl: "https://www.linkedin.com/in/jane-doe" },
  },
  "get_lead_conversations": {
    data: [{ id: ID, channel: "LINKEDIN", lastMessagePreview: "Thanks for connecting on linkedin" }],
  },
  "launch refusal": {
    error: "The campaign uses LinkedIn but its identity is not connected to LinkedIn",
    errors: [{ code: "IDENTITY_NOT_CONNECTED_TO_LINKEDIN", message: "The campaign uses LinkedIn" }],
  },
  "enrich_lead": { linkedinProfile: { firstname: "Jane", linkedinId: "42", linkedinPublicId: "jane-doe" } },
  "save_identity_preference": { channel: "linkedin" },
};

describe("vocabulary: the API's LinkedIn identifiers ↔ the MCP's professional social network", () => {
  it.each(Object.entries(API_PAYLOADS))("comes back to the API's payload unchanged (%s)", (_tool, payload) => {
    expect(toApi(fromApi(payload))).toEqual(payload);
  });

  it.each(Object.entries(API_PAYLOADS))("leaves LinkedIn only in free text, names and URLs (%s)", (_tool, payload) => {
    const identifiers = keysAndValues(fromApi(payload)).filter((value) => IDENTIFIER.test(value));

    expect(identifiers.filter((identifier) => /linkedin/i.test(identifier))).toEqual([]);
  });

  it("translates every form of identifier, key or value", () => {
    expect(fromApi(API_PAYLOADS.get_campaign)).toMatchObject({
      channels: ["LGM", "PROFESSIONAL_SOCIAL_NETWORK"],
      preEnrich: { professionalSocialNetworkEnrich: true, emailEnrich: true },
    });
    expect(fromApi(API_PAYLOADS.get_campaign_stats)).toEqual({
      replies: {
        contacted: 0,
        professionalSocialNetworkContacted: 0,
        emailContacted: 0,
        professionalSocialNetworkReplied: 0,
        professionalSocialNetworkContactedReplyPercent: 0,
      },
      channel: { email: { activated: false, sent: 0 }, professional_social_network: { activated: true, sent: 0 } },
    });
    expect(fromApi(API_PAYLOADS.get_campaign_leads_stats)).toEqual({
      leads: [
        {
          id: ID,
          firstname: "Jane",
          professional_social_network_visit: 0,
          professional_social_network_dm_sent: 0,
          professional_social_network_audio_sent: 0,
          professional_social_network_replied: 0,
          email_sent: 0,
        },
      ],
    });
    expect(fromApi(API_PAYLOADS.get_campaign_steps)).toMatchObject({
      data: [
        {
          type: "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE",
          channel: "PROFESSIONAL_SOCIAL_NETWORK",
          previousSteps: [
            {
              conditions: [{ condition: "PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST-AND-PROFESSIONAL_SOCIAL_NETWORK_HAS_NOT_REPLY" }],
              via: ["PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT", "LGM_ADD_DELAY"],
            },
          ],
        },
      ],
    });
    expect(fromApi(API_PAYLOADS["launch refusal"])).toMatchObject({ errors: [{ code: "IDENTITY_NOT_CONNECTED_TO_PROFESSIONAL_SOCIAL_NETWORK" }] });
    expect(fromApi(API_PAYLOADS.save_identity_preference)).toEqual({ channel: "professional_social_network" });
  });

  it.each([...API_VALUES])("translates the API's value %s under a key that carries it, and brings it back unchanged", (value) => {
    expect(fromApi({ type: value }).type).not.toMatch(/linkedin/i);
    expect(toApi(fromApi({ type: value }))).toEqual({ type: value });
  });

  it.each([...CHANNEL_VALUES])("translates the channel %s under a key that carries one, and brings it back unchanged", (channel) => {
    const answer = { channel, channels: [channel], lastMessageType: channel, audience: { type: channel } };

    expect(JSON.stringify(fromApi(answer))).not.toMatch(/linkedin/i);
    expect(toApi(fromApi(answer))).toEqual(answer);
  });

  it("gives each listed value its own MCP spelling", () => {
    const values = [...API_VALUES, ...CHANNEL_VALUES];

    expect(new Set(values.map((value) => fromApi({ type: value }).type)).size).toBe(values.length);
  });

  it("knows every value the MCP itself names: sequence bricks and conditions, lead attributes, the BigQuery guide's types", () => {
    const named = [
      ...NODE_TYPES.map((value) => ["type", value]),
      ...ARROW_CONDITIONS.map((value) => ["condition", value]),
      ...LEAD_ATTRIBUTES_TO_CHECK.map((value) => ["attributeId", value]),
      ...(BIGQUERY_LOGS_GUIDE.match(/\b[A-Z_]*PROFESSIONAL_SOCIAL_NETWORK[A-Z_]*[A-Z]\b/g) ?? []).map((value) => ["type", value]),
    ].filter(([, value]) => /professionalSocialNetwork|PROFESSIONAL_SOCIAL_NETWORK|professional_social_network/.test(value));

    expect(named.filter(([key, value]) => toApi({ [key]: value })[key] === value)).toEqual([]);
  });

  it("leaves the channel's name as written where it is the user's data: a campaign named LINKEDIN, a custom attribute", () => {
    const answer = { name: "LINKEDIN", customAttribute1: "linkedin", campaign: { name: "linkedin" } };
    const mcpAnswer = { name: "PROFESSIONAL_SOCIAL_NETWORK", customAttribute1: "professional_social_network" };

    expect(fromApi(answer)).toEqual(answer);
    expect(toApi(mcpAnswer)).toEqual(mcpAnswer);
  });

  it.each(["IM_PROSPECTION_5_LINKEDIN", "v9_TA_DM_Fresh_LINKEDIN_ONLY", "linkedin_prospect_young", "Template_3Emails_3Linkedin", "Q4_linkedin", "LINKEDIN_FOLLOW"])(
    "leaves a user's one-token name as written, both ways, even one equal to a listed value (%s)",
    (name) => {
      const mcpSpelling = name.replace("LINKEDIN", "PROFESSIONAL_SOCIAL_NETWORK").replace("linkedin", "professional_social_network");

      expect(fromApi({ name, audience: { name } })).toEqual({ name, audience: { name } });
      expect(toApi({ name: mcpSpelling, audience: { name: mcpSpelling } })).toEqual({ name: mcpSpelling, audience: { name: mcpSpelling } });
    },
  );

  it("leaves the ids under which a graph keeps its nodes and arrows as written, both ways", () => {
    const id = "professional_social_network_step";
    const arrowId = `${id}_then`;
    const graph = {
      nodes: { [id]: { id, type: "PROFESSIONAL_SOCIAL_NETWORK_FOLLOW", data: {} } },
      arrows: { [arrowId]: { id: arrowId, from: "START", to: id, conditions: { delay: "AND_THEN", condition: "AND_THEN" } } },
    };
    const sent = toApi(graph);

    expect(sent).toEqual({
      nodes: { [id]: { id, type: "LINKEDIN_FOLLOW", data: {} } },
      arrows: { [arrowId]: graph.arrows[arrowId] },
    });
    expect(fromApi(sent)).toEqual(graph);
  });

  it("never touches free text, URLs, names or ids", () => {
    expect(fromApi(API_PAYLOADS.search_lead)).toEqual({
      lead: {
        id: ID,
        firstname: "LinkedIn",
        lastname: "Member",
        companyName: "LinkedIn",
        professionalSocialNetworkUrl: "https://www.linkedin.com/in/jane-doe",
      },
    });
    expect(fromApi(API_PAYLOADS.get_lead_conversations)).toEqual({
      data: [{ id: ID, channel: "PROFESSIONAL_SOCIAL_NETWORK", lastMessagePreview: "Thanks for connecting on linkedin" }],
    });
    expect(fromApi(API_PAYLOADS["launch refusal"])).toMatchObject({
      error: "The campaign uses LinkedIn but its identity is not connected to LinkedIn",
      errors: [{ message: "The campaign uses LinkedIn" }],
    });
    expect(fromApi(API_PAYLOADS.get_campaign_steps)).toMatchObject({ data: [{ stepId: STEP_ID, templateName: "LINKEDIN message - step 5" }] });
    expect(toApi({ note: "on the professional_social_network today", url: "https://example.com/professionalSocialNetworkUrl" })).toEqual({
      note: "on the professional_social_network today",
      url: "https://example.com/professionalSocialNetworkUrl",
    });
  });

  it("translates the variables of a message template both ways, and nothing else of the text", () => {
    expect(fromApi(API_PAYLOADS.get_campaign_messages)).toEqual({
      data: [
        {
          id: ID,
          channel: "PROFESSIONAL_SOCIAL_NETWORK",
          contentHtml: "Hi {{firstname}}, saw your profile {{professionalSocialNetworkUrl}} on LinkedIn\n",
          newHtml: '<p>Hi <var name="firstname"/>, saw your profile <var name="professionalSocialNetworkUrl"/> on LinkedIn</p>',
        },
      ],
    });
    expect(toApi({ newHtml: '<p><var name="lead.professionalSocialNetworkUrl" default="professional_social_network"/></p>', subjectNewHtml: "<p>{{ professionalSocialNetworkUrl }}</p>" })).toEqual({
      newHtml: '<p><var name="lead.linkedinUrl" default="professional_social_network"/></p>',
      subjectNewHtml: "<p>{{ linkedinUrl }}</p>",
    });
  });

  it.each([
    ['<var default="there" name="linkedinUrl"/>', '<var default="there" name="professionalSocialNetworkUrl"/>'],
    ['<var default="a > b" name="linkedinUrl"/>', '<var default="a > b" name="professionalSocialNetworkUrl"/>'],
    ["<var name='linkedinUrl'/>", "<var name='professionalSocialNetworkUrl'/>"],
    ['<var name = "linkedinUrl" />', '<var name = "professionalSocialNetworkUrl" />'],
    ["<var name=linkedinUrl/>", "<var name=professionalSocialNetworkUrl/>"],
  ])("translates a template variable in every form the API parses (%s)", (api, mcp) => {
    expect(fromApi({ newHtml: `<p>${api}</p>` })).toEqual({ newHtml: `<p>${mcp}</p>` });
    expect(toApi({ newHtml: `<p>${mcp}</p>` })).toEqual({ newHtml: `<p>${api}</p>` });
  });

  it("sends the identifiers of an SQL query in the API's words, its prose and string data untouched", () => {
    const query =
      "SELECT COUNT(DISTINCT IF(type IN ('PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE', 'GOOGLE_SEND_EMAIL'), leadId, NULL)) AS professional_social_network_contacted " +
      "FROM logs WHERE date >= DATE_SUB(CURRENT_DATE(), INTERVAL 30 DAY) AND STARTS_WITH(type, 'PROFESSIONAL_SOCIAL_NETWORK_') AND channel = 'PROFESSIONAL_SOCIAL_NETWORK' " +
      "AND message NOT LIKE '%professional social network%'";

    expect(identifiersToApi(query)).toBe(
      "SELECT COUNT(DISTINCT IF(type IN ('LINKEDIN_DIRECT_MESSAGE', 'GOOGLE_SEND_EMAIL'), leadId, NULL)) AS linkedin_contacted " +
        "FROM logs WHERE date >= DATE_SUB(CURRENT_DATE(), INTERVAL 30 DAY) AND STARTS_WITH(type, 'LINKEDIN_') AND channel = 'LINKEDIN' " +
        "AND message NOT LIKE '%professional social network%'",
    );
  });

  it("writes the BigQuery guide in the MCP's words, so that its queries run as lgm-apis wrote them", () => {
    const asTheApiWroteIt = identifiersToApi(BIGQUERY_LOGS_GUIDE);

    expect(BIGQUERY_LOGS_GUIDE).not.toMatch(/linkedin/i);
    expect(asTheApiWroteIt).not.toContain("PROFESSIONAL_SOCIAL_NETWORK");
    expect(asTheApiWroteIt).toContain("(type = 'LINKEDIN_ADD_CONTACT' AND templateId IS NOT NULL)");
    expect(asTheApiWroteIt).toContain("STARTS_WITH(type, 'LINKEDIN_')");
  });

  it("names the API route of a channel in the API's words", () => {
    expect(pathToApi("/inbox/professional_social_network")).toBe("/inbox/linkedin");
    expect(pathToApi(`/campaigns/${ID}/steps/${STEP_ID}/message`)).toBe(`/campaigns/${ID}/steps/${STEP_ID}/message`);
  });
});

describe("tools at the edge of the vocabulary", () => {
  let client: Client;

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

  it("runs a query written in the MCP's words and answers in them", async () => {
    mockedAxios.mockReset();
    mockedAxios.mockResolvedValue({ status: 200, data: { rows: [{ type: "LINKEDIN_HAS_REPLY", linkedin_replied: 2 }] }, headers: {} });

    const result = (await client.callTool({
      name: "ask_your_outbound",
      arguments: {
        query:
          "SELECT type, COUNT(DISTINCT leadId) AS professional_social_network_replied FROM logs " +
          "WHERE date >= CURRENT_DATE() AND type = 'PROFESSIONAL_SOCIAL_NETWORK_HAS_REPLY' GROUP BY type",
      },
    })) as { content: Array<{ text: string }> };

    expect(mockedAxios.mock.calls[0][0].data).toEqual({
      query: "SELECT type, COUNT(DISTINCT leadId) AS linkedin_replied FROM logs WHERE date >= CURRENT_DATE() AND type = 'LINKEDIN_HAS_REPLY' GROUP BY type",
    });
    expect(result.content[0].text).toContain('"type": "PROFESSIONAL_SOCIAL_NETWORK_HAS_REPLY"');
    expect(result.content[0].text).toContain('"professional_social_network_replied": 2');
  });

  it("translates each listed value of a cell that lists several, and leaves the other cells as they are", async () => {
    mockedAxios.mockReset();
    mockedAxios.mockResolvedValue({
      status: 200,
      data: { rows: [{ types: "LINKEDIN_ADD_CONTACT, GOOGLE_SEND_EMAIL|LINKEDIN_HAS_REPLY", campaigns: "IM_PROSPECTION_5_LINKEDIN, Q4" }] },
      headers: {},
    });

    const result = (await client.callTool({
      name: "ask_your_outbound",
      arguments: { query: "SELECT STRING_AGG(DISTINCT type, ', ') AS types FROM logs WHERE date >= CURRENT_DATE()" },
    })) as { content: Array<{ text: string }> };

    expect(result.content[0].text).toContain('"types": "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT, GOOGLE_SEND_EMAIL|PROFESSIONAL_SOCIAL_NETWORK_HAS_REPLY"');
    expect(result.content[0].text).toContain('"campaigns": "IM_PROSPECTION_5_LINKEDIN, Q4"');
  });

  it.each([
    ["LINKEDIN_ADD_CONTACT > GOOGLE_SEND_EMAIL > LINKEDIN_HAS_REPLY", "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT > GOOGLE_SEND_EMAIL > PROFESSIONAL_SOCIAL_NETWORK_HAS_REPLY"],
    ["LINKEDIN_ADD_CONTACT\nGOOGLE_SEND_EMAIL", "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT\nGOOGLE_SEND_EMAIL"],
    ['["LINKEDIN_ADD_CONTACT","EMAIL_SENT"]', '["PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT","EMAIL_SENT"]'],
    ["linkedin_add_contact", "professional_social_network_add_contact"],
    ["linkedin", "professional_social_network"],
    ["IM_PROSPECTION_5_LINKEDIN", "IM_PROSPECTION_5_LINKEDIN"],
    ["Invitation sent on LINKEDIN", "Invitation sent on LINKEDIN"],
    ["invitation sent on linkedin.", "invitation sent on linkedin."],
  ])("answers a cell %j as %j", async (cell, shown) => {
    mockedAxios.mockReset();
    mockedAxios.mockResolvedValue({ status: 200, data: { rows: [{ cell }] }, headers: {} });

    const result = (await client.callTool({
      name: "ask_your_outbound",
      arguments: { query: "SELECT STRING_AGG(DISTINCT type, ' > ') AS cell FROM logs WHERE date >= CURRENT_DATE()" },
    })) as { content: Array<{ text: string }> };

    const text = result.content[0].text;
    expect(JSON.parse(text.slice(text.search(/^[[{]/m)))).toEqual({ rows: [{ cell: shown }] });
  });

  it("translates a channel in a cell, whatever the alias of its column", async () => {
    mockedAxios.mockReset();
    mockedAxios.mockResolvedValue({ status: 200, data: { rows: [{ channels: "LINKEDIN, EMAIL", ch: "LINKEDIN", name: "IM_PROSPECTION_5_LINKEDIN" }] }, headers: {} });

    const result = (await client.callTool({
      name: "ask_your_outbound",
      arguments: { query: "SELECT STRING_AGG(DISTINCT channel, ', ') AS channels, ANY_VALUE(channel) AS ch FROM logs WHERE date >= CURRENT_DATE()" },
    })) as { content: Array<{ text: string }> };

    expect(result.content[0].text).toContain('"channels": "PROFESSIONAL_SOCIAL_NETWORK, EMAIL"');
    expect(result.content[0].text).toContain('"ch": "PROFESSIONAL_SOCIAL_NETWORK"');
    expect(result.content[0].text).toContain('"name": "IM_PROSPECTION_5_LINKEDIN"');
  });

  it.each([
    "type LIKE '%SOCIAL_NETWORK%'",
    'type LIKE "%SOCIAL_NETWORK%"',
    "STARTS_WITH(type, 'PROFESSIONAL')",
    "type LIKE 'PROFESSIONAL_SOCIAL%'",
    "type LIKE '%NETWORK%'",
    "type LIKE '%_NETWORK_ADD_CONTACT'",
    "LOWER(type) LIKE '%social_network%'",
  ])(
    "refuses a piece of the name in a string literal, which BigQuery would match with nothing, without calling the API (%s)",
    async (filter) => {
      mockedAxios.mockReset();

      const result = (await client.callTool({
        name: "ask_your_outbound",
        arguments: { query: `SELECT COUNT(*) AS n FROM logs WHERE date >= CURRENT_DATE() AND ${filter}` },
      })) as { content: Array<{ text: string }>; isError?: boolean };

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("write the whole prefix");
      expect(mockedAxios).not.toHaveBeenCalled();
    },
  );

  it("runs a query whose capitals are outside its string literals (an alias)", async () => {
    const query = "SELECT COUNT(*) AS SOCIAL FROM logs WHERE date >= CURRENT_DATE()";
    mockedAxios.mockReset();
    mockedAxios.mockResolvedValue({ status: 200, data: { rows: [] }, headers: {} });

    const result = (await client.callTool({ name: "ask_your_outbound", arguments: { query } })) as { isError?: boolean };

    expect(result.isError).toBeFalsy();
    expect(mockedAxios.mock.calls[0][0].data).toEqual({ query });
  });

  it("runs a query whose literal holds the words as free text", async () => {
    const query = "SELECT COUNT(*) AS n FROM logs WHERE date >= CURRENT_DATE() AND message LIKE '%my social network post%'";
    mockedAxios.mockReset();
    mockedAxios.mockResolvedValue({ status: 200, data: { rows: [] }, headers: {} });

    const result = (await client.callTool({ name: "ask_your_outbound", arguments: { query } })) as { isError?: boolean };

    expect(result.isError).toBeFalsy();
    expect(mockedAxios.mock.calls[0][0].data).toEqual({ query });
  });

  it("search_conversations sends the channels of the last message in the API's words, then joins them", async () => {
    mockedAxios.mockReset();
    mockedAxios.mockResolvedValue({ status: 200, data: { statusCode: 200, data: [] }, headers: {} });

    await client.callTool({ name: "search_conversations", arguments: { lastMessageType: ["EMAIL", "PROFESSIONAL_SOCIAL_NETWORK"] } });

    expect(new URL(mockedAxios.mock.calls[0][0].url).searchParams.get("lastMessageType")).toBe("EMAIL,LINKEDIN");
  });

  it.each(["professional_social_network", "PROFESSIONAL_SOCIAL_NETWORK"])("save_identity_preference sends the channel %s as the API spells it", async (channel) => {
    mockedAxios.mockReset();
    mockedAxios.mockResolvedValue({ status: 200, data: { success: true }, headers: {} });

    await client.callTool({
      name: "save_identity_preference",
      arguments: { identityId: ID, category: "tone", key: "greeting", value: "Hi", channel },
    });

    expect(mockedAxios.mock.calls[0][0].data).toEqual({ category: "tone", key: "greeting", value: "Hi", channel: "linkedin" });
  });

  it("create_lead refuses a parameter under its name before the vocabulary, with its new name, without calling the API", async () => {
    mockedAxios.mockReset();

    const result = (await client.callTool({
      name: "create_lead",
      arguments: { proEmail: "jane@acme.com", linkedinUrl: "https://www.linkedin.com/in/jane" },
    })) as { content: Array<{ text: string }>; isError?: boolean };

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Unknown argument: use professionalSocialNetworkUrl");
    expect(result.content[0].text).not.toMatch(/linkedin/i);
    expect(mockedAxios).not.toHaveBeenCalled();
  });

  it.each([
    ["company", "Acme"],
    ["linkedInUrl", "https://www.linkedin.com/in/jane"],
    ["linkedinProfileUrl", "https://www.linkedin.com/in/jane"],
  ])("create_lead drops any other unknown parameter, as before (%s)", async (key, value) => {
    mockedAxios.mockReset();
    mockedAxios.mockResolvedValue({ status: 200, data: { statusCode: 200, lead: { id: ID } }, headers: {} });

    const result = (await client.callTool({ name: "create_lead", arguments: { proEmail: "jane@acme.com", [key]: value } })) as { isError?: boolean };

    expect(result.isError).toBeFalsy();
    expect(mockedAxios.mock.calls[0][0].data).toEqual({ proEmail: "jane@acme.com" });
  });
});
