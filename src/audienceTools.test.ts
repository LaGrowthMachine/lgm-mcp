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

const VIVATECH_ID = "66f1c20b8a5d7e1234567890";
const DRH_ID = "66f1c20b8a5d7e1234567891";
const PENDING_ID = "66f1c20b8a5d7e1234567892";
const OTHER_ID = "66f1c20b8a5d7e1234567893";
const UNKNOWN_ID = "66f1c20b8a5d7e12345678ff";
const CAMPAIGN_ID = "64f0c2a1b3d4e5f6a7b8c9d0";
const READY_CAMPAIGN_ID = "64f0c2a1b3d4e5f6a7b8c9d1";

const KEEP_VIVATECH = 'delete audiences, keep their leads: "Salon VivaTech 2026"';
const KEEP_BOTH = 'delete audiences, keep their leads: "DRH SaaS France", "Salon VivaTech 2026"';

type AxiosConfig = { method: string; url: string; data?: Record<string, unknown>; timeout?: number };
type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };
type ListedAudience = { id: string; name: string; size: number; deletionPending?: boolean };
type Answer = { status: number; data: unknown; headers?: Record<string, string> } | Error;

// Répond comme lgm-apis : liste sur GET /flow/audiences, création, renommage et
// suppression lancée en arrière-plan ; une réponse forcée par audience remplace le 200 de la suppression.
let audiences: ListedAudience[];
let deleteAnswers: Record<string, Answer>;
let writeAnswer: Answer | undefined;

const respond = (answer: Answer) => {
  if (answer instanceof Error) throw answer;
  return { headers: {}, ...answer };
};

const mockApi = (): void => {
  mockedAxios.mockImplementation(async (config: AxiosConfig) => {
    const { pathname } = new URL(config.url);
    if (pathname === "/flow/audiences" && config.method === "GET") {
      return respond({ status: 200, data: { statusCode: 200, audiences } });
    }
    if (pathname === "/flow/audiences/create" && config.method === "POST") {
      return respond(writeAnswer ?? { status: 200, data: { statusCode: 200, audience: { id: VIVATECH_ID, name: config.data?.name } } });
    }
    const rename = pathname.match(/^\/flow\/audiences\/([0-9a-f]{24})\/rename$/);
    if (rename && config.method === "POST") {
      return respond(
        writeAnswer ?? {
          status: 200,
          data: { statusCode: 200, data: { id: rename[1], name: config.data?.name, size: 0, type: "CLASSIC", createdAt: "2026-11-10T09:00:00.000Z" } },
        },
      );
    }
    const removal = pathname.match(/^\/flow\/audiences\/([0-9a-f]{24})$/);
    if (removal && config.method === "DELETE") {
      const audience = audiences.find((candidate) => candidate.id === removal[1]);
      return respond(
        deleteAnswers[removal[1]] ?? {
          status: 200,
          data: { statusCode: 200, data: { ...audience, deleteLeads: config.data?.deleteLeads, deletionPending: true } },
        },
      );
    }
    return respond({ status: 404, data: { error: "Not found" } });
  });
};

const calls = (): AxiosConfig[] => mockedAxios.mock.calls.map(([config]) => config as AxiosConfig);
const deleteCalls = (): AxiosConfig[] => calls().filter((config) => config.method === "DELETE");
const writeCalls = (): AxiosConfig[] => calls().filter((config) => config.method !== "GET");
const payloadOf = (result: ToolResult): Record<string, unknown> => JSON.parse(result.content[0].text.replace(/^## [^\n]*\n\n/, ""));
const titleOf = (result: ToolResult): string => result.content[0].text.split("\n")[0];

const audienceUsedBy = (campaigns: Array<{ id: string; name: string; status: string }>): Answer => ({
  status: 400,
  data: {
    error: "Audience DRH SaaS France is used in 1 campaign(s). Set campaign(s) with another audience before deleting audience DRH SaaS France",
    errors: [{ code: "AUDIENCE_USED_BY_ACTIVE_CAMPAIGNS", message: "The audience is used by running, paused or ready-to-launch campaigns", campaigns }],
  },
});
const AUDIENCE_NOT_FOUND: Answer = {
  status: 404,
  data: { error: "Audience not found", errors: [{ code: "AUDIENCE_NOT_FOUND", message: "The audience was not found in the workspace" }] },
};
const NAME_ALREADY_USED: Answer = {
  status: 400,
  data: {
    error: "Audience name already exists",
    errors: [{ code: "AUDIENCE_NAME_ALREADY_USED", message: "Another audience of the workspace already has this name" }],
  },
};

describe("audience management tools", () => {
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

  afterAll(async () => {
    await client.close();
    delete process.env.LGM_API_KEY;
    delete process.env.LGM_DISABLE_TELEMETRY;
  });

  beforeEach(() => {
    mockedAxios.mockReset();
    audiences = [
      { id: VIVATECH_ID, name: "Salon VivaTech 2026", size: 0 },
      { id: DRH_ID, name: "DRH SaaS France", size: 240 },
      { id: PENDING_ID, name: "Old leads", size: 12, deletionPending: true },
      { id: OTHER_ID, name: "Other", size: 30, deletionPending: false },
    ];
    deleteAnswers = {};
    writeAnswer = undefined;
    mockApi();
  });

  describe("create_audience", () => {
    it("creates an empty audience from its name and answers with the id of the body's `audience`", async () => {
      const result = await call("create_audience", { name: "Salon VivaTech 2026" });

      expect(result.isError).toBeFalsy();
      expect(calls()).toHaveLength(1);
      expect(calls()[0].method).toBe("POST");
      expect(new URL(calls()[0].url).pathname).toBe("/flow/audiences/create");
      expect(calls()[0].data).toEqual({ name: "Salon VivaTech 2026" });
      expect(titleOf(result)).toBe("## Audience Created");
      expect(payloadOf(result)).toEqual({ id: VIVATECH_ID, name: "Salon VivaTech 2026" });
    });

    it("refuses a name already used with the reason and an invitation to suggest another name", async () => {
      writeAnswer = NAME_ALREADY_USED;

      const result = await call("create_audience", { name: "DRH SaaS France" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        "Error (400): The audience cannot be created: Another audience of the workspace already has this name — suggest another " +
          "name to the user; an audience being deleted keeps its name until its deletion ends",
      );
    });

    it("does not retry a server error and says the creation may have happened, without the name-taken hint", async () => {
      writeAnswer = { status: 502, data: "" };

      const result = await call("create_audience", { name: "Salon VivaTech 2026" });

      expect(result.isError).toBe(true);
      expect(writeCalls()).toHaveLength(1);
      expect(result.content[0].text).toBe(
        "Error: LGM did not confirm the creation, which may have happened — check list_audiences before trying again.",
      );
    });

    it.each(["create_audience", "rename_audience"])("%s refuses a name of 101 characters with the limit, without calling the API", async (tool) => {
      const result = await call(tool, { audienceId: VIVATECH_ID, name: "a".repeat(101) });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("100 characters");
      expect(calls()).toHaveLength(0);
    });
  });

  describe("create_audience_from_url", () => {
    const IDENTITY_ID = "6650f1c2a1b2c3d4e5f60718";

    it.each([
      "https://www.linkedin.com/search/results/people/?keywords=cto",
      "https://linkedin.com/sales/search/people?query=(keywords%3Acto)",
      "https://www.linkedin.com/posts/jane-doe_activity-7123456789-abcd",
      "https://www.linkedin.com/events/7123456789/",
    ])("imports from %s, sent to the API as linkedinUrl", async (url) => {
      mockedAxios.mockResolvedValue({ status: 200, data: { statusCode: 200 }, headers: {} });

      const result = await call("create_audience_from_url", {
        audience: "Salon VivaTech 2026",
        professionalSocialNetworkUrl: url,
        identityId: IDENTITY_ID,
        professionalSocialNetworkPostCategory: "like",
      });

      expect(result.isError).toBeFalsy();
      expect(calls()[0].data).toEqual({ audience: "Salon VivaTech 2026", linkedinUrl: url, identityId: IDENTITY_ID, linkedinPostCategory: "like" });
    });

    it.each(["https://example.com/search/results/people/", "http://www.linkedin.com/search/results/people/", "https://fr.linkedin.com/in/jane", "not a url"])(
      "refuses %s before any API call, without naming a domain",
      async (url) => {
        const result = await call("create_audience_from_url", { audience: "Salon VivaTech 2026", professionalSocialNetworkUrl: url, identityId: IDENTITY_ID });

        expect(result.isError).toBe(true);
        expect(calls()).toHaveLength(0);
        expect(result.content[0].text.replace(url, "")).not.toMatch(/linkedin/i);
      },
    );

    it.each(["http://www.linkedin.com/search/results/people/", "https://fr.linkedin.com/in/jane"])("says what the URL must start with (%s)", async (url) => {
      const result = await call("create_audience_from_url", { audience: "Salon VivaTech 2026", professionalSocialNetworkUrl: url, identityId: IDENTITY_ID });

      expect(result.content[0].text).toContain("starting with https://www. or https:// directly (no country subdomain such as fr., no http://)");
    });
  });

  describe("rename_audience", () => {
    it("renames the audience and answers with its new name", async () => {
      const result = await call("rename_audience", { audienceId: VIVATECH_ID, name: "VivaTech 2026 – visiteurs" });

      expect(result.isError).toBeFalsy();
      expect(calls()).toHaveLength(1);
      expect(calls()[0].method).toBe("POST");
      expect(new URL(calls()[0].url).pathname).toBe(`/flow/audiences/${VIVATECH_ID}/rename`);
      expect(calls()[0].data).toEqual({ name: "VivaTech 2026 – visiteurs" });
      expect(titleOf(result)).toBe("## Audience Renamed");
      expect(payloadOf(result)).toEqual({ id: VIVATECH_ID, name: "VivaTech 2026 – visiteurs" });
    });

    it("refuses a malformed audience id without calling the API", async () => {
      const result = await call("rename_audience", { audienceId: "abc", name: "VivaTech" });

      expect(result.isError).toBe(true);
      expect(calls()).toHaveLength(0);
    });

    it("refuses a name used by another audience with the reason and the fix", async () => {
      writeAnswer = NAME_ALREADY_USED;

      const result = await call("rename_audience", { audienceId: VIVATECH_ID, name: "DRH SaaS France" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        "Error (400): The audience cannot be renamed: Another audience of the workspace already has this name — suggest another " +
          "name to the user; an audience being deleted keeps its name until its deletion ends",
      );
    });

    it("refuses an unknown audience and points to list_audiences", async () => {
      writeAnswer = AUDIENCE_NOT_FOUND;

      const result = await call("rename_audience", { audienceId: UNKNOWN_ID, name: "VivaTech" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        "Error (404): The audience cannot be renamed: The audience was not found in the workspace — use an audienceId from " +
          "list_audiences, with the same workspaceId if one was used",
      );
    });

    it("does not retry a server error and says the rename may have happened", async () => {
      writeAnswer = { status: 502, data: "" };

      const result = await call("rename_audience", { audienceId: VIVATECH_ID, name: "VivaTech" });

      expect(result.isError).toBe(true);
      expect(writeCalls()).toHaveLength(1);
      expect(result.content[0].text).toBe(
        "Error: LGM did not confirm the rename, which may have happened — list_audiences shows the current name.",
      );
    });

    it("says on a timeout that the rename may have happened and that list_audiences shows the current name", async () => {
      jest.mocked(axios.isAxiosError).mockReturnValueOnce(true);
      writeAnswer = Object.assign(new Error("timeout of 10000ms exceeded"), { code: "ECONNABORTED" });

      const result = await call("rename_audience", { audienceId: VIVATECH_ID, name: "VivaTech" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        "Error: LGM did not confirm the rename, which may have happened — list_audiences shows the current name.",
      );
    });
  });

  describe("delete_audience — preview", () => {
    it.each([{}, { confirm: false }])("reads the list once and deletes nothing (%j)", async (confirmation) => {
      const result = await call("delete_audience", { audienceIds: [VIVATECH_ID], ...confirmation });

      expect(result.isError).toBeFalsy();
      expect(calls()).toHaveLength(1);
      expect(new URL(calls()[0].url).pathname).toBe("/flow/audiences");
      expect(titleOf(result)).toBe("## Audience Deletion Preview — confirmation required");
      expect(payloadOf(result)).toEqual({
        audiences: [{ id: VIVATECH_ID, name: "Salon VivaTech 2026", size: 0 }],
        leads: "The 0 leads stay in the workspace and in their other audiences.",
        acknowledgement: KEEP_VIVATECH,
        nextStep: expect.stringContaining("confirm=true and acknowledgement"),
      });
    });

    it("lists each audience with its number of leads and acknowledges the sorted names", async () => {
      const result = await call("delete_audience", { audienceIds: [VIVATECH_ID, DRH_ID] });

      expect(payloadOf(result)).toMatchObject({
        audiences: [
          { id: VIVATECH_ID, name: "Salon VivaTech 2026", size: 0 },
          { id: DRH_ID, name: "DRH SaaS France", size: 240 },
        ],
        acknowledgement: KEEP_BOTH,
      });
      expect(deleteCalls()).toHaveLength(0);
    });

    it("with deleteLeads=true, says one audience's leads are deleted from the workspace, for good, their conversations kept", async () => {
      const result = await call("delete_audience", { audienceIds: [DRH_ID], deleteLeads: true });

      expect(payloadOf(result)).toMatchObject({
        leads: "The 240 leads will be deleted from the workspace and from all its audiences, with no way to restore them; their inbox conversations stay.",
        acknowledgement: 'delete audiences and their leads: "DRH SaaS France" (240 leads)',
      });
      expect(deleteCalls()).toHaveLength(0);
    });

    it("with deleteLeads=true over several audiences, gives an upper bound that counts twice a lead in two of them", async () => {
      const result = await call("delete_audience", { audienceIds: [DRH_ID, OTHER_ID], deleteLeads: true });

      expect(payloadOf(result).leads).toBe(
        "Up to 270 leads (a lead in two of these audiences is counted twice) will be deleted from the workspace and from all its " +
          "audiences, with no way to restore them; their inbox conversations stay.",
      );
      expect(payloadOf(result).acknowledgement).toBe('delete audiences and their leads: "DRH SaaS France" (240 leads), "Other" (30 leads)');
    });

    it("deduplicates the ids, whatever their case", async () => {
      const result = await call("delete_audience", { audienceIds: [DRH_ID, DRH_ID.toUpperCase(), DRH_ID] });

      expect(payloadOf(result).audiences).toEqual([{ id: DRH_ID, name: "DRH SaaS France", size: 240 }]);
    });

    it("accepts up to 25 audiences and refuses 26 without calling the API", async () => {
      audiences = Array.from({ length: 26 }, (_, index) => ({
        id: `66f1c20b8a5d7e12345679${index.toString(16).padStart(2, "0")}`,
        name: `Audience ${index}`,
        size: 1,
      }));
      const ids = audiences.map((audience) => audience.id);

      const accepted = await call("delete_audience", { audienceIds: ids.slice(0, 25) });

      expect(accepted.isError).toBeFalsy();
      expect(payloadOf(accepted).audiences).toHaveLength(25);

      mockedAxios.mockClear();
      const refused = await call("delete_audience", { audienceIds: ids });

      expect(refused.isError).toBe(true);
      // The wording of the refusal belongs to the MCP SDK and changes between versions: check the field and the limit only.
      expect(refused.content[0].text).toContain("audienceIds");
      expect(refused.content[0].text).toMatch(/\b25\b/);
      expect(calls()).toHaveLength(0);
    });
  });

  describe("delete_audience — unknown or already deleting audiences", () => {
    it("lists on the preview an id that is not in the workspace apart, out of the acknowledgement, without DELETE", async () => {
      const result = await call("delete_audience", { audienceIds: [VIVATECH_ID, UNKNOWN_ID] });

      expect(result.isError).toBeFalsy();
      expect(payloadOf(result)).toMatchObject({
        audiences: [{ id: VIVATECH_ID }],
        notInList: [{ id: UNKNOWN_ID, reason: expect.stringContaining("not in the audiences of this workspace") }],
        acknowledgement: KEEP_VIVATECH,
      });
      expect(deleteCalls()).toHaveLength(0);
    });

    it("refuses on the preview when no requested id is in the list, without acknowledgement nor DELETE", async () => {
      const result = await call("delete_audience", { audienceIds: [UNKNOWN_ID] });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(`No audience deleted: ${UNKNOWN_ID}`);
      expect(result.content[0].text).not.toContain("acknowledgement");
      expect(deleteCalls()).toHaveLength(0);
    });

    it("on confirm, refuses when an acknowledged audience left the list since the preview, without calling DELETE", async () => {
      audiences = audiences.filter((audience) => audience.id !== DRH_ID);
      const acknowledgedGone = await call("delete_audience", { audienceIds: [VIVATECH_ID, DRH_ID], confirm: true, acknowledgement: KEEP_BOTH });

      expect(acknowledgedGone.isError).toBe(true);
      expect(acknowledgedGone.content[0].text).toContain("Call delete_audience again with confirm=false");
      expect(deleteCalls()).toHaveLength(0);
    });

    it("on confirm, refuses when no requested id is in the list anymore, without calling DELETE", async () => {
      const result = await call("delete_audience", { audienceIds: [UNKNOWN_ID], confirm: true, acknowledgement: KEEP_VIVATECH });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("No audience deleted");
      expect(result.content[0].text).toContain("check list_audiences");
      expect(deleteCalls()).toHaveLength(0);
    });

    // The only way to restart a deletion that stopped is a new DELETE, and LGM keeps no trace of the mode it started with.
    it.each([false, true])(
      "deletes again an audience already being deleted, flagged on the preview and acknowledged with the others (deleteLeads=%s)",
      async (deleteLeads) => {
        const preview = await call("delete_audience", { audienceIds: [VIVATECH_ID, PENDING_ID], deleteLeads });

        expect(payloadOf(preview)).toMatchObject({
          audiences: [
            { id: VIVATECH_ID, name: "Salon VivaTech 2026", size: 0 },
            { id: PENDING_ID, name: "Old leads", size: 12 },
          ],
          alreadyBeingDeleted: [{ id: PENDING_ID, name: "Old leads" }],
          alreadyBeingDeletedNote: "Their deletion had already started: it starts again, and the leads they still have follow this deletion's choice.",
          acknowledgement: deleteLeads
            ? 'delete audiences and their leads: "Old leads" (12 leads), "Salon VivaTech 2026" (0 leads)'
            : 'delete audiences, keep their leads: "Old leads", "Salon VivaTech 2026"',
        });
        expect(deleteCalls()).toHaveLength(0);

        const result = await call("delete_audience", {
          audienceIds: [VIVATECH_ID, PENDING_ID],
          deleteLeads,
          confirm: true,
          acknowledgement: payloadOf(preview).acknowledgement,
        });

        expect(result.isError).toBeFalsy();
        expect(deleteCalls().map((config) => [new URL(config.url).pathname, config.data?.deleteLeads])).toEqual([
          [`/flow/audiences/${VIVATECH_ID}`, deleteLeads],
          [`/flow/audiences/${PENDING_ID}`, deleteLeads],
        ]);
        expect(payloadOf(result).deletionStarted).toEqual([
          { id: VIVATECH_ID, name: "Salon VivaTech 2026", size: 0 },
          { id: PENDING_ID, name: "Old leads", size: 12 },
        ]);
      },
    );

    it("refuses to delete again an audience already being deleted without the acknowledgement that names it", async () => {
      const result = await call("delete_audience", { audienceIds: [VIVATECH_ID, PENDING_ID], confirm: true, acknowledgement: KEEP_VIVATECH });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Call delete_audience again with confirm=false");
      expect(deleteCalls()).toHaveLength(0);
    });
  });

  describe("delete_audience — acknowledgement guard", () => {
    it.each([
      ["absent", { audienceIds: [VIVATECH_ID], confirm: true }],
      ["for the other deleteLeads mode", { audienceIds: [VIVATECH_ID], confirm: true, deleteLeads: true, acknowledgement: KEEP_VIVATECH }],
      ["for other audiences", { audienceIds: [VIVATECH_ID, DRH_ID], confirm: true, acknowledgement: KEEP_VIVATECH }],
    ])("refuses an acknowledgement %s, without giving the new one nor deleting", async (_case, args) => {
      const result = await call("delete_audience", args);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Call delete_audience again with confirm=false");
      expect(result.content[0].text).not.toContain("delete audiences");
      expect(deleteCalls()).toHaveLength(0);
    });

    it("with deleteLeads=true, refuses an acknowledgement given before an import changed the number of leads", async () => {
      const preview = await call("delete_audience", { audienceIds: [DRH_ID], deleteLeads: true });
      audiences[1].size = 260;

      const result = await call("delete_audience", {
        audienceIds: [DRH_ID],
        deleteLeads: true,
        confirm: true,
        acknowledgement: payloadOf(preview).acknowledgement,
      });

      expect(result.isError).toBe(true);
      expect(deleteCalls()).toHaveLength(0);
    });

    it("accepts the acknowledgement with surrounding spaces or in another Unicode form", async () => {
      audiences[0].name = "Café VivaTech";

      const result = await call("delete_audience", {
        audienceIds: [VIVATECH_ID],
        confirm: true,
        acknowledgement: '  delete audiences, keep their leads: "Café VivaTech" ',
      });

      expect(result.isError).toBeFalsy();
      expect(deleteCalls()).toHaveLength(1);
    });

    it("refuses an acknowledgement given before the audience was renamed", async () => {
      audiences[0].name = "VivaTech 2026 – visiteurs";

      const result = await call("delete_audience", { audienceIds: [VIVATECH_ID], confirm: true, acknowledgement: KEEP_VIVATECH });

      expect(result.isError).toBe(true);
      expect(deleteCalls()).toHaveLength(0);
    });

    it("keeps the leads when confirmed with the acknowledgement of a preview without deleteLeads", async () => {
      const result = await call("delete_audience", { audienceIds: [VIVATECH_ID], confirm: true, acknowledgement: KEEP_VIVATECH });

      expect(result.isError).toBeFalsy();
      expect(deleteCalls()).toHaveLength(1);
      expect(deleteCalls()[0].data).toEqual({ deleteLeads: false });
    });

    it("deletes the leads when confirmed with the acknowledgement of a preview with deleteLeads=true", async () => {
      const preview = await call("delete_audience", { audienceIds: [DRH_ID], deleteLeads: true });

      const result = await call("delete_audience", {
        audienceIds: [DRH_ID],
        deleteLeads: true,
        confirm: true,
        acknowledgement: payloadOf(preview).acknowledgement,
      });

      expect(result.isError).toBeFalsy();
      expect(deleteCalls()).toHaveLength(1);
      expect(deleteCalls()[0].data).toEqual({ deleteLeads: true });
      expect(payloadOf(result).leads).toBe("The 240 leads are being deleted from the workspace and from all its audiences, with no way to restore them; their inbox conversations stay.");
    });
  });

  describe("delete_audience — confirmation", () => {
    it("starts one DELETE per audience, in sequence, and reports each one", async () => {
      const result = await call("delete_audience", { audienceIds: [VIVATECH_ID, DRH_ID], confirm: true, acknowledgement: KEEP_BOTH });

      expect(result.isError).toBeFalsy();
      expect(titleOf(result)).toBe("## Audience Deletion Started");
      expect(deleteCalls().map((config) => [new URL(config.url).pathname, config.data])).toEqual([
        [`/flow/audiences/${VIVATECH_ID}`, { deleteLeads: false }],
        [`/flow/audiences/${DRH_ID}`, { deleteLeads: false }],
      ]);
      expect(payloadOf(result)).toEqual({
        deletionStarted: [
          { id: VIVATECH_ID, name: "Salon VivaTech 2026", size: 0 },
          { id: DRH_ID, name: "DRH SaaS France", size: 240 },
        ],
        leads: "Their leads stay in the workspace and in their other audiences.",
        notDeleted: [],
        notAttempted: [],
        nextStep: "Each audience is deleted in the background and disappears from list_audiences when done.",
      });
    });

    it("refuses an audience used by a running campaign, citing it, and offers set_campaign_audience to a ready one only", async () => {
      deleteAnswers[DRH_ID] = audienceUsedBy([
        { id: CAMPAIGN_ID, name: "DRH SaaS – LinkedIn", status: "RUNNING" },
        { id: READY_CAMPAIGN_ID, name: "DRH SaaS – Email", status: "READY" },
      ]);

      const result = await call("delete_audience", { audienceIds: [DRH_ID], confirm: true, acknowledgement: 'delete audiences, keep their leads: "DRH SaaS France"' });

      expect(result.isError).toBe(true);
      expect(titleOf(result)).toBe("## No Audience Deleted");
      const [refused] = payloadOf(result).notDeleted as Array<{ reason: string; campaigns: Array<Record<string, string>> }>;
      expect(refused.reason).toBe("The audience is used by running, paused or ready-to-launch campaigns");
      expect(refused.campaigns).toEqual([
        {
          id: CAMPAIGN_ID,
          name: "DRH SaaS – LinkedIn",
          status: "RUNNING",
          fix: "a launched campaign keeps its audience: this audience cannot be deleted while that campaign is running or paused",
        },
        { id: READY_CAMPAIGN_ID, name: "DRH SaaS – Email", status: "READY", fix: expect.stringContaining("set_campaign_audience") },
      ]);
      expect(refused.campaigns[0].fix).not.toContain("set_campaign_audience");
      expect(payloadOf(result).nextStep).toBe(
        "Show the user the reason of each audience in notDeleted, with its campaigns and their fix, if any. Before trying again, the " +
          "audiences in notAttempted or notDeleted need a new preview (confirm=false) and a new approval from the user.",
      );
    });

    it("goes on with the other audiences after a used or not-found refusal", async () => {
      deleteAnswers[VIVATECH_ID] = AUDIENCE_NOT_FOUND;
      deleteAnswers[DRH_ID] = audienceUsedBy([{ id: CAMPAIGN_ID, name: "DRH SaaS – LinkedIn", status: "PAUSED" }]);

      const result = await call("delete_audience", {
        audienceIds: [VIVATECH_ID, DRH_ID, OTHER_ID],
        confirm: true,
        acknowledgement: 'delete audiences, keep their leads: "DRH SaaS France", "Other", "Salon VivaTech 2026"',
      });

      expect(result.isError).toBeFalsy();
      expect(deleteCalls()).toHaveLength(3);
      expect(payloadOf(result)).toMatchObject({
        deletionStarted: [{ id: OTHER_ID, name: "Other", size: 30 }],
        notDeleted: [
          { id: VIVATECH_ID, reason: "The audience was not found in the workspace" },
          { id: DRH_ID, campaigns: [{ status: "PAUSED", fix: expect.stringContaining("a launched campaign keeps its audience") }] },
        ],
        notAttempted: [],
      });
    });

    it.each([
      [401, { error: "Unauthorized" }, "Authentication failed"],
      [403, { error: "Forbidden" }, "Forbidden"],
      [429, { error: "Too many requests" }, "Rate limit exceeded"],
      [400, { error: "\"deleteLeads\" must be a boolean" }, "\"deleteLeads\" must be a boolean"],
      [404, { error: "Not found" }, "Not found"],
    ])("stops at a %s, with its reason, and leaves the remaining audiences not attempted", async (status, data, reason) => {
      deleteAnswers[VIVATECH_ID] = { status, data };

      const result = await call("delete_audience", { audienceIds: [VIVATECH_ID, DRH_ID], confirm: true, acknowledgement: KEEP_BOTH });

      expect(result.isError).toBe(true);
      expect(titleOf(result)).toBe("## No Audience Deleted");
      expect(deleteCalls()).toHaveLength(1);
      expect(payloadOf(result)).toMatchObject({
        deletionStarted: [],
        notDeleted: [{ id: VIVATECH_ID, reason: expect.stringContaining(reason) }],
        notAttempted: [{ id: DRH_ID, name: "DRH SaaS France" }],
      });
    });

    it.each([
      ["in seconds", "12", 12],
      ["as an HTTP date", "Fri, 13 Nov 2026 12:00:00 GMT", 60],
    ])("on a 429 whose Retry-After is %s, gives the wait and says why the rest was not tried", async (_case, header, wait) => {
      deleteAnswers[VIVATECH_ID] = { status: 429, data: { error: "Too many requests" }, headers: { "retry-after": header } };

      const result = await call("delete_audience", { audienceIds: [VIVATECH_ID, DRH_ID], confirm: true, acknowledgement: KEEP_BOTH });

      expect(payloadOf(result)).toMatchObject({
        notDeleted: [{ id: VIVATECH_ID, retryAfter: wait }],
        notAttempted: [{ id: DRH_ID }],
      });
      expect(payloadOf(result).nextStep).toEqual(
        expect.stringContaining(`were not tried, after what happened to "Salon VivaTech 2026" (see notDeleted)`),
      );
      expect(payloadOf(result).nextStep).toEqual(expect.stringContaining(`wait ${wait} seconds before trying again`));
    });

    it("on a 429 while reading the list to confirm, deletes nothing and gives the wait", async () => {
      const api = mockedAxios.getMockImplementation() as (config: AxiosConfig) => Promise<unknown>;
      mockedAxios.mockImplementation(async (config: AxiosConfig) =>
        config.method === "GET" ? respond({ status: 429, data: { error: "Too many requests" }, headers: { "retry-after": "7" } }) : api(config),
      );

      const result = await call("delete_audience", { audienceIds: [VIVATECH_ID], confirm: true, acknowledgement: KEEP_VIVATECH });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("No audience deleted: LGM's rate limit — wait 7 seconds, then call again with the same arguments.");
      expect(deleteCalls()).toHaveLength(0);
    });

    it.each([
      ["a server error", { status: 502, data: "" }],
      ["a network error", new Error("socket hang up")],
    ])("stops at %s, without retrying, and says the deletion may have started", async (_case, answer) => {
      deleteAnswers[VIVATECH_ID] = answer;

      const result = await call("delete_audience", { audienceIds: [VIVATECH_ID, DRH_ID], confirm: true, acknowledgement: KEEP_BOTH });

      expect(result.isError).toBe(true);
      expect(titleOf(result)).toBe("## Audience Deletion Unconfirmed");
      expect(deleteCalls()).toHaveLength(1);
      expect(payloadOf(result)).toMatchObject({
        notDeleted: [{ id: VIVATECH_ID, reason: "LGM did not confirm the deletion, which may have started" }],
        notAttempted: [{ id: DRH_ID, name: "DRH SaaS France" }],
      });
    });

    it("stops at a timeout and says the deletion may have started", async () => {
      jest.mocked(axios.isAxiosError).mockReturnValueOnce(true);
      deleteAnswers[VIVATECH_ID] = Object.assign(new Error("timeout of 10000ms exceeded"), { code: "ECONNABORTED" });

      const result = await call("delete_audience", { audienceIds: [VIVATECH_ID], confirm: true, acknowledgement: KEEP_VIVATECH });

      expect(result.isError).toBe(true);
      expect(titleOf(result)).toBe("## Audience Deletion Unconfirmed");
      expect(deleteCalls()).toHaveLength(1);
    });

    const COULD_NOT_START: Answer = {
      status: 503,
      data: {
        error: "The audience deletion could not be started, please retry",
        errors: [{ code: "AUDIENCE_DELETION_NOT_STARTED", message: "The audience deletion could not be started" }],
      },
    };

    it("stops without resending when LGM could not start the deletion, saying nothing changed and asking for a new preview", async () => {
      deleteAnswers[VIVATECH_ID] = COULD_NOT_START;

      const result = await call("delete_audience", { audienceIds: [VIVATECH_ID, DRH_ID], confirm: true, acknowledgement: KEEP_BOTH });

      expect(result.isError).toBe(true);
      expect(titleOf(result)).toBe("## No Audience Deleted");
      expect(deleteCalls().map((config) => new URL(config.url).pathname)).toEqual([`/flow/audiences/${VIVATECH_ID}`]);
      expect(payloadOf(result)).toEqual({
        deletionStarted: [],
        notDeleted: [
          {
            id: VIVATECH_ID,
            name: "Salon VivaTech 2026",
            reason: "LGM could not start this deletion: nothing is deleted and the audience is as it was",
          },
        ],
        notAttempted: [{ id: DRH_ID, name: "DRH SaaS France" }],
        nextStep: expect.stringContaining("need a new preview (confirm=false) and a new approval"),
      });
    });

    it("keeps an uncoded 503 carrying a message as an unknown outcome", async () => {
      deleteAnswers[VIVATECH_ID] = { status: 503, data: { error: "The audience deletion could not be started, please retry" } };

      const result = await call("delete_audience", { audienceIds: [VIVATECH_ID], confirm: true, acknowledgement: KEEP_VIVATECH });

      expect(titleOf(result)).toBe("## Audience Deletion Unconfirmed");
      expect(deleteCalls()).toHaveLength(1);
      expect(payloadOf(result)).toMatchObject({ notDeleted: [{ id: VIVATECH_ID, reason: expect.stringContaining("may have started") }] });
    });

    // Moves a mocked clock by each call's duration, cut at the call's timeout as axios does, past which the call times out.
    const withSlowApi = (durationOf: (config: AxiosConfig) => number) => {
      const start = Date.now();
      let elapsed = 0;
      const now = jest.spyOn(Date, "now").mockImplementation(() => start + elapsed);
      const api = mockedAxios.getMockImplementation() as (config: AxiosConfig) => Promise<unknown>;
      mockedAxios.mockImplementation(async (config: AxiosConfig) => {
        const duration = durationOf(config);
        const timeout = config.timeout ?? Infinity;
        elapsed += Math.min(duration, timeout);
        if (duration > timeout) {
          jest.mocked(axios.isAxiosError).mockReturnValueOnce(true);
          throw Object.assign(new Error(`timeout of ${timeout}ms exceeded`), { code: "ECONNABORTED" });
        }
        return api(config);
      });
      return now;
    };

    it("gives each DELETE the time left in its 30 s budget, 10 s at most, and reports the one cut by the budget as maybe started", async () => {
      const ZETA_ID = "66f1c20b8a5d7e1234567894";
      audiences.push({ id: ZETA_ID, name: "Zeta", size: 5 });
      const now = withSlowApi((config) => (config.method === "DELETE" ? 8_000 : 0));
      try {
        const result = await call("delete_audience", {
          audienceIds: [VIVATECH_ID, DRH_ID, OTHER_ID, ZETA_ID],
          confirm: true,
          acknowledgement: 'delete audiences, keep their leads: "DRH SaaS France", "Other", "Salon VivaTech 2026", "Zeta"',
        });

        expect(titleOf(result)).toBe("## Audience Deletion Started");
        expect(deleteCalls().map((config) => config.timeout)).toEqual([10_000, 10_000, 10_000, 6_000]);
        expect(payloadOf(result)).toMatchObject({
          deletionStarted: [{ id: VIVATECH_ID }, { id: DRH_ID }, { id: OTHER_ID }],
          notDeleted: [{ id: ZETA_ID, reason: expect.stringContaining("may have started") }],
          notAttempted: [],
        });
      } finally {
        now.mockRestore();
      }
    });

    it("counts the time of the audience list and sends no DELETE with less than 2 s of budget left, leaving the rest not attempted", async () => {
      let deletes = 0;
      const now = withSlowApi((config) => {
        if (config.method === "GET") return 9_000;
        deletes += 1;
        return deletes === 1 ? 10_000 : 9_001;
      });
      try {
        const result = await call("delete_audience", {
          audienceIds: [VIVATECH_ID, DRH_ID, OTHER_ID],
          confirm: true,
          acknowledgement: 'delete audiences, keep their leads: "DRH SaaS France", "Other", "Salon VivaTech 2026"',
        });

        expect(result.isError).toBeFalsy();
        expect(deleteCalls().map((config) => config.timeout)).toEqual([10_000, 10_000]);
        expect(payloadOf(result)).toMatchObject({
          deletionStarted: [{ id: VIVATECH_ID }, { id: DRH_ID }],
          notDeleted: [],
          notAttempted: [{ id: OTHER_ID, name: "Other" }],
          nextStep: expect.stringContaining("need a new preview (confirm=false) and a new approval"),
        });
      } finally {
        now.mockRestore();
      }
    });

    it("reads the list to confirm without retry and within the budget: a server error deletes nothing", async () => {
      const api = mockedAxios.getMockImplementation() as (config: AxiosConfig) => Promise<unknown>;
      mockedAxios.mockImplementation(async (config: AxiosConfig) => (config.method === "GET" ? respond({ status: 502, data: "" }) : api(config)));

      const result = await call("delete_audience", { audienceIds: [VIVATECH_ID, DRH_ID], confirm: true, acknowledgement: KEEP_BOTH });

      expect(result.isError).toBe(true);
      expect(calls().filter((config) => config.method === "GET")).toHaveLength(1);
      expect((calls()[0] as AxiosConfig).timeout).toBe(10_000);
      expect(deleteCalls()).toHaveLength(0);
    });

    it("reports the started deletions without error when a later one has an unknown outcome", async () => {
      deleteAnswers[DRH_ID] = { status: 503, data: "" };

      const result = await call("delete_audience", { audienceIds: [VIVATECH_ID, DRH_ID], confirm: true, acknowledgement: KEEP_BOTH });

      expect(result.isError).toBeFalsy();
      expect(titleOf(result)).toBe("## Audience Deletion Started");
      expect(payloadOf(result)).toMatchObject({
        deletionStarted: [{ id: VIVATECH_ID }],
        notDeleted: [{ id: DRH_ID, reason: expect.stringContaining("may have started") }],
        nextStep: expect.stringContaining("need a new preview (confirm=false) and a new approval"),
      });
    });

    it("never sends confirm, acknowledgement, audienceIds nor workspaceId to the API", async () => {
      await call("delete_audience", { audienceIds: [VIVATECH_ID], confirm: true, acknowledgement: KEEP_VIVATECH, workspaceId: OTHER_ID });

      expect(writeCalls().map((config) => config.data)).toEqual([{ deleteLeads: false }]);
      calls().forEach((config) => expect([...new URL(config.url).searchParams.keys()]).toEqual([]));
    });
  });
});
