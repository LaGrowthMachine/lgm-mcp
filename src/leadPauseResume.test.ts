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

const LEAD_ID = "64f0c2a1b3d4e5f6a7b8c9d1";
const C1 = "64f0c2a1b3d4e5f6a7b8c9a1";
const C2 = "64f0c2a1b3d4e5f6a7b8c9a2";
const C3 = "64f0c2a1b3d4e5f6a7b8c9a3";
const WORKSPACE_ID = "64f0c2a1b3d4e5f6a7b8c9ff";
const NEEDS_CONFIRMATION = "Lead is paused for another reason: resume needs confirmation";

type AxiosConfig = { method: string; url: string; data?: Record<string, unknown>; timeout: number; headers: Record<string, string> };
type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };
type Log = { campaign: string; campaignId: string; leadUpdated: boolean; leadStatus?: string; reason?: string; pausedReason?: string };

const calls = (): AxiosConfig[] => mockedAxios.mock.calls.map(([config]) => config as AxiosConfig);
const apiAnswers = (logs: Log[]) => mockedAxios.mockResolvedValue({ status: 200, data: { logs, statusCode: 200 }, headers: {} });
const apiAnswersInTurn = (...answers: Log[][]) =>
  answers.forEach((logs) => mockedAxios.mockResolvedValueOnce({ status: 200, data: { logs, statusCode: 200 }, headers: {} }));
const written = (campaign: string, campaignId: string, leadStatus: string): Log => ({ campaign, campaignId, leadUpdated: true, leadStatus });
const refused = (campaign: string, campaignId: string, reason: string, pausedReason?: string): Log => ({
  campaign,
  campaignId,
  leadUpdated: false,
  reason,
  ...(pausedReason ? { pausedReason } : {}),
});

describe("pause_lead, resume_lead, and set_lead_status on the same route", () => {
  let client: Client;
  const call = async (name: string, args: Record<string, unknown>): Promise<ToolResult> =>
    (await client.callTool({ name, arguments: args })) as ToolResult;
  // "## Title\n\n{json}" → the title and the parsed payload.
  const outcome = async (name: string, args: Record<string, unknown>) => {
    const result = await call(name, args);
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

  describe("pause_lead", () => {
    it("pauses the lead in the given campaigns", async () => {
      apiAnswers([written("Q1", C1, "PAUSED")]);
      const { title, payload } = await outcome("pause_lead", { leadId: LEAD_ID, campaignIds: [C1], workspaceId: WORKSPACE_ID });

      const [request] = calls();
      expect(request.method).toBe("POST");
      expect(new URL(request.url).pathname).toBe("/flow/leads/status");
      expect(request.data).toEqual({ leadId: LEAD_ID, status: "PAUSED", campaign: [C1] });
      expect(request.headers["X-LGM-Workspace"]).toBe(WORKSPACE_ID);
      expect(request.timeout).toBe(30_000);
      expect(title).toBe("Lead Paused");
      expect(payload).toEqual({ campaigns: [{ campaign: "Q1", result: "paused" }] });
    });

    it("says a lead already paused is, with the reason in words", async () => {
      apiAnswers([refused("Q1", C1, "Lead is already PAUSED", "MANUALLY")]);
      const { title, payload, text } = await outcome("pause_lead", { leadId: LEAD_ID, campaignIds: [C1] });

      expect(title).toBe("Lead Already Paused");
      expect(payload).toEqual({ campaigns: [{ campaign: "Q1", result: "already paused", pauseReason: "Paused manually" }] });
      expect(text).not.toContain("MANUALLY");
      expect(text).not.toContain(C1);
    });

    it("pauses in every campaign with allCampaigns, one row per campaign", async () => {
      apiAnswers([
        refused("Q1", C1, "Lead is already PAUSED", "MANUALLY"),
        written("Q2", C2, "PAUSED"),
        written("Q3", C3, "PAUSED"),
      ]);
      const { title, payload } = await outcome("pause_lead", { leadId: LEAD_ID, allCampaigns: true });

      expect(calls()[0].data).toEqual({ leadId: LEAD_ID, status: "PAUSED", campaign: "all" });
      expect(title).toBe("Lead Paused");
      expect(payload.campaigns).toEqual([
        { campaign: "Q1", result: "already paused", pauseReason: "Paused manually" },
        { campaign: "Q2", result: "paused" },
        { campaign: "Q3", result: "paused" },
      ]);
    });

    it.each([
      ["Lead is not in this campaign", "not in this campaign's audience"],
      ["Campaign is stopped", "campaign stopped"],
    ])("reports %s as not paused", async (reason, result) => {
      apiAnswers([refused("Q1", C1, reason)]);
      const { title, payload } = await outcome("pause_lead", { leadId: LEAD_ID, campaignIds: [C1] });

      expect(title).toBe("Lead Not Paused");
      expect(payload).toEqual({ campaigns: [{ campaign: "Q1", result }] });
    });

    it("says no campaign matched the ids, and where the lead's campaigns come from", async () => {
      apiAnswers([]);
      const { title, payload } = await outcome("pause_lead", { leadId: LEAD_ID, campaignIds: [C1] });

      expect(title).toBe("Lead Not Paused");
      expect(payload.reason).toBe("no campaign with this id in this workspace");
      expect(payload.hint).toContain("search_lead");
    });

    it("adds a row for a requested id that no campaign of the answer matches", async () => {
      apiAnswers([written("Q1", C1, "PAUSED")]);
      const { title, payload } = await outcome("pause_lead", { leadId: LEAD_ID, campaignIds: [C1, C2] });

      expect(title).toBe("Lead Paused");
      expect(payload.campaigns).toEqual([
        { campaign: "Q1", result: "paused" },
        { campaignId: C2, result: "no campaign with this id" },
      ]);
    });

    it("sends and compares the campaign ids in lowercase", async () => {
      apiAnswers([written("Q1", C1, "PAUSED")]);
      const { payload } = await outcome("pause_lead", { leadId: LEAD_ID, campaignIds: [C1.toUpperCase()] });

      expect(calls()[0].data).toEqual({ leadId: LEAD_ID, status: "PAUSED", campaign: [C1] });
      expect(payload.campaigns).toEqual([{ campaign: "Q1", result: "paused" }]);
    });

    it("says the lead is in no campaign when allCampaigns matched none", async () => {
      apiAnswers([]);
      const { title, payload } = await outcome("pause_lead", { leadId: LEAD_ID, allCampaigns: true });

      expect(title).toBe("Lead Not Paused");
      expect(payload).toEqual({ reason: "the lead is in no campaign, apart from stopped ones" });
    });
  });

  describe("resume_lead", () => {
    it("resumes the lead, asking the API not to resume a pause set by LGM", async () => {
      apiAnswers([written("Q1", C1, "RESUME")]);
      const { title, payload } = await outcome("resume_lead", { leadId: LEAD_ID, campaignIds: [C1] });

      expect(calls()[0].data).toEqual({ leadId: LEAD_ID, status: "RESUME", campaign: [C1], confirmNonManualResume: false });
      expect(title).toBe("Lead Resumed");
      expect(payload).toEqual({ campaigns: [{ campaign: "Q1", result: "resumed" }] });
    });

    it("holds a pause set by LGM until the user says yes, with the reason and the id to call again with", async () => {
      apiAnswers([refused("Q1", C1, NEEDS_CONFIRMATION, "CRM_HAS_DEAL")]);
      const { title, payload, text } = await outcome("resume_lead", { leadId: LEAD_ID, campaignIds: [C1] });

      expect(title).toBe("Lead Resume Needs Confirmation");
      expect(payload.campaigns).toEqual([
        { campaign: "Q1", campaignId: C1, result: "waiting for confirmation", pauseReason: "Has an open deal in your CRM" },
      ]);
      expect(payload.hint).toContain("confirmNonManualResume: true");
      expect(payload.hint).toContain("campaignIds");
      expect(payload.hint).toContain("acknowledgedPauseReasons");
      expect(text).not.toContain("CRM_HAS_DEAL");
    });

    it("names a pause set because the lead's company is blacklisted, and says it comes back while the company stays blacklisted", async () => {
      const BLACKLISTED = "Company on your company blacklist: paused again at its next step while it stays blacklisted";
      apiAnswersInTurn(
        [refused("Q1", C1, NEEDS_CONFIRMATION, "IN_EXCLUSION_LIST")],
        [refused("Q1", C1, NEEDS_CONFIRMATION, "IN_EXCLUSION_LIST")],
        [written("Q1", C1, "RESUME")],
      );
      const waiting = await outcome("resume_lead", { leadId: LEAD_ID, campaignIds: [C1] });

      expect(waiting.payload.campaigns).toEqual([{ campaign: "Q1", campaignId: C1, result: "waiting for confirmation", pauseReason: BLACKLISTED }]);
      expect(waiting.text).not.toContain("IN_EXCLUSION_LIST");

      const resumed = await outcome("resume_lead", {
        leadId: LEAD_ID,
        campaignIds: [C1],
        confirmNonManualResume: true,
        acknowledgedPauseReasons: [BLACKLISTED],
      });
      expect(calls()[2].data).toEqual({ leadId: LEAD_ID, status: "RESUME", campaign: [C1], confirmNonManualResume: true });
      expect(resumed.title).toBe("Lead Resumed");
    });

    it.each([[undefined], ["SOMETHING_NEW"]])("labels a missing or unknown pause reason (%s) Unknown reason", async (pausedReason) => {
      apiAnswers([refused("Q1", C1, NEEDS_CONFIRMATION, pausedReason)]);
      const { payload, text } = await outcome("resume_lead", { leadId: LEAD_ID, campaignIds: [C1] });

      expect(payload.campaigns[0].pauseReason).toBe("Unknown reason");
      expect(text).not.toContain("SOMETHING_NEW");
    });

    it("resumes a pause set by LGM once the user said yes to its reason", async () => {
      apiAnswersInTurn([refused("Q1", C1, NEEDS_CONFIRMATION, "CRM_HAS_DEAL")], [written("Q1", C1, "RESUME")]);
      const { title, payload } = await outcome("resume_lead", {
        leadId: LEAD_ID,
        campaignIds: [C1],
        confirmNonManualResume: true,
        acknowledgedPauseReasons: ["Has an open deal in your CRM"],
      });

      expect(calls().map((request) => request.data)).toEqual([
        { leadId: LEAD_ID, status: "RESUME", campaign: [C1], confirmNonManualResume: false },
        { leadId: LEAD_ID, status: "RESUME", campaign: [C1], confirmNonManualResume: true },
      ]);
      expect(title).toBe("Lead Resumed");
      expect(payload).toEqual({ campaigns: [{ campaign: "Q1", result: "resumed" }] });
    });

    it("resumes a pause with no known reason once the user said yes to Unknown reason", async () => {
      apiAnswersInTurn([refused("Q1", C1, NEEDS_CONFIRMATION)], [written("Q1", C1, "RESUME")]);
      const { title } = await outcome("resume_lead", {
        leadId: LEAD_ID,
        campaignIds: [C1],
        confirmNonManualResume: true,
        acknowledgedPauseReasons: ["Unknown reason"],
      });

      expect(calls()[1].data).toEqual({ leadId: LEAD_ID, status: "RESUME", campaign: [C1], confirmNonManualResume: true });
      expect(title).toBe("Lead Resumed");
    });

    it("leaves waiting a campaign whose pause reason the user was not shown", async () => {
      apiAnswersInTurn(
        [refused("Q1", C1, NEEDS_CONFIRMATION, "CRM_HAS_DEAL"), refused("Q2", C2, NEEDS_CONFIRMATION, "OUT_OFFICE")],
        [written("Q1", C1, "RESUME")],
      );
      const { title, payload } = await outcome("resume_lead", {
        leadId: LEAD_ID,
        campaignIds: [C1, C2],
        confirmNonManualResume: true,
        acknowledgedPauseReasons: ["Has an open deal in your CRM"],
      });

      expect(calls()[1].data).toEqual({ leadId: LEAD_ID, status: "RESUME", campaign: [C1], confirmNonManualResume: true });
      expect(title).toBe("Lead Resumed");
      expect(payload.campaigns).toEqual([
        { campaign: "Q1", result: "resumed" },
        { campaign: "Q2", campaignId: C2, result: "waiting for confirmation", pauseReason: "Out of office detected" },
      ]);
      expect(payload.hint).toContain("acknowledgedPauseReasons");
    });

    it("resumes nothing when no acknowledged reason matches", async () => {
      apiAnswers([refused("Q1", C1, NEEDS_CONFIRMATION, "OUT_OFFICE")]);
      const { title } = await outcome("resume_lead", {
        leadId: LEAD_ID,
        campaignIds: [C1],
        confirmNonManualResume: true,
        acknowledgedPauseReasons: ["Has an open deal in your CRM"],
      });

      expect(calls()).toHaveLength(1);
      expect(title).toBe("Lead Resume Needs Confirmation");
    });

    it.each([[["Absent du bureau détecté"]], [[]]])("ignores acknowledgedPauseReasons %j without confirmNonManualResume: true", async (acknowledgedPauseReasons) => {
      apiAnswers([refused("Q1", C1, NEEDS_CONFIRMATION, "CRM_HAS_DEAL")]);
      const result = await call("resume_lead", { leadId: LEAD_ID, campaignIds: [C1], acknowledgedPauseReasons });

      expect(result.isError).toBeFalsy();
      expect(calls().map((request) => request.data)).toEqual([
        { leadId: LEAD_ID, status: "RESUME", campaign: [C1], confirmNonManualResume: false },
      ]);
    });

    it("resumes everywhere and leaves the campaigns paused by LGM waiting for confirmation", async () => {
      apiAnswers([written("Q1", C1, "RESUME"), refused("Q2", C2, NEEDS_CONFIRMATION, "OUT_OFFICE")]);
      const { title, payload } = await outcome("resume_lead", { leadId: LEAD_ID, allCampaigns: true });

      expect(calls()[0].data).toEqual({ leadId: LEAD_ID, status: "RESUME", campaign: "all", confirmNonManualResume: false });
      expect(title).toBe("Lead Resumed");
      expect(payload.campaigns).toEqual([
        { campaign: "Q1", result: "resumed" },
        { campaign: "Q2", campaignId: C2, result: "waiting for confirmation", pauseReason: "Out of office detected" },
      ]);
      expect(payload.hint).toContain("confirmNonManualResume: true");
    });

    it("says a lead that is not paused is not", async () => {
      apiAnswers([refused("Q1", C1, "Lead is not paused")]);
      const { title, payload } = await outcome("resume_lead", { leadId: LEAD_ID, campaignIds: [C1] });

      expect(title).toBe("Lead Not Resumed");
      expect(payload).toEqual({ campaigns: [{ campaign: "Q1", result: "not paused" }] });
    });

    it("relays a refusal outside the contract as not changed, with its reason", async () => {
      apiAnswers([refused("Q1", C1, "Something else happened")]);
      const { title, payload } = await outcome("resume_lead", { leadId: LEAD_ID, campaignIds: [C1] });

      expect(title).toBe("Lead Not Resumed");
      expect(payload).toEqual({ campaigns: [{ campaign: "Q1", result: "not changed", reason: "Something else happened" }] });
    });
  });

  it.each([
    ["pause_lead", "Lead is already STOPPED", "sequence already ended", "Lead Not Paused"],
    ["pause_lead", "Lead is already CONVERTED", "sequence already ended", "Lead Not Paused"],
    ["resume_lead", "Lead is already STOPPED", "sequence already ended", "Lead Not Resumed"],
    ["resume_lead", "Lead is already CONVERTED", "sequence already ended", "Lead Not Resumed"],
  ])("%s says %s as a sequence already ended", async (name, reason, result, expectedTitle) => {
    apiAnswers([refused("Q1", C1, reason)]);
    const { title, payload } = await outcome(name, { leadId: LEAD_ID, campaignIds: [C1] });

    expect(title).toBe(expectedTitle);
    expect(payload).toEqual({ campaigns: [{ campaign: "Q1", result }] });
  });

  it("set_lead_status says Lead Tagged on an empty body, as before this change: the API before lgm-apis #5007 answers it to a written retag and to a lead outside the campaign's audience", async () => {
    mockedAxios.mockResolvedValue({ status: 200, data: "", headers: {} });
    const { title, payload } = await outcome("set_lead_status", { leadId: LEAD_ID, campaignId: C1, status: "INTERESTED" });

    expect(title).toBe("Lead Tagged");
    expect(payload).toEqual({ tag: "INTERESTED" });
  });

  it.each([
    ["pause_lead", { leadId: LEAD_ID, campaignIds: [C1] }, "call again only with campaignIds set to the campaigns where the change is missing."],
    ["resume_lead", { leadId: LEAD_ID, campaignIds: [C1] }, "call again only with campaignIds set to the campaigns where the change is missing."],
    ["set_lead_status", { leadId: LEAD_ID, campaignId: C1, status: "INTERESTED" }, "call again with the same values only if the tag is missing."],
  ])("%s ends in an error saying the API answer has no logs on a body without logs", async (name, args, retry) => {
    mockedAxios.mockResolvedValue({ status: 200, data: { statusCode: 200 }, headers: {} });
    const result = await call(name, args);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("The LGM API answer has no logs.");
    expect(result.content[0].text).toContain(
      "The outcome is unknown: tell the user; the lead's status shows in the campaign's leads list in the LGM app for the campaigns this call targeted (with allCampaigns, those search_lead lists); then ",
    );
    expect(result.content[0].text).toContain(retry);
  });

  it("never relays leadUpdated, statusCode or the raw pause reason", async () => {
    apiAnswers([written("Q1", C1, "PAUSED"), refused("Q2", C2, "Lead is already PAUSED", "OUT_OFFICE")]);
    const { text } = await outcome("pause_lead", { leadId: LEAD_ID, allCampaigns: true });

    ["leadUpdated", "statusCode", "leadStatus", "pausedReason", "OUT_OFFICE", C1, C2].forEach((value) => expect(text).not.toContain(value));
  });

  it.each([
    ["pause_lead", { leadId: LEAD_ID }],
    ["pause_lead", { leadId: LEAD_ID, campaignIds: [C1], allCampaigns: true }],
    ["pause_lead", { leadId: LEAD_ID, campaignIds: [], allCampaigns: false }],
    ["pause_lead", { leadId: "abc", campaignIds: [C1] }],
    ["pause_lead", { leadId: LEAD_ID, campaignIds: ["abc"] }],
    ["resume_lead", { leadId: LEAD_ID }],
    ["resume_lead", { leadId: LEAD_ID, campaignIds: [C1], allCampaigns: true }],
    ["resume_lead", { leadId: LEAD_ID, allCampaigns: true, confirmNonManualResume: true }],
    ["resume_lead", { leadId: LEAD_ID, campaignIds: [C1], confirmNonManualResume: true }],
    ["resume_lead", { leadId: LEAD_ID, campaignIds: [C1], confirmNonManualResume: true, acknowledgedPauseReasons: [] }],
    ["resume_lead", { leadId: LEAD_ID, campaignIds: [C1], confirmNonManualResume: true, acknowledgedPauseReasons: ["Absent du bureau détecté"] }],
    ["set_lead_status", { leadId: LEAD_ID, campaignId: "all", status: "INTERESTED" }],
    ["set_lead_status", { leadId: "abc", campaignId: C1, status: "INTERESTED" }],
  ])("%s refuses %j without calling the API", async (name, args) => {
    const result = await call(name, args);

    expect(result.isError).toBe(true);
    expect(calls()).toHaveLength(0);
  });

  it.each(["pause_lead", "resume_lead", "set_lead_status"])("%s says where to get the leadId of an unknown lead", async (name) => {
    mockedAxios.mockResolvedValue({ status: 404, data: { message: "Lead not found" }, headers: {} });
    const args = name === "set_lead_status" ? { leadId: LEAD_ID, campaignId: C1, status: "INTERESTED" } : { leadId: LEAD_ID, campaignIds: [C1] };
    const result = await call(name, args);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Lead not found");
    expect(result.content[0].text).toContain("get the leadId from search_lead, with the same workspaceId");
  });

  const PAUSED_THERE = 'an "already paused" answer means the lead is paused there';
  const NO_LONGER_PAUSED_THERE = 'a "not paused" answer means the lead is no longer paused there';
  it.each([
    ["pause_lead", 408, PAUSED_THERE],
    ["resume_lead", 408, NO_LONGER_PAUSED_THERE],
    ["pause_lead", 500, PAUSED_THERE],
    ["resume_lead", 500, NO_LONGER_PAUSED_THERE],
  ])("%s on a %s says calling again is safe, and what the retry's answer says of the lead", async (name, status, retryState) => {
    mockedAxios.mockResolvedValue({ status, data: status === 500 ? { message: "Database unavailable" } : {}, headers: {} });
    const result = await call(name, { leadId: LEAD_ID, campaignIds: [C1] });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(`calling ${name} again with the same values is safe and returns the outcome`);
    expect(result.content[0].text).toContain(retryState);
    expect(result.content[0].text.includes("tell the user, and call again on their next message, not in this turn")).toBe(status === 408);
  });

  it.each(["pause_lead", "resume_lead"])("%s does not replay a 5xx", async (name) => {
    mockedAxios.mockResolvedValue({ status: 502, data: {}, headers: {} });
    const result = await call(name, { leadId: LEAD_ID, campaignIds: [C1] });

    expect(result.isError).toBe(true);
    expect(calls()).toHaveLength(1);
  });

  describe("set_lead_status reads the per-campaign logs", () => {
    const tag = (status = "INTERESTED") => outcome("set_lead_status", { leadId: LEAD_ID, campaignId: C1, status });

    // lgm-apis answers this same log to a tag that stops a running sequence and to a new tag on an ended one.
    it("tags without saying whether the sequence stopped", async () => {
      apiAnswers([written("Q1", C1, "INTERESTED")]);
      const { title, payload } = await tag();

      expect(calls()[0].data).toEqual({ leadId: LEAD_ID, status: "INTERESTED", campaign: C1 });
      expect(title).toBe("Lead Tagged");
      expect(payload).toEqual({ tag: "INTERESTED" });
    });

    it.each(["Lead is already STOPPED", "Lead is already CONVERTED"])("keeps the same tag on an ended sequence (%s)", async (reason) => {
      apiAnswers([refused("Q1", C1, reason)]);
      const { title, payload } = await tag();

      expect(title).toBe("Lead Tagged");
      expect(payload).toEqual({ tag: "INTERESTED" });
    });

    it.each([
      [[refused("Q1", C1, "Lead is not in this campaign")], "this lead is not in this campaign's audience"],
      [[refused("Q1", C1, "Campaign is stopped")], "this campaign is stopped"],
      [[], "no campaign with this id in this workspace"],
    ])("does not tag when the API wrote nothing (%j)", async (logs, reason) => {
      apiAnswers(logs);
      const { title, payload } = await tag();

      expect(title).toBe("Lead Tag Not Applied");
      expect(payload.reason).toBe(reason);
      expect(payload.hint).toContain("get_lead_logs");
    });

    it("does not call a refusal outside the contract a tag, and relays its reason", async () => {
      apiAnswers([refused("Q1", C1, "Something else happened")]);
      const { title, payload } = await tag();

      expect(title).toBe("Lead Tag Not Applied");
      expect(payload).toEqual({ reason: "Something else happened" });
    });
  });

  it("points a suspension to pause_lead and resume_lead, in set_lead_status and the instructions", async () => {
    const { tools } = await client.listTools();
    const description = tools.find((tool) => tool.name === "set_lead_status")?.description;

    expect(description).toContain("pause_lead");
    expect(description).toContain("resume_lead");
    expect(client.getInstructions()).toContain("call pause_lead");
    expect(client.getInstructions()).toContain("call resume_lead");
  });
});
