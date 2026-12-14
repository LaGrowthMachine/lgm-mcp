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
import { LAUNCH_READINESS_READS } from "./tools";

jest.mock("axios");
const mockedAxios = axios as unknown as jest.Mock;

const CAMPAIGN_ID = "64f0c2a1b3d4e5f6a7b8c9d0";
const IDENTITY_ID = "6650f1c2a1b2c3d4e5f60718";
const LAUNCHED_AT = Date.UTC(2026, 9, 8, 9, 30);

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };
type AxiosConfig = { method: string; url: string; data?: unknown; timeout: number };

const connectClient = async (): Promise<Client> => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(serverTransport);
  const client = new Client({ name: "campaign-launch-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
};

const callTool = async (client: Client, name: string, args: Record<string, unknown>): Promise<ToolResult> =>
  (await client.callTool({ name, arguments: args })) as ToolResult;

const flowCalls = (): AxiosConfig[] => mockedAxios.mock.calls.map(([config]) => config as AxiosConfig);

const apiAnswers = (status: number, data: unknown) => mockedAxios.mockResolvedValue({ status, data, headers: {} });

describe("campaign identity and launch tools", () => {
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

  it("registers set_campaign_identity as an idempotent update and launch_campaign as an outbound, irreversible write", async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

    expect(byName.set_campaign_identity.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(byName.launch_campaign.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
  });

  it("warns that launching a campaign with Auto-enrichment on spends credits, and no longer offers autoEnrich", async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

    expect(byName.launch_campaign.description).toContain("spending credits (up to 5 per lead");
    expect(client.getInstructions()).toContain("spending credits (up to 5 per lead");
    expect((byName.set_campaign_setting.inputSchema as any).properties.setting.enum).toEqual(["outOfOffice", "skipAlreadyContacted", "ignoreEmojiOnlyReplies"]);
  });

  it("points a never-launched campaign to launch_campaign, in resume_campaign and in the instructions", async () => {
    const { tools } = await client.listTools();
    const resume = tools.find((tool) => tool.name === "resume_campaign");

    expect(resume?.description).toContain("a READY campaign that has never been launched is started with launch_campaign");
    expect(client.getInstructions()).toContain("a READY campaign that was never launched is started with launch_campaign");
    expect(client.getInstructions()).not.toContain("must be launched from the LGM app");
  });

  it("states the CRM disconnection when list_workspaces shows crmFromMarketplace, or for a workspace not in list_workspaces", async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

    const disconnection =
      "crmFromMarketplace (set by a HubSpot marketplace install) on the workspace acted in (workspaceId, else isCurrent), this disconnects that workspace's CRM once; the user reconnects it in the LGM app and it does not happen again.";
    for (const name of ["duplicate_campaign", "import_campaign_by_code", "resume_campaign"]) {
      expect(byName[name].description).toContain(`Read list_workspaces first: when it shows ${disconnection}`);
    }
    // launch_campaign already asks for get_campaign and list_workspaces first.
    expect(byName.launch_campaign.description).toContain(`When list_workspaces shows ${disconnection}`);
    for (const name of ["duplicate_campaign", "import_campaign_by_code", "launch_campaign", "resume_campaign"]) {
      expect(byName[name].description).toContain(
        `${disconnection} When the workspace acted in is not in list_workspaces, this disconnects its CRM once if the flag was set by a HubSpot marketplace install.`,
      );
      expect(byName[name].description).not.toContain("If HubSpot was connected to the account from the HubSpot marketplace");
    }
    expect(byName.list_workspaces.description).toContain("`crmFromMarketplace` (set by a HubSpot marketplace install) is true when LGM will disconnect the workspace's CRM at its next campaign copy, launch or resume, or campaign created in the LGM app; false otherwise");
    expect(byName.launch_campaign.description).toContain("call get_campaign and list_workspaces first");
    expect(client.getInstructions()).toContain("each workspace's crmFromMarketplace, to read before duplicate_campaign, import_campaign_by_code, launch_campaign or resume_campaign");
  });

  it("shows the targets before a launch, resume or removal, and says that leads added later are contacted with no new confirmation", async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    const later = "leads added to that audience later join the campaign and are contacted too, with no new confirmation";

    for (const text of [byName.launch_campaign.description, client.getInstructions()]) {
      expect(text).toContain(`summarize the campaign (name, audience and its approximate number of leads from audienceSize, identity), say that ${later}`);
    }
    const resume =
      "state the campaign's name and its audience's approximate number of leads from audienceSize, say that leads added to that audience while it was paused or later are contacted too, with no new confirmation, and, when get_campaign shows preEnrichActivated, that resuming can spend Auto-enrichment credits (get_credits gives the balance)";
    for (const text of [byName.resume_campaign.description, client.getInstructions()]) {
      expect(text).toContain(resume);
    }
    for (const text of [byName.remove_lead_from_audience.description, client.getInstructions()]) {
      expect(text).toContain('name the lead and the audience it leaves (with audience="all", every audience search_lead returns in audiencesWithName), then get the user\'s approval');
    }
  });

  it("routes \"is this draft ready to launch?\" to get_campaign, then get_campaign_steps, get_campaign_sequence and list_identities", async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

    expect(client.getInstructions()).toContain("To check whether a draft campaign is ready");
    expect(LAUNCH_READINESS_READS).toContain("list_identity_email_addresses for whether they are connected");
    expect(byName.list_campaigns.description).toContain("call get_campaign: it alone tells whether Auto-enrichment will spend credits at launch");
    expect(byName.get_campaign.description).toContain("check whether it is ready to launch");
    for (const text of [client.getInstructions(), byName.list_campaigns.description, byName.get_campaign.description]) {
      expect(text).toContain(LAUNCH_READINESS_READS);
    }
  });

  describe("set_campaign_identity", () => {
    it("POSTs the identityId to the campaign settings and answers with the new identity and its email addresses", async () => {
      apiAnswers(200, {
        statusCode: 200,
        data: {
          id: CAMPAIGN_ID,
          name: "Q4 outreach",
          identityId: IDENTITY_ID,
          identityFirstname: "Marie",
          identityLastname: "Martin",
          senderEmailAddressesCount: 2,
          enrich: false,
          status: "READY",
        },
      });

      const result = await callTool(client, "set_campaign_identity", { campaignId: CAMPAIGN_ID, identityId: IDENTITY_ID });

      expect(result.isError).toBeFalsy();
      const [request] = flowCalls();
      expect(request.method).toBe("POST");
      expect(new URL(request.url).pathname).toBe(`/flow/campaigns/${CAMPAIGN_ID}/settings`);
      expect(request.data).toEqual({ identityId: IDENTITY_ID });
      expect(result.content[0].text).toContain("Campaign Identity Updated");
      expect(result.content[0].text).toContain('"name": "Marie Martin"');
      expect(result.content[0].text).toContain('"senderEmailAddresses": 2');
      expect(result.content[0].text).not.toContain("enrich");
    });

    it("explains that a launched campaign keeps its identity, from the code of the refusal", async () => {
      apiAnswers(400, {
        error: "Once started, you can not change identity on a campaign",
        errors: [{ code: "CAMPAIGN_ALREADY_LAUNCHED", message: "The campaign has already been launched", status: "RUNNING" }],
      });

      const result = await callTool(client, "set_campaign_identity", { campaignId: CAMPAIGN_ID, identityId: IDENTITY_ID });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        "Error (400): The identity cannot be changed: The campaign has already been launched — a launched campaign keeps its identity; " +
          "duplicate_campaign creates a draft copy whose identity can be changed",
      );
    });

    it("points to list_identities when the identity is unknown", async () => {
      apiAnswers(404, {
        error: "Identity not found",
        errors: [{ code: "IDENTITY_NOT_FOUND", message: "The identity was not found in the workspace" }],
      });

      const result = await callTool(client, "set_campaign_identity", { campaignId: CAMPAIGN_ID, identityId: IDENTITY_ID });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("The identity was not found in the workspace — use an identityId from list_identities");
    });

    it("passes a refusal without codes through unchanged", async () => {
      apiAnswers(400, { error: '"identityId" is not allowed' });

      const result = await callTool(client, "set_campaign_identity", { campaignId: CAMPAIGN_ID, identityId: IDENTITY_ID });

      expect(result.content[0].text).toBe('Error (400): "identityId" is not allowed');
    });
  });

  describe("launch_campaign", () => {
    it("POSTs to the launch endpoint with a long timeout and reports the launch", async () => {
      apiAnswers(200, { statusCode: 200, data: { id: CAMPAIGN_ID, name: "Q4 outreach", status: "RUNNING", launchedAt: LAUNCHED_AT } });

      const result = await callTool(client, "launch_campaign", { campaignId: CAMPAIGN_ID });

      expect(result.isError).toBeFalsy();
      const [request] = flowCalls();
      expect(request.method).toBe("POST");
      expect(new URL(request.url).pathname).toBe(`/flow/campaigns/${CAMPAIGN_ID}/launch`);
      expect(request.timeout).toBe(120_000);
      expect(result.content[0].text).toContain("Campaign Launched");
      expect(result.content[0].text).toContain(`"launchedAt": "${new Date(LAUNCHED_AT).toISOString()}"`);
    });

    it.each([
      [{ code: "AUDIENCE_MISSING", message: "No audience is selected for the campaign" }, "set_campaign_audience attaches one"],
      [{ code: "AUDIENCE_EMPTY", message: "The audience of the campaign has no lead" }, "add leads to the audience"],
      [
        { code: "SEQUENCE_START_NOT_CONNECTED", message: "The Start block of the sequence is not connected to any step" },
        "the user connects the Start block to the first step in the LGM app",
      ],
      [
        { code: "NO_SENDER_EMAIL_ADDRESS", message: "The campaign has email steps but no sender email address" },
        "the user connects an email address to the identity and selects it as a sender of the campaign in the LGM app",
      ],
      [
        { code: "SENDER_EMAIL_ADDRESS_DISCONNECTED", message: "Some sender email addresses of the campaign are disconnected" },
        "the user reconnects or deselects these email addresses in the LGM app",
      ],
      [
        {
          code: "IDENTITY_NOT_CONNECTED_TO_LINKEDIN",
          message: "The campaign uses LinkedIn (LinkedIn steps or enrichment) but its identity is not connected to LinkedIn",
        },
        "the user reconnects the identity to its professional social network account in the LGM app",
      ],
      [
        { code: "CAMPAIGN_ALREADY_LAUNCHED", message: "The campaign has already been launched", status: "PAUSED" },
        "resume_campaign restarts a paused campaign",
      ],
      [
        { code: "RUNNING_CAMPAIGNS_LIMIT_REACHED", message: "The maximum number of running campaigns of the account is reached" },
        "pausing another running campaign (pause_campaign) frees a slot when list_campaigns shows one; if none is running, the plan of the account allows no running campaign",
      ],
      [{ code: "IDENTITY_PAYMENT_ISSUE", message: "The payment of the identity is not up to date" }, "the payment of the identity is fixed in the LGM app"],
      [{ code: "CRM_NOT_AVAILABLE", message: "CRM sync is not available on this account" }, "set_campaign_crm_sync turns the CRM sync of the campaign off"],
    ])("returns the refusal %j with the tool that fixes it", async (reason, hint) => {
      apiAnswers(400, { error: "The campaign cannot be launched yet", errors: [reason] });

      const result = await callTool(client, "launch_campaign", { campaignId: CAMPAIGN_ID });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(`Error (400): The campaign cannot be launched yet: ${reason.message} — ${hint}`);
    });

    it("lists every reason of a refused launch, with the steps that miss their content", async () => {
      apiAnswers(400, {
        error: "The campaign cannot be launched yet: …",
        errors: [
          {
            code: "STEPS_WITHOUT_CONTENT",
            message: "Some steps have no content yet (message, voice recording or call script)",
            stepIds: ["step-2", "step-4"],
          },
          {
            code: "IDENTITY_NOT_CONNECTED_TO_LINKEDIN",
            message: "The campaign uses LinkedIn (LinkedIn steps or enrichment) but its identity is not connected to LinkedIn",
          },
        ],
      });

      const result = await callTool(client, "launch_campaign", { campaignId: CAMPAIGN_ID });

      expect(result.content[0].text).toBe(
        "Error (400): The campaign cannot be launched yet:\n" +
          "- Some steps have no content yet (message, voice recording or call script) (stepIds: step-2, step-4) — add_campaign_step_message adds a " +
          "missing message (same stepIds as get_campaign_steps), the note of a connection request declared with a note, or a call script " +
          "(script; for a call or a connection request, stepId = the node id in get_campaign_sequence); a voice recording is added in the LGM app\n" +
          "- The campaign uses LinkedIn (LinkedIn steps or enrichment) but its identity is not connected to LinkedIn — the user reconnects the " +
          "identity to its professional social network account in the LGM app, or set_campaign_identity switches to another identity",
      );
    });

    it("points a Like post step without period to the three periods it takes", async () => {
      apiAnswers(400, {
        error: "The campaign cannot be launched yet: …",
        errors: [
          { code: "LIKE_POST_WITHOUT_PERIOD", message: "Some Like post steps have no period set for the posts to like", stepIds: ["like-1"] },
        ],
      });

      const result = await callTool(client, "launch_campaign", { campaignId: CAMPAIGN_ID });

      expect(result.content[0].text).toBe(
        "Error (400): The campaign cannot be launched yet: Some Like post steps have no period set for the posts to like (stepIds: like-1) — " +
          "set the lastpostdateId of these PROFESSIONAL_SOCIAL_NETWORK_LIKE_POST steps (lastweek, lastmonth or lastquarter) with replace_campaign_sequence on a " +
          "draft, or the user picks the period in the LGM app",
      );
    });

    it("points a connection request note on a LinkedIn Basic account to another identity", async () => {
      apiAnswers(400, {
        error: "The campaign cannot be launched yet: …",
        errors: [
          {
            code: "LINKEDIN_INVITE_NOTE_NOT_AVAILABLE",
            message: "The sequence sends connection requests with a note, which the LinkedIn Basic account of the identity cannot send",
          },
        ],
      });

      const result = await callTool(client, "launch_campaign", { campaignId: CAMPAIGN_ID });

      expect(result.content[0].text).toContain("— set_campaign_identity switches to an identity with a Premium or Sales Navigator account");
    });

    it("states a plan refusal from its factual reason, not from the upgrade wording of the app", async () => {
      apiAnswers(400, {
        error: "Please upgrade to use A/B testing",
        errors: [{ code: "AB_TESTING_NOT_AVAILABLE", message: "A/B testing is not available on this account" }],
      });

      const result = await callTool(client, "launch_campaign", { campaignId: CAMPAIGN_ID });

      expect(result.content[0].text).toBe("Error (400): The campaign cannot be launched yet: A/B testing is not available on this account");
    });

    it("points to set_campaign_identity when the campaign's identity no longer exists", async () => {
      apiAnswers(404, {
        error: "Identity not found",
        errors: [{ code: "IDENTITY_NOT_FOUND", message: "The identity was not found in the workspace" }],
      });

      const result = await callTool(client, "launch_campaign", { campaignId: CAMPAIGN_ID });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("the campaign's identity no longer exists: set_campaign_identity attaches another one");
    });

    it("reports the launch even when launchedAt cannot be read", async () => {
      apiAnswers(200, { statusCode: 200, data: { id: CAMPAIGN_ID, name: "Q4 outreach", status: "RUNNING", launchedAt: "not a date" } });

      const result = await callTool(client, "launch_campaign", { campaignId: CAMPAIGN_ID });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("Campaign Launched");
      expect(result.content[0].text).not.toContain("launchedAt");
    });

    it("keeps the refusal of an API that does not send codes yet", async () => {
      apiAnswers(400, { error: "Your identity has payment problem. Retry your payment please" });

      const result = await callTool(client, "launch_campaign", { campaignId: CAMPAIGN_ID });

      expect(result.content[0].text).toBe("Error (400): Your identity has payment problem. Retry your payment please");
    });

    it("does not retry a 5xx and asks to check the campaign status before launching again", async () => {
      apiAnswers(502, "");

      const result = await callTool(client, "launch_campaign", { campaignId: CAMPAIGN_ID });

      expect(flowCalls()).toHaveLength(1);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        "Error (502): LGM answered with a server error — the launch may have gone through: " +
          "check the campaign's status with list_campaigns before calling launch_campaign again.",
      );
    });

    it("asks to check the campaign status before launching again after a network error", async () => {
      mockedAxios.mockRejectedValue(new Error("socket hang up"));

      const result = await callTool(client, "launch_campaign", { campaignId: CAMPAIGN_ID });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        "Error: socket hang up — the launch may have gone through: " +
          "check the campaign's status with list_campaigns before calling launch_campaign again.",
      );
    });
  });

  describe("duplicate_campaign, rename_campaign and set_campaign_language", () => {
    it("names the copy when asked and refuses a name taken in the workspace", async () => {
      apiAnswers(400, {
        error: "A campaign with this name already exists in the workspace",
        errors: [{ code: "CAMPAIGN_NAME_TAKEN", message: "A campaign with this name already exists in the workspace" }],
      });

      const result = await callTool(client, "duplicate_campaign", { campaignId: CAMPAIGN_ID, name: "Prospection Q4" });

      expect(flowCalls()[0]).toMatchObject({ method: "POST", url: expect.stringContaining(`/campaigns/${CAMPAIGN_ID}/duplicate`), data: { name: "Prospection Q4" } });
      expect(result.content[0].text).toBe(
        "Error (400): The campaign cannot be duplicated: A campaign with this name already exists in the workspace — campaign names are " +
          "unique in the workspace whatever the case: choose another name (list_campaigns shows the existing ones)",
      );
    });

    it("sends no name when the copy keeps the name of its source", async () => {
      apiAnswers(200, { data: { id: "new-campaign", name: "Prospection 5", language: "french", status: "READY" } });

      await callTool(client, "duplicate_campaign", { campaignId: CAMPAIGN_ID });

      expect(flowCalls()[0].data).toBeUndefined();
    });

    it("refuses a rename to a name another campaign has, whatever the case", async () => {
      apiAnswers(400, {
        error: "A campaign with this name already exists in the workspace",
        errors: [{ code: "CAMPAIGN_NAME_TAKEN", message: "A campaign with this name already exists in the workspace" }],
      });

      const result = await callTool(client, "rename_campaign", { campaignId: CAMPAIGN_ID, name: "prospection" });

      expect(result.content[0].text).toContain("The campaign cannot be renamed: A campaign with this name already exists in the workspace — campaign names");
    });

    it("POSTs the language of the gender variables to the campaign settings", async () => {
      apiAnswers(200, { data: { id: CAMPAIGN_ID, name: "Prospection 5", language: "spanish" } });

      const result = await callTool(client, "set_campaign_language", { campaignId: CAMPAIGN_ID, language: "spanish" });

      expect(result.isError).toBeFalsy();
      expect(flowCalls()[0]).toMatchObject({ method: "POST", url: expect.stringContaining(`/campaigns/${CAMPAIGN_ID}/settings`), data: { language: "spanish" } });
    });

    it("offers only the six languages of the gender variables", async () => {
      const result = await callTool(client, "set_campaign_language", { campaignId: CAMPAIGN_ID, language: "dutch" });

      expect(result.isError).toBe(true);
      expect(flowCalls()).toHaveLength(0);
    });
  });

  describe("resume_campaign and pause_campaign", () => {
    it("points a campaign that was never launched to launch_campaign when asked to resume it", async () => {
      apiAnswers(400, {
        error: "Only a paused campaign can be resumed",
        errors: [{ code: "CAMPAIGN_NOT_PAUSED", message: "The campaign is not paused", status: "READY" }],
      });

      const result = await callTool(client, "resume_campaign", { campaignId: CAMPAIGN_ID });

      expect(result.content[0].text).toBe(
        "Error (400): The campaign cannot be resumed: The campaign is not paused — a campaign that was never launched is started with launch_campaign",
      );
    });

    it("says that a paused campaign is already paused when asked to pause it", async () => {
      apiAnswers(400, {
        error: "Only a running campaign can be paused",
        errors: [{ code: "CAMPAIGN_NOT_RUNNING", message: "The campaign is not running", status: "PAUSED" }],
      });

      const result = await callTool(client, "pause_campaign", { campaignId: CAMPAIGN_ID });

      expect(result.content[0].text).toBe("Error (400): The campaign cannot be paused: The campaign is not running — the campaign is already paused");
    });

    it("points a campaign that was never launched to launch_campaign when asked to pause it", async () => {
      apiAnswers(400, {
        error: "Only a running campaign can be paused",
        errors: [{ code: "CAMPAIGN_NOT_RUNNING", message: "The campaign is not running", status: "READY" }],
      });

      const result = await callTool(client, "pause_campaign", { campaignId: CAMPAIGN_ID });

      expect(result.content[0].text).toBe(
        "Error (400): The campaign cannot be paused: The campaign is not running — the campaign was never launched; launch_campaign starts it",
      );
    });
  });

  it.each([
    ["launch_campaign", { campaignId: CAMPAIGN_ID }],
    ["resume_campaign", { campaignId: CAMPAIGN_ID }],
    ["pause_campaign", { campaignId: CAMPAIGN_ID }],
    ["set_campaign_identity", { campaignId: CAMPAIGN_ID, identityId: IDENTITY_ID }],
  ])("points %s to list_campaigns for an unknown campaign", async (tool, args) => {
    apiAnswers(404, {
      error: "Campaign not found",
      errors: [{ code: "CAMPAIGN_NOT_FOUND", message: "The campaign was not found in the workspace" }],
    });

    const result = await callTool(client, tool, args);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^Error \(404\): /);
    expect(result.content[0].text).toContain(
      "The campaign was not found in the workspace — use a campaignId from list_campaigns, with the same workspaceId if one was used",
    );
  });
});
