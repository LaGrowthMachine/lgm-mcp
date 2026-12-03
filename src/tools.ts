/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z, ZodRawShape } from "zod";
import { callFlow, FlowErrorDetail, LGM_API_UNAVAILABLE, McpFlowError } from "./callFlow";
import { trackMcpEvent } from "./tracking";
import { getApiKey, requestContext } from "./requestContext";
import { BIGQUERY_LOGS_GUIDE } from "./bigqueryGuide";

// ponytail: the 4 qualification tags the ticket asks for. POST /flow/leads/status accepts ~20 more
// (lifecycle, internal tags), not exposed here.
const LEAD_STATUSES = ["INTERESTED", "NOT_INTERESTED", "WRONG_TARGET", "CALL_BOOKED"] as const;

// The two manual task types that /flow can complete (call / custom message). LinkedIn invite notes
// that are too long are also manual tasks in LGM, but have no completion endpoint: never listed.
const MANUAL_TASK_TYPES = ["CALL", "CUSTOM_MESSAGE"] as const;
const CALL_OUTCOMES = ["DECISIVE", "UNREACHABLE"] as const;

// Convention de nommage des audiences et campagnes, proposée en call par les account managers LGM.
// Recommandation seulement : l'API accepte n'importe quel nom. Le comportement attendu (convention du
// workspace prioritaire, nom donné par le user gardé tel quel) est dans les instructions de server.ts.
const RECOMMENDED_NAME_FORMAT =
  "Format recommended by LGM account managers to make campaigns easier to group and analyze (not mandatory): " +
  "Initials_Country_Sector_CompanySize_Persona_Type_Test. Initials = the sender identity's initials, uppercase (VB); " +
  "Country = country code, uppercase (UK, USA); Sector (Fintech); CompanySize = employee range (50-200); " +
  "Persona, no spaces (chefNurse); Type = outbound, inbound or event, lowercase; " +
  "Test = what the campaign tests (WithoutVoiceNote), empty if nothing. An unknown field stays empty but keeps " +
  "its underscore (VB_UK_Fintech__hrManager_outbound_). The audience and its campaign share the same name.";

const resolveApiKey = (extra: { authInfo?: { token?: string } }): string => {
  return getApiKey() || extra?.authInfo?.token || "";
};

// Champ `workspaceId` partagé par TOUS les tools (Model 2). Optionnel et rarement utile : la quasi-
// totalité des comptes n'a qu'un workspace et doit laisser ce champ vide (défaut = workspace racine).
const workspaceIdSchema = {
  workspaceId: z
    .string()
    .optional()
    .describe(
      "Target workspace id (from list_workspaces). Only relevant on multi-workspace accounts " +
        "(list_workspaces returns multiWorkspace=true), to act in another workspace than the current one. " +
        "Almost every account has a single workspace, in which case this field stays empty.",
    ),
};

// Enrobe server.registerTool pour rendre chaque tool « workspace-aware » sans dupliquer la plomberie :
// le champ `workspaceId` est ajouté au schema, et sa valeur est poussée dans le requestContext le temps
// du handler — callFlow la lit pour le header X-LGM-Workspace. Les handlers existants restent inchangés.
// ChatGPT n'affiche le bouton « Connect » d'un tool que s'il déclare son schéma d'auth dans `_meta`
// (Apps SDK). Tous nos tools exigent le même OAuth compte-entier ; Claude ignore la clé.
const TOOL_META = { securitySchemes: [{ type: "oauth2", scopes: ["openid", "email", "offline_access"] }] };

// Laisse a l'humain le temps de sortir son application d'authentification : le delai par defaut du
// SDK (60 s) couperait la saisie, alors qu'un code TOTP change toutes les 30 s.
export const TWO_FACTOR_CODE_ELICITATION_TIMEOUT_MS = 3 * 60 * 1000;

// Demande le code de second facteur a l'humain par elicitation MCP, quand le client sait afficher un
// formulaire (le SDK lit une capacite `elicitation: {}` comme `{ form: {} }`, un client « url »
// seulement est exclu). Construit a CHAQUE appel de tool et non a l'enregistrement : les capacites
// du client ne sont connues qu'apres sa connexion, donc bien apres que les tools ont ete enregistres.
const buildTwoFactorCodeElicitor = (server: McpServer): (() => Promise<string | undefined>) | undefined => {
  if (!server.server.getClientCapabilities()?.elicitation?.form) return undefined;
  return async () => {
    const result = await server.server.elicitInput(
      {
        message:
          "La Growth Machine needs the 6-digit code of your authenticator app to reach client workspaces on your behalf for the next 24 hours (30 days for read-only access on accounts with extended read access).",
        requestedSchema: {
          type: "object",
          properties: {
            code: {
              type: "string",
              title: "Authentication code",
              description: "The 6-digit code of your authenticator app, or one of your recovery codes",
            },
          },
          required: ["code"],
        },
      },
      { timeout: TWO_FACTOR_CODE_ELICITATION_TIMEOUT_MS },
    );
    if (result.action !== "accept") return undefined;
    const code = result.content?.code;
    return typeof code === "string" && code.length > 0 ? code : undefined;
  };
};

const registerWorkspaceAwareTool = <InputArgs extends ZodRawShape>(
  server: McpServer,
  name: string,
  config: { description?: string; title?: string; annotations?: ToolAnnotations; inputSchema: InputArgs },
  handler: ToolCallback<InputArgs>,
): void => {
  const mergedSchema = { ...config.inputSchema, ...workspaceIdSchema };
  const wrappedHandler = (args: Record<string, unknown>, extra: unknown): unknown => {
    const store = requestContext.getStore();
    const workspaceId = typeof args.workspaceId === "string" && args.workspaceId.length > 0 ? args.workspaceId : undefined;
    return requestContext.run({ ...store, workspaceId, elicitTwoFactorCode: buildTwoFactorCodeElicitor(server) }, () =>
      (handler as (a: unknown, e: unknown) => unknown)(args, extra),
    );
  };
  server.registerTool(name, { ...config, _meta: TOOL_META, inputSchema: mergedSchema }, wrappedHandler as unknown as ToolCallback<typeof mergedSchema>);
};

const formatTextContent = (
  title: string,
  data: unknown,
): { content: Array<{ type: "text"; text: string }> } => {
  return {
    content: [
      {
        type: "text" as const,
        text: `## ${title}\n\n${JSON.stringify(data, null, 2)}`,
      },
    ],
  };
};

// The directories reject a response carrying what the request does not need (personal identifiers,
// internal ids, diagnostics). lgm-apis serves whole records to its public API clients, so the
// minimization lives here: each tool keeps an allowlist, and a new API field stays out by default.
type ApiRecord = Record<string, unknown>;
const pick = (record: unknown, keys: readonly string[]): ApiRecord => {
  const source = (record ?? {}) as ApiRecord;
  return Object.fromEntries(
    keys.filter((key) => source[key] !== undefined && source[key] !== "").map((key) => [key, source[key]]),
  );
};
const pickEach = (records: unknown, keys: readonly string[]): ApiRecord[] =>
  ((records ?? []) as unknown[]).map((record) => pick(record, keys));
// What an enrichment found — not the vendor that found it, nor LinkedIn's internal ids.
const enrichOutcome = (data: unknown): ApiRecord => {
  const outcome = pick(data, ["enrichRequestId", "status", "email", "emailStatus", "phone"]);
  const profile = (data as { linkedinProfile?: unknown } | null)?.linkedinProfile;
  return profile
    ? {
        ...outcome,
        linkedinProfile: pick(profile, [
          "firstname", "lastname", "jobTitle", "companyName", "companyUrl", "industry", "location", "shortBio", "relationsCount",
        ]),
      }
    : outcome;
};
// lgm-apis writes "Message sent to lead by <the sender's email>" in the label of a log.
const withoutSenderEmail = (log: ApiRecord): ApiRecord =>
  typeof log.message === "string" ? { ...log, message: log.message.replace(/ by \S+@\S+/, "") } : log;
// Most API bodies carry their record, or their page of records, under `data`.
const apiData = (response: unknown): unknown => (response as { data?: unknown } | null)?.data;
// `restricted` : lgm-apis masque les réponses du lead quand le plan n'inclut pas l'Inbox et dit
// pourquoi (LGMS2-1630) ; sans lui, l'assistant conclurait que le lead n'a jamais répondu. Seul le
// message est relayé, pas le code interne.
const pickPage = (response: unknown, keys: readonly string[]): ApiRecord => {
  const restricted = (response as { restricted?: unknown } | null)?.restricted;
  return {
    ...pick(response, ["total", "hasMore", "nextToken"]),
    ...(restricted ? { restricted: pick(restricted, ["message"]) } : {}),
    data: pickEach(apiData(response), keys),
  };
};
const TEMPLATE_STATS_FIELDS = [
  "templateId", "name", "channel", "type", "position", "newHtml", "subjectNewHtml", "isCustomMessage", "sent", "opened", "clicked",
  "replied", "bounced", "requestAccepted", "openedPercent", "clickedPercent", "repliedPercent", "bouncedPercent",
  "requestAcceptedPercent", "won", "alternative", "abTestIsPaused",
];
const CONVERSATION_FIELDS = ["id", "leadId", "identityId", "lastMessageAt", "lastMessageStatus", "lastMessageType", "status"];

const CUSTOM_ATTRIBUTES = Array.from({ length: 20 }, (_, index) => `customAttribute${index + 1}`);
// What identifies or describes a person comes back on request only: "make [a user identifier] explicitly
// requested and directly tied to the user's intent" (OpenAI review requirements).
const withIncluded = (defaults: readonly string[], included: readonly string[] = []): string[] => [
  ...defaults,
  ...included.flatMap((field) => (field === "customAttributes" ? CUSTOM_ATTRIBUTES : [field])),
];

// LGM list filters (identityIds, status, ...) travel as comma-separated query
// strings. Accept arrays for ergonomics and join them; drop empties so callFlow
// omits the param entirely.
const csv = (v?: string[]): string | undefined =>
  v && v.length ? v.join(",") : undefined;

// Refus de second facteur (LGMS2-1367) : lgm-apis les envoie dans `errors[]` avec un code, pour
// qu'on reagisse sans parser le message. Ils peuvent tomber sur N'IMPORTE quel tool, puisque le
// refus vient du middleware d'auth et non d'un controller — d'ou leur place ici et non dans les
// hints par tool. Les deux cas ne se traitent pas pareil : l'un se repare avec un code, l'autre non.
const TWO_FACTOR_GUIDANCE: Record<string, string> = {
  TWO_FACTOR_REQUIRED:
    "The second factor proof is missing or has expired. It lasts 24 hours, whatever the workspace reached, so a new code is expected after each expiry: this is normal, not a bug. On an account with extended read access, reads keep working for 30 days but a write needs a code less than 24 hours old, so a write refused while reads still work is expected as well. Ask the user for a new 6-digit code from their authenticator app, call verify_two_factor with it and the same workspaceId, then call this tool again unchanged.",
  TWO_FACTOR_NOT_ENROLLED:
    "Do NOT ask for a code: the account has no second factor yet, so none exists. Relay the instruction above and stop.",
};

const twoFactorGuidance = (error: unknown): string | undefined => {
  if (!(error instanceof McpFlowError)) return undefined;
  const detail = error.details.find((candidate) => TWO_FACTOR_GUIDANCE[candidate.code]);
  return detail ? `${detail.message} — ${TWO_FACTOR_GUIDANCE[detail.code]}` : undefined;
};

// Refus d'une fonctionnalité absente du plan (LGMS2-1630) : lgm-apis met un constat factuel dans
// `errors[]` (« The Inbox is not included in your current plan (available on Pro). »). On l'affiche
// sur tous les tools, à la place d'un `error` de tête qui serait commercial puis neutralisé.
const PLAN_FEATURE_REFUSAL_CODE = /_NOT_AVAILABLE$/;

const handleToolError = (
  error: unknown,
): { content: Array<{ type: "text"; text: string }>; isError: true } => {
  const twoFactor = twoFactorGuidance(error);
  if (twoFactor) {
    return { content: [{ type: "text" as const, text: `Error (403): ${twoFactor}` }], isError: true };
  }
  if (error instanceof McpFlowError) {
    const planRefusal = error.details.find((detail) => PLAN_FEATURE_REFUSAL_CODE.test(detail.code));
    return {
      content: [
        {
          type: "text" as const,
          text: `Error (${error.statusCode}): ${planRefusal?.message ?? error.message}`,
        },
      ],
      isError: true,
    };
  }
  const message =
    error instanceof Error ? error.message : "Unknown error occurred";
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true,
  };
};

const objectIdSchema = (what: string) =>
  z.string().regex(/^[0-9a-f]{24}$/i, `${what} must be a 24-character hex id`);

const LEAD_MESSAGE_MAX_WAIT_SECONDS = 20;
const RATE_LIMIT_DEFAULT_WAIT_SECONDS = 60;

const isRateLimit = (error: unknown): error is McpFlowError => error instanceof McpFlowError && error.statusCode === 429;

const rateLimitWait = (error: McpFlowError): number => Math.max(error.retryAfter ?? RATE_LIMIT_DEFAULT_WAIT_SECONDS, 0);

const rateLimitError = (waitSeconds: number): McpFlowError =>
  new McpFlowError(`Rate limit exceeded. Retry in ${waitSeconds} seconds.`, 429, waitSeconds);

const callFlowWaitingOnRateLimit = async (
  apiKey: string,
  path: string,
  params: Record<string, unknown> = {},
  options?: Parameters<typeof callFlow>[3],
): Promise<unknown> => {
  try {
    return await callFlow(apiKey, path, params, options);
  } catch (error) {
    if (!isRateLimit(error)) throw error;
    const waitSeconds = rateLimitWait(error);
    if (waitSeconds > LEAD_MESSAGE_MAX_WAIT_SECONDS) throw rateLimitError(waitSeconds);
    await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000));
  }
  try {
    return await callFlow(apiKey, path, params, options);
  } catch (error) {
    throw isRateLimit(error) ? rateLimitError(rateLimitWait(error)) : error;
  }
};

const LEAD_MESSAGE_PATH = (params: { campaignId: string; stepId: string; leadId?: string }): string =>
  `/campaigns/${encodeURIComponent(params.campaignId)}/steps/${encodeURIComponent(params.stepId)}/lead-messages${
    params.leadId ? `/${encodeURIComponent(params.leadId)}` : ""
  }`;

const LEAD_MESSAGE_FIELDS = [
  "campaignId", "stepId", "leadId", "stepType", "status", "newHtml", "subjectNewHtml", "writtenAt", "endedAt", "sentMessage", "sentSubject", "abTest",
];

const leadMessageKeySchema = {
  campaignId: objectIdSchema("campaignId").describe("The campaign ID (24-character hex string), from list_campaigns."),
  stepId: z
    .string()
    .describe("The step ID of the campaign sequence (a UUID-like string, not an ObjectId), the `stepId` returned by get_campaign_steps."),
  leadId: objectIdSchema("leadId").describe(
    "The lead ID (24-character hex string), from get_audience_leads or search_lead. The lead must be in the campaign's audience.",
  ),
};

const leadMessageContentSchema = {
  newHtml: z
    .string()
    .describe(
      "The lead's version of the message body, in LGM newHtml format (same rules as edit_campaign_message): block tags (<p>…</p>) on a single line, variables only as <var name=\"firstname\"/>, <signature/> for emails. For a LinkedIn invitation, the note must fit the identity's note length limit once filled.",
    ),
  subjectNewHtml: z
    .string()
    .optional()
    .describe(
      "EMAIL steps only, optional: the lead's version of the subject as a single <p>…</p>. Omit it to keep the shared subject, and on LinkedIn steps or same-thread follow-ups (`sameThread: true`).",
    ),
};

const LEAD_MESSAGES_PER_CALL = 100;

// A server error can come after the message left: no automatic retry on a send, and the host checks first.
const handleSendError = (error: unknown): ReturnType<typeof handleToolError> =>
  handleToolError(
    error instanceof McpFlowError && error.statusCode >= 500
      ? new McpFlowError(
          `${error.message} The message may have been sent: re-read the conversation with get_conversation_messages before retrying.`,
          error.statusCode,
        )
      : error,
  );

// Inbox conversation actions (snooze/archive/...) identify the target by ONE of
// conversationId, the lead's linkedinUrl, or the lead's email. Shared schema + guard.
const conversationTargetSchema = {
  conversationId: z
    .string()
    .optional()
    .describe(
      "The conversation ID (24-char hex), from search_conversations / get_lead_conversations.",
    ),
  linkedinUrl: z
    .string()
    .optional()
    .describe("The lead's LinkedIn profile URL — alternative to conversationId."),
  email: z
    .string()
    .optional()
    .describe("The lead's email — alternative to conversationId."),
};

const requireConversationTarget = (p: {
  conversationId?: string;
  linkedinUrl?: string;
  email?: string;
}): { conversationId?: string; linkedinUrl?: string; email?: string } => {
  if (!p.conversationId && !p.linkedinUrl && !p.email) {
    throw new Error(
      "Provide exactly one of: conversationId, linkedinUrl, or email.",
    );
  }
  return {
    conversationId: p.conversationId,
    linkedinUrl: p.linkedinUrl,
    email: p.email,
  };
};

export const registerTools = (server: McpServer) => {
  // Tool 1: list_campaigns
  registerWorkspaceAwareTool(
    server,
    "list_campaigns",
    {
      description:
        "List all campaigns for the authenticated user: id, name, description, objective, status, language, channels, creation and launch dates, audience (id, name, size), sender identity id, lead count and reply rate. Use this to get an overview of outreach campaigns. Supports filtering by status and pagination.",
      inputSchema: {
        status: z
          .string()
          .optional()
          .describe(
            'Filter by campaign status (e.g., "RUNNING", "PAUSED", "READY", "CANCELED")',
          ),
        skip: z
          .number()
          .optional()
          .default(0)
          .describe("Number of campaigns to skip for pagination"),
        limit: z
          .number()
          .optional()
          .default(25)
          .describe("Maximum number of campaigns to return (max 25)"),
        search: z.string().optional().describe("Search campaigns by name"),
      },
      annotations: {
        title: "List Campaigns",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = (await callFlow(apiKey, "/campaigns", params)) as { campaigns?: ApiRecord[]; total?: number };
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "list_campaigns",
        });
        return formatTextContent("Campaigns", {
          total: data.total,
          campaigns: (data.campaigns ?? []).map((campaign) => ({
            ...pick(campaign, [
              "id", "name", "description", "objective", "status", "language", "channels", "createdAt", "launchedAt",
              "leadsCount", "replyRatePercent",
            ]),
            audience: pick(campaign.audience, ["id", "name", "size"]),
            identity: pick(campaign.identity, ["id"]),
          })),
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  registerWorkspaceAwareTool(
    server,
    "list_public_campaigns",
    {
      description: `List ready-made campaigns anyone can copy. Each item has an \`origin\`:
'catalog' (official LGM strategy templates) or 'creators' (use-case
templates shared by LGM Marketing or other LGM users). An id passed to
duplicate_campaign creates the user's campaign — the new copy has no
audience yet (set_campaign_audience) and runs with one of the user's
identities, not necessarily the intended one (set_campaign_identity), before
it is launched with launch_campaign.

## Result sets
\`type: "recommended"\` is a small, pre-curated shortlist (catalog only,
always well-named with a description) and the usual starting point.
\`type: "public"\` is the full list (catalog + creators, names need parsing
— see below); it covers what \`recommended\` does not: more options,
audience profiles the shortlist doesn't fit, and creators use-case
examples (creators campaigns never appear in \`recommended\`).
\`type: "featured"\` returns the public campaigns LGM flagged as featured.

## Field reliability
- \`origin\`: "catalog" (public strategy template) | "creators" (shared
  use-case template). This field, not the name, tells the two apart.
- \`channels\`: NOT reliable for "which channel this sequence messages
  through". It includes silent/passive actions (e.g. a LinkedIn profile
  visit used as a warm-up step, even on an email-only sequence), so it
  does not give the sequence's channel(s) or their order.
- \`description\`: reliable and often already contains the strategic
  rationale for catalog templates — see below.

## Matching a template to the user
The right template depends on the target audience's channel
presence/behavior and on the user's goal. A short shortlist (1-3 options)
serves the user better than every matching template.

## Public campaigns (origin: "catalog") — strategy templates
Not tied to a specific use case — each represents a sequence ARCHITECTURE
(which channel opens the sequence, how many followups, single vs
multichannel, with or without a voice step).

Step 1 — \`description\`, when non-empty. Most well-formed catalog
templates already carry a human-written rationale, e.g.:
  "Engage first on LinkedIn, fallback using Emails if they haven't
   replied. This sequence is perfect if your audience is quite active on
   LinkedIn."
It maps directly to an audience profile.

Step 2 — \`name\`, when \`description\` is empty or to get the exact
structure. Pattern:
  <Channel1> [> <Channel2> [> <Channel3>]] - <N> Follow-up[s] [(+ 🎤 Voice)]
  <Channel> Only [- <N> Follow-up[s]] [(+ 🎤 Voice)]
A trailing standalone number after "Follow-up(s)" or at the end of the
name is an internal id/version suffix, not data (e.g.
"Email > Linkedin - 3 Follow-ups 1" → 3 followups, not "1").

Examples:
- "LinkedIn > Email - 4 Follow-ups 1" → opens LinkedIn, falls back to
  Email, 4 followups
- "Email > Linkedin - 3 Follow-ups 1" → opens Email, falls back to
  LinkedIn, 3 followups
- "LinkedIn Only - 2 Follow-ups 1" → LinkedIn-only, 2 followups
- "Email > Linkedin > Twitter - 2 Follow-ups 1" → opens Email, then
  LinkedIn, then Twitter, 2 followups

A name that doesn't match this pattern and has no description is low
confidence: its structure is unknown, and it is a last-resort option.

### How templates fit audiences
- Target highly active on LinkedIn → templates that OPEN with LinkedIn.
- Target barely present on LinkedIn → templates that OPEN with Email.
- Target posts a lot on LinkedIn (engaged audience) → templates
  explicitly built for engagement/warming, when available.
- "Only" (single-channel) templates: LinkedIn connection requests are
  frequently never accepted, which leaves those leads unreachable on a
  LinkedIn-only sequence. A multichannel template (X > Y) covers that
  gap, so it is the better fit unless the user has a specific reason to
  stay single-channel.
- Follow-up count: when several templates match on channel order and
  differ only by follow-up count, the choice is the user's (how
  persistent the sequence should be); 2-3 is a sensible mid-range
  default, stated as such.
- Twitter: some templates add Twitter as a third channel. It's a
  low-usage, largely legacy channel for most LGM audiences, relevant only
  when the audience is known to be active there.

## Shared campaigns (origin: "creators") — use-case templates
Built by LGM Marketing or a creator to solve a SPECIFIC use case. Their
main value is the copywriting — duplicating one gives a ready example
message sequence to reuse or adapt, not a structural choice.

\`description\` is frequently empty for these. \`name\` is a first-pass
hint:
- Specific/self-explanatory name (mentions a company, integration,
  objective) → it states the use case.
- Generic or uninformative name (e.g. "test", "Partagée #1", "Campaign
  Shared by X") → not trustworthy; a shared campaign with a clear use
  case is a better fit.

Shared campaigns fit a specific goal or scenario, not a general
channel-targeting question; they are curated examples whose main value is
the messaging to reuse or adapt.

## Two different purposes
Public = the right sequence architecture for the audience.
Shared = the right example message for the goal.
A need that spans both can combine a public template for the structure
with a relevant shared template for messaging inspiration.`,
      inputSchema: {
        type: z
          .enum(["public", "featured", "recommended"])
          .optional()
          .default("public")
          .describe(
            "Which set to return: 'recommended' (small curated catalog shortlist, the usual starting point), 'public' (full list: catalog + creators, default), 'featured' (unverified)",
          ),
      },
      annotations: {
        title: "List Public Campaigns",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, "/campaigns/public", params);
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "list_public_campaigns",
        });
        return formatTextContent("Public campaigns", {
          campaigns: pickEach((data as { campaigns?: unknown }).campaigns, ["id", "name", "description", "channels", "origin"]),
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 2: get_campaign_stats
  registerWorkspaceAwareTool(
    server,
    "get_campaign_stats",
    {
      description:
        "Get detailed statistics for a specific campaign. Returns metrics like total leads, acceptance rate, reply rate, and conversion data. Use campaign ID from list_campaigns.",
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID (24-character hex string)"),
      },
      annotations: {
        title: "Get Campaign Statistics",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/campaigns/${params.campaignId}/stats`,
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_campaign_stats",
        });
        const stats = (data as { engagementStats?: { channel?: { enrich?: ApiRecord }; templates?: ApiRecord[] } }).engagementStats;
        const { proUpgrade: _proUpgrade, businessUpgrade: _businessUpgrade, ...enrich } = stats?.channel?.enrich ?? {};
        return formatTextContent("Campaign Stats", {
          engagementStats: {
            ...pick(stats, [
              "audienceSize", "notActivated", "converted", "completed", "started", "skipped", "skippedPercent", "replies",
              "relations", "conversion", "status", "objective",
            ]),
            channel: { ...stats?.channel, enrich },
            templates: (stats?.templates ?? []).map((template) => ({
              ...pick(template, [...TEMPLATE_STATS_FIELDS, "alternativeWinner"]),
              ...(template.alternatives ? { alternatives: pickEach(template.alternatives, TEMPLATE_STATS_FIELDS) } : {}),
            })),
          },
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 3: get_audience_leads
  registerWorkspaceAwareTool(
    server,
    "get_audience_leads",
    {
      description:
        "Get the list of leads in a specific audience. Each lead has its id, name, company, job title, status and emailStatus (deliverability). Any other field comes back through `include`, only the ones the request needs: contact details (proEmail, persoEmail, phone, linkedinUrl, twitter), what segments a list (companyUrl, location, industry, shortBio, relationsCount, signal, enrichStatus, audiences), crm_id and custom attributes. Each field is populated according to the lead's enrichment level, so a lead that was not enriched returns fewer values. Supports pagination (skip/limit, max 100).",
      inputSchema: {
        audienceId: z
          .string()
          .describe("The audience ID (24-character hex string)"),
        skip: z
          .number()
          .optional()
          .default(0)
          .describe("Number of leads to skip for pagination"),
        limit: z
          .number()
          .optional()
          .default(25)
          .describe("Maximum number of leads to return (max 100)"),
        include: z
          .array(
            z.enum([
              "proEmail", "persoEmail", "phone", "linkedinUrl", "twitter", "companyUrl", "location", "industry", "shortBio",
              "relationsCount", "signal", "enrichStatus", "audiences", "crm_id", "customAttributes",
            ]),
          )
          .optional()
          .describe(
            'Fields to add to each lead, only those the request needs (e.g. "their emails" → ["proEmail"], "leads in Paris" → ["location"]). customAttributes adds the filled customAttribute1 to customAttribute20. Default: none.',
          ),
      },
      annotations: {
        title: "Get Audience Leads",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/audiences/${params.audienceId}/leads`,
          {
            skip: params.skip,
            limit: params.limit,
          },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_audience_leads",
        });
        return formatTextContent(
          "Audience Leads",
          pickPage(data, withIncluded(["id", "firstname", "lastname", "companyName", "jobTitle", "status", "emailStatus"], params.include)),
        );
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 4: get_lead_logs
  registerWorkspaceAwareTool(
    server,
    "get_lead_logs",
    {
      description:
        "Get activity logs for a specific lead. Shows all actions taken on the lead: emails sent, LinkedIn messages, connection requests, and their statuses. Useful for understanding engagement history.",
      inputSchema: {
        leadId: z.string().describe("The lead ID (24-character hex string)"),
        identityId: z
          .string()
          .optional()
          .describe("Filter logs by identity ID"),
        skip: z
          .number()
          .optional()
          .default(0)
          .describe("Number of logs to skip for pagination"),
        limit: z
          .number()
          .optional()
          .default(25)
          .describe("Maximum number of logs to return (max 100)"),
      },
      annotations: {
        title: "Get Lead Activity Logs",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, `/leads/${params.leadId}/logs`, {
          identityId: params.identityId,
          skip: params.skip,
          limit: params.limit,
        });
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_lead_logs",
        });
        const page = pickPage(data, ["type", "status", "channel", "message", "createdAt", "campaignId", "templateId", "reply"]);
        return formatTextContent("Lead Logs", { ...page, data: (page.data as ApiRecord[]).map(withoutSenderEmail) });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 5: get_lead_conversations
  registerWorkspaceAwareTool(
    server,
    "get_lead_conversations",
    {
      description:
        "Get all conversations with a specific lead across all channels (LinkedIn, email). Shows conversation status, last message preview, and whether the lead has replied. Use this to find conversation IDs for get_conversation_messages.",
      inputSchema: {
        leadId: z.string().describe("The lead ID (24-character hex string)"),
        identityId: z
          .string()
          .optional()
          .describe("Filter conversations by identity ID"),
      },
      annotations: {
        title: "Get Lead Conversations",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/leads/${params.leadId}/conversations`,
          {
            identityId: params.identityId,
          },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_lead_conversations",
        });
        return formatTextContent(
          "Lead Conversations",
          pickPage(data, ["id", "identityId", "status", "lastMessageAt", "lastMessagePreview", "leadReplied", "channel"]),
        );
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 6: get_conversation_messages
  registerWorkspaceAwareTool(
    server,
    "get_conversation_messages",
    {
      description:
        "Get the 25 latest messages of a specific conversation. Returns a timeline of sent and received messages with content, direction (sent or received), channel, and timestamps. Entries whose channel is not LINKEDIN or EMAIL are internal notes and status lines, not written by the lead. Use conversation ID from get_lead_conversations.",
      inputSchema: {
        conversationId: z
          .string()
          .describe("The conversation ID (24-character hex string)"),
      },
      annotations: {
        title: "Get Conversation Messages",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/conversations/${params.conversationId}/messages`,
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_conversation_messages",
        });
        return formatTextContent(
          "Conversation Messages",
          pickPage(data, ["id", "channel", "status", "content", "createdAt", "direction", "attachments", "isUnsafe", "sentByReplyManager"]),
        );
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // === Phase 2 Tools ===

  // Tool 7: get_campaign_messages
  registerWorkspaceAwareTool(
    server,
    "get_campaign_messages",
    {
      description:
        "Get all message templates for a specific campaign, in the order of the campaign sequence: each message carries the `stepId` and `position` of the step that sends it (the same as get_campaign_steps; both messages of an A/B step share the step) and its rank in `order`. A message no step carries comes last, with `stepId: null`. Each message exposes two HTML representations: `contentHtml`/`subjectHtml` are the rendered output (read-only), while `newHtml`/`subjectNewHtml` are the editable LGM newHtml source — pass these back into edit_campaign_message to modify a message. `sameThread: true` marks an email follow-up sent in the same thread: it goes out as a reply to the email before it, « Re: » + that email's subject as the lead received it, so its own `subjectNewHtml` is never sent. Useful for reviewing or modifying campaign messaging.",
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID (24-character hex string)"),
      },
      annotations: {
        title: "Get Campaign Messages",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/campaigns/${params.campaignId}/messages`,
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_campaign_messages",
        });
        return formatTextContent(
          "Campaign Messages",
          pickPage(data, [
            "id", "stepId", "position", "type", "channel", "contentHtml", "subjectHtml", "newHtml", "subjectNewHtml", "sameThread", "order",
          ]),
        );
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 7b: duplicate_campaign
  registerWorkspaceAwareTool(
    server,
    "duplicate_campaign",
    {
      description:
        "Duplicate a campaign into a new draft (READY) copy — its sequence and every step's message template (new template IDs) — without launching it. Works for the user's own campaigns (id from list_campaigns) as well as catalog and creators templates (id from list_public_campaigns). The copy is named after the source with a number suffix: rename it with rename_campaign. A copy of the user's own campaign keeps its language; a copy of a catalog or creators template takes the language of the user's ongoing campaigns, or the account's default language. The language can only be changed in the LGM app. After duplicating, use get_campaign_messages on the new campaign to fetch its templates and edit_campaign_message to rewrite them.",
      inputSchema: {
        campaignId: z
          .string()
          .describe(
            "The campaign ID to duplicate (24-character hex string), from list_campaigns or list_public_campaigns",
          ),
      },
      annotations: {
        title: "Duplicate Campaign",
        readOnlyHint: false,
        // Disconnects a CRM connected from the HubSpot marketplace.
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/campaigns/${params.campaignId}/duplicate`,
          {},
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "duplicate_campaign",
        });
        return formatTextContent("Campaign Duplicated", pick(apiData(data), ["id", "name", "status"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 7c: edit_campaign_message
  registerWorkspaceAwareTool(
    server,
    "edit_campaign_message",
    {
      description:
        "Replace the content of one campaign step's existing message. Provide the new message as `newHtml` in LGM's newHtml format; for EMAIL steps also pass `subjectNewHtml`, except on a follow-up sent in the same thread (`sameThread: true` in get_campaign_messages and get_campaign_steps): it goes out as a reply to the email before it, « Re: » + that email's subject as the lead received it, so omit `subjectNewHtml` there — a subject different from the one stored is refused. The content is validated server-side and rejected if malformed. Get the campaignId and templateId from get_campaign_messages (templateId = each message's `id`). Typical flow: duplicate_campaign → get_campaign_messages → edit_campaign_message for each step. On a campaign that has already started (RUNNING or PAUSED) the change is NOT retroactive: leads who already received this step keep the message they got; the new content only applies to actions still pending.",
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID the template belongs to (24-character hex string)"),
        templateId: z
          .string()
          .describe("The template/message ID to edit (24-character hex string), the `id` returned by get_campaign_messages"),
        newHtml: z
          .string()
          .describe(
            "The new message body in LGM newHtml format. Rules: the body is a sequence of block tags (<p>…</p>, <ul><li>…</li></ul>, <h2>…</h2>); wrap all text in blocks; output the whole string on a SINGLE line with NO whitespace between top-level blocks (</p><p>, never </p> <p>). Personalization variables ONLY as <var name=\"firstname\"/> (optionally default=\"there\") — never {{…}}, {…}, %…% or […]. \"company\" is not a variable: use companyName. Inline tags: <b> <i> <u> <s>, <br/> (line break inside a paragraph), <a href=\"https://…\" track=\"true\">text</a>, <spin>Hi|Hello</spin> (text only), <signature/> (emails). Escape < as &lt; and & as &amp;. Example email: <p>Hi <var name=\"firstname\" default=\"there\"/>,</p><p/><p>Noticed your work at <var name=\"companyName\"/>. <a href=\"https://cal.com/me\" track=\"true\">Grab a slot</a>?</p><signature/>",
          ),
        subjectNewHtml: z
          .string()
          .optional()
          .describe(
            "EMAIL steps only: the email subject as a single <p>…</p> with text / <var/> / <spin> (no lists, images, headings or signature). Omit for LinkedIn / Twitter steps and for a follow-up sent in the same thread (`sameThread: true`).",
          ),
      },
      annotations: {
        title: "Edit Campaign Message",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/campaigns/${params.campaignId}/messages/${params.templateId}`,
          {
            newHtml: params.newHtml,
            subjectNewHtml: params.subjectNewHtml,
          },
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "edit_campaign_message",
        });
        return formatTextContent("Campaign Message Updated", pick(apiData(data), ["id", "channel", "contentHtml", "subjectHtml"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 7d: get_campaign_steps
  registerWorkspaceAwareTool(
    server,
    "get_campaign_steps",
    {
      description:
        "List the message-bearing steps of a campaign sequence, in order: emails, LinkedIn messages, and LinkedIn invitations that carry a note. Each step returns its `stepId`, `type`, `channel`, `position`, and `hasMessage`/`templateId` telling whether a message is already attached. `sameThread: true` marks an email follow-up sent in the same thread: it goes out as a reply to the email before it, « Re: » + that email's subject as the lead received it, so it takes no subject — neither in edit_campaign_message nor in write_lead_message. `position` is only the distance from the start: steps of two branches can share it, and loops do not show. To follow the sequence as drawn, read `previousSteps` / `nextSteps`: the message steps just before and after the step, each with the `conditions` of the arrows on the way and the non-message blocks crossed in `via` (a relation request, a profile visit…). A condition has a `type` (IF_AFTER_DELAY: if it has not happened after the delay; DURING_DELAY: as soon as it happens within the delay), the `condition` checked as stored, possibly combined with -AND- (e.g. LINKEDIN_HAS_NOT_REPLY, GOOGLE_ON_OPEN, GOOGLE_NO_REPLY-AND-GOOGLE_NOT_OPENED) and `delayMinutes`; a plain « and then » arrow carries no condition. `START` is the start of the sequence; a step that names itself is reached again through a loop; several entries are several branches. Use this to find a step's `stepId` and to spot empty steps (`hasMessage: false`) that need a message — then call add_campaign_step_message to fill them. Steps that already have a message are edited with edit_campaign_message (templateId = the step's `templateId`). The same `stepId` is what write_lead_message, write_lead_messages, get_lead_message, list_lead_messages and delete_lead_message take to work on one lead's own version of a step.",
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID (24-character hex string)"),
      },
      annotations: {
        title: "Get Campaign Steps",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/campaigns/${params.campaignId}/steps`,
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_campaign_steps",
        });
        return formatTextContent(
          "Campaign Steps",
          pickPage(data, [
            "stepId", "type", "channel", "position", "hasMessage", "templateId", "templateName", "sameThread", "previousSteps", "nextSteps",
          ]),
        );
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  registerWorkspaceAwareTool(
    server,
    "write_lead_message",
    {
      description:
        "Write, or rewrite, the version of ONE campaign step's message for ONE lead. When that step runs for this lead, this text is sent instead of the step's shared message; every other lead keeps the shared message. Works on email steps, LinkedIn message steps and LinkedIn invitations that carry a note. Get the stepId from get_campaign_steps and the leadId from get_audience_leads or search_lead. `newHtml` uses the same format as edit_campaign_message, and its variables (<var name=\"firstname\"/>…) are filled for the lead when the step runs. On an email step you may also pass `subjectNewHtml`, except on a follow-up sent in the same thread (`sameThread: true` in get_campaign_steps): it goes out as a reply to the email before it, « Re: » + that email's subject as the lead received it, and refuses a subject. If the step is in manual validation, nothing is sent automatically: the lead's task in the inbox is pre-filled with this version. A version can be rewritten until it is handed over: once its text has been sent, has pre-filled a task, or the step has passed for the lead, the write is refused with the reason (also refused: A/B steps, invitations without a note, a lead who already received the step, a task waiting in the inbox, a stopped campaign). Side effect: this decides what a real lead will receive — confirm the text with the user before calling. To write several versions (several leads, or several steps of a lead), prefer write_lead_messages: up to 100 versions in one call. Each workspace can call this tool 120 times per minute; past that limit the tool waits once for the delay given by the API when it is 20 seconds or less, otherwise it returns the error with the number of seconds to wait before calling again.",
      inputSchema: {
        ...leadMessageKeySchema,
        ...leadMessageContentSchema,
      },
      annotations: {
        title: "Write Lead Message",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlowWaitingOnRateLimit(
          apiKey,
          LEAD_MESSAGE_PATH(params),
          { newHtml: params.newHtml, subjectNewHtml: params.subjectNewHtml },
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", { toolName: "write_lead_message" });
        return formatTextContent("Lead Message Written", pick(apiData(data), ["campaignId", "stepId", "leadId", "stepType", "status", "writtenAt"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  registerWorkspaceAwareTool(
    server,
    "write_lead_messages",
    {
      description:
        "Write, or rewrite, up to 100 lead versions of campaign step messages in ONE call, on one campaign: any mix of leads and steps, one version per lead and step. Prefer it to write_lead_message as soon as there are several versions to write (\"write the invitation note of each lead of step 1\", \"personalize steps 2 and 3 for these 40 leads\"): one call carries 100 versions where write_lead_message carries one, and each call counts once against the limit of 120 calls per minute. Each version is decided exactly as by write_lead_message, with the same rules and the same refusal reasons. The result has one row per version, in the order given: `written`, and the `error` that explains a refusal, plus the `written` and `refused` counts. A successful call can still refuse rows: report each refused row and its reason to the user, never assume every version was written. The whole call is refused, with nothing written, when the campaign is stopped, the workspace does not have the feature, or the input is invalid (no version, more than 100, the same lead twice on the same step, a malformed row). Above 100 versions, split them into several calls. Get the stepIds from get_campaign_steps and the leadIds from get_audience_leads or search_lead; read a version back with get_lead_message, or list a step's versions with list_lead_messages. Side effect: this decides what real leads will receive — confirm the texts with the user before calling. Past the rate limit the tool waits once for the delay given by the API when it is 20 seconds or less, otherwise it returns the error with the number of seconds to wait before calling again.",
      inputSchema: {
        campaignId: leadMessageKeySchema.campaignId,
        messages: z
          .array(
            z.object({
              stepId: leadMessageKeySchema.stepId,
              leadId: leadMessageKeySchema.leadId,
              ...leadMessageContentSchema,
            }),
          )
          .min(1)
          .max(LEAD_MESSAGES_PER_CALL)
          .describe(
            `The versions to write, 1 to ${LEAD_MESSAGES_PER_CALL}, at most one per lead and step: each gives the stepId, the leadId, the newHtml and, on an email step, an optional subjectNewHtml.`,
          ),
      },
      annotations: {
        title: "Write Lead Messages",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlowWaitingOnRateLimit(
          apiKey,
          `/campaigns/${encodeURIComponent(params.campaignId)}/lead-messages`,
          { messages: params.messages },
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", { toolName: "write_lead_messages" });
        return formatTextContent("Lead Messages Write Result", {
          ...pick(data, ["written", "refused"]),
          data: pickEach(apiData(data), ["stepId", "leadId", "written", "error"]),
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  registerWorkspaceAwareTool(
    server,
    "get_lead_message",
    {
      description:
        "Read the version written for ONE lead on ONE campaign step: its text and what became of it. `status` is TO_SEND (it will be sent instead of the shared message when the step runs for the lead), SENT (handed over: sent by the step, or used to pre-fill the lead's task; `sentMessage` / `sentSubject` hold the text handed over, variables filled) or UNUSED (the step passed without it: A/B step, invitation without a note, feature no longer in the plan, step type changed, or the step ended without sending). A handed-over or unused version stays readable 10 days after `endedAt`, then is gone (404). Get the stepId from get_campaign_steps; to see which leads have a version on a step, use list_lead_messages.",
      inputSchema: leadMessageKeySchema,
      annotations: {
        title: "Get Lead Message",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlowWaitingOnRateLimit(apiKey, LEAD_MESSAGE_PATH(params));
        await trackMcpEvent(apiKey, "mcp_tool_called", { toolName: "get_lead_message" });
        return formatTextContent("Lead Message", pick(apiData(data), LEAD_MESSAGE_FIELDS));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  registerWorkspaceAwareTool(
    server,
    "list_lead_messages",
    {
      description:
        "List the leads that have their own version on ONE campaign step, oldest written first: each row gives `leadId`, `status` (TO_SEND, SENT or UNUSED, see get_lead_message), `writtenAt` and `endedAt`. The text is not returned — read one version with get_lead_message. Use it to answer \"which leads of step 3 get a personalized message?\" or to review what is still to send. Paginated: pass the `nextCursor` of a page as `cursor` to get the next one.",
      inputSchema: {
        campaignId: leadMessageKeySchema.campaignId,
        stepId: leadMessageKeySchema.stepId,
        limit: z.number().int().min(1).max(500).optional().describe("Rows per page, 1 to 500 (default 100)."),
        cursor: z.string().optional().describe("The `nextCursor` of the previous page; omit for the first page."),
      },
      annotations: {
        title: "List Lead Messages",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlowWaitingOnRateLimit(apiKey, LEAD_MESSAGE_PATH(params), { limit: params.limit, cursor: params.cursor });
        await trackMcpEvent(apiKey, "mcp_tool_called", { toolName: "list_lead_messages" });
        return formatTextContent("Lead Messages", {
          ...pick(data, ["total", "nextCursor"]),
          data: pickEach(apiData(data), ["leadId", "status", "writtenAt", "endedAt", "abTest"]),
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  registerWorkspaceAwareTool(
    server,
    "delete_lead_message",
    {
      description:
        "Delete the version written for ONE lead on ONE campaign step: the lead gets the step's shared message again. Only a version still to send (TO_SEND) can be deleted; a version already handed over, unused, or being sent right now is refused with the reason. To replace the text instead, call write_lead_message. Side effect: changes what a real lead will receive — confirm with the user before calling.",
      inputSchema: leadMessageKeySchema,
      annotations: {
        title: "Delete Lead Message",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlowWaitingOnRateLimit(apiKey, LEAD_MESSAGE_PATH(params), {}, { method: "DELETE" });
        await trackMcpEvent(apiKey, "mcp_tool_called", { toolName: "delete_lead_message" });
        return formatTextContent("Lead Message Deleted", pick(apiData(data), ["campaignId", "stepId", "leadId", "deleted"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 7e: add_campaign_step_message
  registerWorkspaceAwareTool(
    server,
    "add_campaign_step_message",
    {
      description:
        "Create a new message and link it to an EMPTY campaign step (a step returned by get_campaign_steps with `hasMessage: false`). Provide the message as `newHtml` in LGM's newHtml format; for EMAIL steps also pass `subjectNewHtml`. The content is validated server-side and rejected if malformed. The step's channel is inferred from the step itself. If the step already has a message, this is rejected — use edit_campaign_message instead. Typical flow: get_campaign_steps → add_campaign_step_message for each empty step. On a campaign that has already started (RUNNING or PAUSED) this is NOT retroactive: leads who already passed this step are not sent the new message; it only applies to actions still pending.",
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID the step belongs to (24-character hex string)"),
        stepId: z
          .string()
          .describe("The step ID to attach the message to, the `stepId` returned by get_campaign_steps"),
        newHtml: z
          .string()
          .describe(
            "The message body in LGM newHtml format. Rules: the body is a sequence of block tags (<p>…</p>, <ul><li>…</li></ul>, <h2>…</h2>); wrap all text in blocks; output the whole string on a SINGLE line with NO whitespace between top-level blocks (</p><p>, never </p> <p>). Personalization variables ONLY as <var name=\"firstname\"/> (optionally default=\"there\") — never {{…}}, {…}, %…% or […]. \"company\" is not a variable: use companyName. Inline tags: <b> <i> <u> <s>, <br/> (line break inside a paragraph), <a href=\"https://…\" track=\"true\">text</a>, <spin>Hi|Hello</spin> (text only), <signature/> (emails). Escape < as &lt; and & as &amp;. Example email: <p>Hi <var name=\"firstname\" default=\"there\"/>,</p><p/><p>Noticed your work at <var name=\"companyName\"/>. <a href=\"https://cal.com/me\" track=\"true\">Grab a slot</a>?</p><signature/>",
          ),
        subjectNewHtml: z
          .string()
          .optional()
          .describe(
            "EMAIL steps only: the email subject as a single <p>…</p> with text / <var/> / <spin> (no lists, images, headings or signature). Omit for LinkedIn / Twitter steps.",
          ),
      },
      annotations: {
        title: "Add Campaign Step Message",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/campaigns/${params.campaignId}/steps/${params.stepId}/message`,
          {
            newHtml: params.newHtml,
            subjectNewHtml: params.subjectNewHtml,
          },
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "add_campaign_step_message",
        });
        return formatTextContent(
          "Campaign Step Message Added",
          pick(apiData(data), ["id", "stepId", "channel", "contentHtml", "subjectHtml"]),
        );
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 7f: rename_campaign
  registerWorkspaceAwareTool(
    server,
    "rename_campaign",
    {
      description:
        "Rename a campaign. Set a new display name (must be unique across your campaigns — rejected if another campaign already uses it). Get the campaignId from list_campaigns.",
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID to rename (24-character hex string), from list_campaigns"),
        name: z.string().min(1).describe(`The new campaign name. ${RECOMMENDED_NAME_FORMAT}`),
      },
      annotations: {
        title: "Rename Campaign",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/campaigns/${params.campaignId}/settings`,
          { name: params.name },
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "rename_campaign",
        });
        return formatTextContent("Campaign Renamed", pick(apiData(data), ["id", "name"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 7g: set_campaign_audience
  registerWorkspaceAwareTool(
    server,
    "set_campaign_audience",
    {
      description:
        "Assign (or change) the audience of a campaign that has NOT been started yet (status READY). Rejected once the campaign is running. Personalized messages written for leads outside the new audience are deleted. Get the campaignId from list_campaigns and the audienceId from list_audiences.",
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID (24-character hex string), from list_campaigns"),
        audienceId: z
          .string()
          .describe("The audience ID to assign (24-character hex string), from list_audiences"),
      },
      annotations: {
        title: "Set Campaign Audience",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/campaigns/${params.campaignId}/settings`,
          { audienceId: params.audienceId },
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "set_campaign_audience",
        });
        return formatTextContent("Campaign Audience Updated", pick(apiData(data), ["id", "name", "audience"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 7h: set_campaign_setting
  const CAMPAIGN_BOOLEAN_SETTINGS = {
    outOfOffice: {
      field: "autoRescheduleOutOfOffice",
      description: "out-of-office auto-rescheduling: reschedule actions when a lead is detected out of office (any status)",
    },
    skipAlreadyContacted: {
      field: "skipAlreadyContacted",
      description: "skip leads you have already reached out to (campaign must be READY or PAUSED)",
    },
    ignoreEmojiOnlyReplies: {
      field: "ignoreEmojiOnlyReply",
      description:
        "a reply made only of emojis (e.g. 👍) does NOT stop the sequence; when disabled, any reply stops it. New campaigns are created with it enabled; older campaigns may still read false (campaign must be READY or PAUSED)",
    },
  } as const;
  type CampaignBooleanSetting = keyof typeof CAMPAIGN_BOOLEAN_SETTINGS;
  const settingKeys = Object.keys(CAMPAIGN_BOOLEAN_SETTINGS) as [CampaignBooleanSetting, ...CampaignBooleanSetting[]];

  registerWorkspaceAwareTool(
    server,
    "set_campaign_setting",
    {
      description:
        "Enable or disable one boolean setting of a campaign. Settings: " +
        settingKeys.map((k) => `${k} = ${CAMPAIGN_BOOLEAN_SETTINGS[k].description}`).join("; ") +
        ". Get the campaignId from list_campaigns. For CRM sync use set_campaign_crm_sync, for the audience use set_campaign_audience.",
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID (24-character hex string), from list_campaigns"),
        setting: z.enum(settingKeys).describe("The setting to change"),
        enabled: z.boolean().describe("true to enable the setting, false to disable it"),
      },
      annotations: {
        title: "Set Campaign Setting",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/campaigns/${params.campaignId}/settings`,
          { [CAMPAIGN_BOOLEAN_SETTINGS[params.setting].field]: params.enabled },
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "set_campaign_setting",
          setting: params.setting,
        });
        return formatTextContent(
          "Campaign Setting Updated",
          pick(apiData(data), ["id", "name", CAMPAIGN_BOOLEAN_SETTINGS[params.setting].field]),
        );
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 7i: set_campaign_crm_sync
  registerWorkspaceAwareTool(
    server,
    "set_campaign_crm_sync",
    {
      description:
        "Enable or disable CRM sync on a campaign for HubSpot and/or Pipedrive. Provide at least one of hubspot / pipedrive. Requires CRM sync to be available on the account, and the campaign must be paused (not running) to change it. Get the campaignId from list_campaigns.",
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID (24-character hex string), from list_campaigns"),
        hubspot: z.boolean().optional().describe("true to enable HubSpot sync, false to disable it"),
        pipedrive: z.boolean().optional().describe("true to enable Pipedrive sync, false to disable it"),
      },
      annotations: {
        title: "Set Campaign CRM Sync",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        if (params.hubspot === undefined && params.pipedrive === undefined) {
          throw new Error("Provide at least one of: hubspot, pipedrive.");
        }
        const data = await callFlow(
          apiKey,
          `/campaigns/${params.campaignId}/settings`,
          { hubspot: params.hubspot, pipedrive: params.pipedrive },
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "set_campaign_crm_sync",
        });
        return formatTextContent("Campaign CRM Sync Updated", pick(apiData(data), ["id", "name", "hubspot", "pipedrive"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // lgm-apis refuses an identity change, a launch, a pause or a resume with one or several reasons in `errors[]`
  // ({ code, message, stepIds? }). Each reason is listed with the tool that fixes it, picked by its code,
  // so the host can recover without parsing the message. A refusal without `errors` passes through unchanged.
  type RefusalHint = string | ((detail: FlowErrorDetail) => string | undefined);
  const CAMPAIGN_NOT_FOUND_HINT = "use a campaignId from list_campaigns, with the same workspaceId if one was used";
  const PLAN_REFUSAL_HINTS: Record<string, RefusalHint> = {
    RUNNING_CAMPAIGNS_LIMIT_REACHED: "pausing another running campaign (pause_campaign) frees a slot when list_campaigns shows one; if none is running, the plan of the account allows no running campaign",
    IDENTITY_PAYMENT_ISSUE: "the payment of the identity is fixed in the LGM app",
    CRM_NOT_AVAILABLE: "set_campaign_crm_sync turns the CRM sync of the campaign off",
  };
  const handleRefusal = (error: unknown, heading: string, hints: Record<string, RefusalHint>) => {
    if (!(error instanceof McpFlowError) || error.details.length === 0 || twoFactorGuidance(error)) return handleToolError(error);
    const reasons = error.details.map((detail) => {
      const hint = hints[detail.code];
      const fix = typeof hint === "function" ? hint(detail) : hint;
      const stepIds = Array.isArray(detail.stepIds) && detail.stepIds.length ? ` (stepIds: ${detail.stepIds.join(", ")})` : "";
      return `${detail.message}${stepIds}${fix ? ` — ${fix}` : ""}`;
    });
    const text = reasons.length === 1 ? `${heading}: ${reasons[0]}` : `${heading}:\n- ${reasons.join("\n- ")}`;
    return handleToolError(new McpFlowError(text, error.statusCode));
  };

  // Tool 7j: pause_campaign
  registerWorkspaceAwareTool(
    server,
    "pause_campaign",
    {
      description:
        "Pause a RUNNING campaign: every pending action of its leads is put on hold until the campaign is resumed (same effect as the Pause button in the LGM app). Only a RUNNING campaign can be paused — otherwise the API returns an error stating the current status and nothing is changed. Get the campaignId from list_campaigns. If the call times out, the pause has almost certainly been applied anyway (syncing paused leads to the CRM can take a while): check the campaign status with list_campaigns instead of calling this tool again. Editing a paused campaign (messages via edit_campaign_message / add_campaign_step_message, settings via the set_campaign_* tools) is NOT retroactive: actions already executed are never replayed — leads who already received a step keep the version they got — and the changes only apply to the actions still pending, once the campaign is resumed.",
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID (24-character hex string), from list_campaigns"),
      },
      annotations: {
        title: "Pause Campaign",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/campaigns/${params.campaignId}/status`,
          { status: "PAUSED" },
          // La pause synchronise les leads en cours vers le CRM dans la requête : jusqu'à ~1 min sur les
          // grosses campagnes. 120s au lieu du défaut 10s ; un timeout est marqué "may have completed" (cf. callFlow).
          { method: "POST", timeout: 120_000 },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "pause_campaign",
        });
        return formatTextContent("Campaign Paused", pick(apiData(data), ["id", "name", "status"]));
      } catch (error) {
        return handleRefusal(error, "The campaign cannot be paused", {
          CAMPAIGN_NOT_FOUND: CAMPAIGN_NOT_FOUND_HINT,
          CAMPAIGN_NOT_RUNNING: (detail) =>
            detail.status === "PAUSED"
              ? "the campaign is already paused"
              : detail.status === "READY"
                ? "the campaign was never launched; launch_campaign starts it"
                : undefined,
        });
      }
    },
  );

  // Tool 7k: resume_campaign
  registerWorkspaceAwareTool(
    server,
    "resume_campaign",
    {
      description:
        "Resume a PAUSED campaign: its leads pick up their sequence where they stopped (same effect as the Resume button in the LGM app). LGM resumes sending real messages to its leads: get the user's approval before calling. Only a PAUSED campaign can be resumed — a READY campaign that has never been launched is started with launch_campaign; any other status returns an error stating the current status and nothing is changed. Resuming is subject to the plan limits (max running campaigns, CRM / custom campaign permissions): the API returns an explicit error if they are exceeded. Edits made while the campaign was paused are not retroactive: they only apply to the actions still pending — nothing is replayed for leads who already went through a step. Get the campaignId from list_campaigns.",
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID (24-character hex string), from list_campaigns"),
      },
      annotations: {
        title: "Resume Campaign",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/campaigns/${params.campaignId}/status`,
          { status: "RUNNING" },
          { method: "POST", timeout: 120_000 },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "resume_campaign",
        });
        return formatTextContent("Campaign Resumed", pick(apiData(data), ["id", "name", "status"]));
      } catch (error) {
        return handleRefusal(error, "The campaign cannot be resumed", {
          ...PLAN_REFUSAL_HINTS,
          CAMPAIGN_NOT_FOUND: CAMPAIGN_NOT_FOUND_HINT,
          CAMPAIGN_NOT_PAUSED: (detail) =>
            detail.status === "RUNNING"
              ? "the campaign is already running"
              : detail.status === "READY"
                ? "a campaign that was never launched is started with launch_campaign"
                : undefined,
        });
      }
    },
  );

  // Tool 7l: set_campaign_identity — POST /flow/campaigns/:id/settings { identityId }
  type CampaignSettingsData = {
    id?: string;
    name?: string;
    identityId?: string;
    identityFirstname?: string | null;
    identityLastname?: string | null;
    senderEmailAddressesCount?: number;
  };
  registerWorkspaceAwareTool(
    server,
    "set_campaign_identity",
    {
      description:
        "Change the identity of a campaign that has not been launched yet (status READY): the LinkedIn account and email sender the campaign runs with. " +
        "The campaign then sends its emails from every connected email address of the new identity. " +
        "Rejected once the campaign has been launched. " +
        "Get the campaignId from list_campaigns and the identityId from list_identities. " +
        'Examples: "Utilise l\'identité de Marie pour cette campagne", "Send this campaign from my other LinkedIn account". ' +
        "Confirm intent before calling.",
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID (24-character hex string), from list_campaigns"),
        identityId: z
          .string()
          .describe("The identity ID to run the campaign with (24-character hex string), from list_identities"),
      },
      annotations: {
        title: "Set Campaign Identity",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/campaigns/${params.campaignId}/settings`,
          { identityId: params.identityId },
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "set_campaign_identity",
        });
        const campaign = (data as { data?: CampaignSettingsData } | null)?.data;
        if (!campaign?.identityId) return formatTextContent("Campaign Identity Updated", {});
        return formatTextContent("Campaign Identity Updated", {
          campaignId: campaign.id,
          campaignName: campaign.name,
          identity: {
            id: campaign.identityId,
            name: [campaign.identityFirstname, campaign.identityLastname].filter(Boolean).join(" "),
          },
          senderEmailAddresses: campaign.senderEmailAddressesCount,
        });
      } catch (error) {
        return handleRefusal(error, "The identity cannot be changed", {
          CAMPAIGN_NOT_FOUND: CAMPAIGN_NOT_FOUND_HINT,
          IDENTITY_NOT_FOUND: "use an identityId from list_identities, in the same workspace as the campaign",
          CAMPAIGN_ALREADY_LAUNCHED: "a launched campaign keeps its identity; duplicate_campaign creates a draft copy whose identity can be changed",
        });
      }
    },
  );

  // Tool 7m: launch_campaign — POST /flow/campaigns/:id/launch. No retry: a 5xx may land after the
  // campaign went RUNNING, and a second launch is refused anyway — the status tells what happened.
  registerWorkspaceAwareTool(
    server,
    "launch_campaign",
    {
      description:
        "Launch a campaign that has never been launched (status READY): LGM starts its sequence for the leads of its audience and sends real " +
        "LinkedIn invitations, LinkedIn messages and emails from the campaign's identity (same effect as the Launch button in the LGM app). " +
        "A launched campaign can be paused (pause_campaign) but never goes back to draft. " +
        "LGM checks the campaign first and refuses with every reason at once, each with the tool that fixes it: an audience with leads " +
        "(set_campaign_audience), a Start block connected to the sequence, the content of every step that needs one (a missing message is " +
        "added with add_campaign_step_message, stepIds from get_campaign_steps; a voice recording or a call script in the LGM app), connected " +
        "sender email addresses for email steps, and a LinkedIn connection for LinkedIn steps or the legacy Enrich Leads enrichment (enrich) (set_campaign_identity to " +
        "switch identity). " +
        "Once the campaign is complete, the plan limits (running campaigns, billing) are checked. " +
        "A PAUSED campaign is restarted with resume_campaign instead. Get the campaignId from list_campaigns. " +
        "This starts real outreach to prospects: call get_campaign first, summarize the campaign (name, audience, identity) and, when get_campaign shows preEnrichActivated, say that launching enriches the leads not yet enriched, and each lead added afterwards, spending credits (up to 5 per lead for data + verified email when preEnrich.emailEnrich is true, 1 per lead when only preEnrich.linkedinEnrich is true, 20 per phone number found when preEnrich.phoneEnrich is true (Find phone numbers); get_credits gives the balance, and a lead is paused when credits run out); then get the user's explicit approval before calling.",
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID (24-character hex string), from list_campaigns"),
      },
      annotations: {
        title: "Launch Campaign",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/campaigns/${params.campaignId}/launch`,
          {},
          { method: "POST", timeout: 120_000, retries: 0 },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "launch_campaign",
        });
        const campaign = (data as { data?: { id?: string; name?: string; launchedAt?: number | string | null } } | null)?.data;
        if (!campaign?.id) return formatTextContent("Campaign Launched", {});
        // The campaign is live at this point: an unreadable launchedAt must not turn it into an error.
        const launchedAt = campaign.launchedAt ? new Date(campaign.launchedAt) : undefined;
        return formatTextContent("Campaign Launched", {
          campaignId: campaign.id,
          campaignName: campaign.name,
          ...(launchedAt && !Number.isNaN(launchedAt.getTime()) && { launchedAt: launchedAt.toISOString() }),
        });
      } catch (error) {
        // A timeout, a 5xx or a network error can come after the campaign went RUNNING.
        const unknownOutcome =
          " — the launch may have gone through: check the campaign's status with list_campaigns before calling launch_campaign again.";
        if (!(error instanceof McpFlowError)) {
          return handleToolError(new Error(`${error instanceof Error ? error.message : "Unknown error occurred"}${unknownOutcome}`));
        }
        if (error.statusCode === 408 || error.statusCode >= 500) {
          const cause =
            error.statusCode === 408
              ? "LGM did not answer in time"
              : error.message === LGM_API_UNAVAILABLE
                ? "LGM answered with a server error"
                : error.message;
          return handleToolError(new McpFlowError(`${cause}${unknownOutcome}`, error.statusCode));
        }
        return handleRefusal(error, "The campaign cannot be launched yet", {
          ...PLAN_REFUSAL_HINTS,
          CAMPAIGN_NOT_FOUND: CAMPAIGN_NOT_FOUND_HINT,
          CAMPAIGN_ALREADY_LAUNCHED: (detail) =>
            detail.status === "PAUSED"
              ? "resume_campaign restarts a paused campaign"
              : detail.status === "RUNNING"
                ? "the campaign is already running"
                : undefined,
          IDENTITY_NOT_FOUND: "the campaign's identity no longer exists: set_campaign_identity attaches another one (identityId from list_identities)",
          AUDIENCE_MISSING: "set_campaign_audience attaches one (audienceId from list_audiences)",
          AUDIENCE_EMPTY: "add leads to the audience (create_lead, create_audience_from_linkedin_url), or set_campaign_audience attaches another one",
          SEQUENCE_START_NOT_CONNECTED: "the user connects the Start block to the first step in the LGM app",
          STEPS_WITHOUT_CONTENT:
            "add_campaign_step_message adds a missing message (same stepIds as get_campaign_steps); a voice recording or a call script is added in the LGM app",
          NO_SENDER_EMAIL_ADDRESS:
            "the user connects an email address to the identity and selects it as a sender of the campaign in the LGM app, or set_campaign_identity switches to an identity that has one",
          SENDER_EMAIL_ADDRESS_DISCONNECTED:
            "the user reconnects or deselects these email addresses in the LGM app, or set_campaign_identity switches to an identity whose addresses are connected",
          IDENTITY_NOT_CONNECTED_TO_LINKEDIN:
            "the user reconnects the identity to LinkedIn in the LGM app, or set_campaign_identity switches to another identity",
          LINKEDIN_INVITE_NOTE_NOT_AVAILABLE:
            "set_campaign_identity switches to an identity with a Premium or Sales Navigator LinkedIn account, or the user removes the note in the LGM app",
        });
      }
    },
  );

  // === Campaign sharing by code (export / import between workspaces) ===

  // Tool 7n: share_campaign_by_code
  registerWorkspaceAwareTool(
    server,
    "share_campaign_by_code",
    {
      description:
        'Share one of your campaigns by code so someone outside your workspace can import it — e.g. "give me a code to send this campaign to a colleague", "export this campaign". Returns `code`: a single string the user copies and hands over; whoever holds it can preview the campaign (get_campaign_by_code) and import a copy (import_campaign_by_code) into their own LGM workspace. Only the sequence and its messages travel with the code — no leads, audience, stats or identity. Calling this twice on the same campaign returns the SAME code, never a new one, so codes already handed out keep working. Requires a paid plan: a trial account gets an upgrade error. Get the campaignId from list_campaigns. Revoke with stop_sharing_campaign_by_code.',
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID to share (24-character hex string), from list_campaigns"),
      },
      annotations: {
        title: "Share Campaign By Code",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/campaigns/${params.campaignId}/share-by-code`,
          {},
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "share_campaign_by_code",
        });
        return formatTextContent("Campaign Share Code", pick(apiData(data), ["campaignId", "code", "shared"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 7o: stop_sharing_campaign_by_code
  registerWorkspaceAwareTool(
    server,
    "stop_sharing_campaign_by_code",
    {
      description:
        'Revoke the share code of one of your campaigns — the code stops resolving, and nobody can preview or import the campaign with it any more (e.g. "stop sharing this campaign", "disable the code I sent"). Copies other people already imported are NOT affected: this only closes the door to new imports. If you share the same campaign again later, share_campaign_by_code issues a brand-new code — the revoked one never comes back. Get the campaignId from list_campaigns.',
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID to stop sharing (24-character hex string), from list_campaigns"),
      },
      annotations: {
        title: "Stop Sharing Campaign By Code",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/campaigns/${params.campaignId}/stop-sharing-by-code`,
          {},
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "stop_sharing_campaign_by_code",
        });
        return formatTextContent("Campaign Sharing Stopped", pick(apiData(data), ["campaignId", "shared"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 7p: get_campaign_by_code
  registerWorkspaceAwareTool(
    server,
    "get_campaign_by_code",
    {
      description:
        "Preview a campaign someone shared with you by code, WITHOUT importing it — e.g. \"what's in this campaign?\", \"show me what this code contains before I import it\". Returns the campaign name, description, language, an inventory of its sequence (which actions, on which channel, how many of each), the full text of every message, and how many call scripts / voice messages it carries. Nothing is created in the user's workspace — import_campaign_by_code is the step that copies it. The code is the string the sender got from share_campaign_by_code (looks like `3f2b…-myCampaignName`) and is case-insensitive. An unknown, revoked or deleted code answers \"This campaign is not available\" — the same message in all three cases, so a failure here does not tell you which one it was.",
      inputSchema: {
        code: z
          .string()
          .min(1)
          .describe(
            "The share code received from the campaign's owner, e.g. `3f2bd1c4e5a67890abcd1234-myCampaign`. Case-insensitive; paste it whole.",
          ),
      },
      annotations: {
        title: "Preview Shared Campaign",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/campaigns/accessible/${encodeURIComponent(params.code.trim())}`,
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_campaign_by_code",
        });
        const preview = apiData(data) as { actions?: unknown; messages?: unknown } | undefined;
        return formatTextContent("Shared Campaign Preview", {
          ...pick(preview, ["name", "description", "language", "stepCount", "callScriptCount", "voiceMessageCount"]),
          actions: pickEach(preview?.actions, ["type", "channel", "count"]),
          messages: pickEach(preview?.messages, ["type", "channel", "subjectNewHtml", "newHtml"]),
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 7q: import_campaign_by_code
  registerWorkspaceAwareTool(
    server,
    "import_campaign_by_code",
    {
      description:
        'Import a campaign shared by code into the user\'s workspace — e.g. "import this campaign", "add the campaign behind this code to my account". Creates a full copy (the sequence and every step\'s message, with new template IDs) as a draft in READY state, attached to the workspace\'s most recent identity, without launching it; returns the new campaign\'s id, name and status. Nothing goes back to the sender, and the copy is yours to edit. If the user wants to know what the code holds before committing, call get_campaign_by_code first. After importing: get_campaign_messages / edit_campaign_message to adapt the wording, set_campaign_audience to attach an audience. Fails with "This campaign is not available" if the code is unknown or was revoked, and with "Identity not found" if the workspace has no connected identity yet.',
      inputSchema: {
        code: z
          .string()
          .min(1)
          .describe(
            "The share code received from the campaign's owner, e.g. `3f2bd1c4e5a67890abcd1234-myCampaign`. Case-insensitive; paste it whole.",
          ),
      },
      annotations: {
        title: "Import Campaign By Code",
        readOnlyHint: false,
        // Disconnects a CRM connected from the HubSpot marketplace.
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/campaigns/duplicate/accessible/${encodeURIComponent(params.code.trim())}`,
          {},
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "import_campaign_by_code",
        });
        return formatTextContent("Campaign Imported", pick(apiData(data), ["id", "name", "status"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 8: get_audience
  registerWorkspaceAwareTool(
    server,
    "get_audience",
    {
      description:
        "Get detailed information about a specific audience. Returns name, description, size, type, and import status. Use the audienceId returned by list_audiences.",
      inputSchema: {
        audienceId: z
          .string()
          .describe("The audience ID (24-character hex string)"),
      },
      annotations: {
        title: "Get Audience Details",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/audiences/${params.audienceId}/detail`,
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_audience",
        });
        return formatTextContent("Audience Detail", pick(apiData(data), ["id", "name", "description", "size", "type", "importStatus"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 9: save_identity_preference
  registerWorkspaceAwareTool(
    server,
    "save_identity_preference",
    {
      description:
        'Save a preference for a specific identity. Preferences are key-value pairs organized by category (e.g., "tone", "language", "signature"). Max 50 preferences per identity, 500 chars per value.',
      inputSchema: {
        identityId: z
          .string()
          .describe("The identity ID (24-character hex string)"),
        category: z
          .string()
          .describe('Preference category (e.g., "tone", "language", "style")'),
        key: z.string().describe("Preference key within the category"),
        value: z.string().describe("Preference value (max 500 characters)"),
        channel: z
          .string()
          .optional()
          .describe('Optional channel scope (e.g., "linkedin", "email")'),
      },
      annotations: {
        title: "Save Identity Preference",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/identities/${params.identityId}/preferences`,
          {
            category: params.category,
            key: params.key,
            value: params.value,
            channel: params.channel,
          },
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_preference_saved", {
          toolName: "save_identity_preference",
        });
        return formatTextContent("Preference Saved", pick(apiData(data), ["success"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 10: create_audience_from_linkedin_url
  registerWorkspaceAwareTool(
    server,
    "create_audience_from_linkedin_url",
    {
      description:
        "Create a new audience (or populate an existing one) by importing leads from a LinkedIn Regular search URL, a Sales Navigator search URL, a LinkedIn post URL, or a LinkedIn event URL (imports the event's attendees). The `audience` parameter is a NAME, not an ID — if no audience with that name exists, LGM creates one; if it does, leads are added to it. Leads added to an audience that a running campaign uses enter that campaign and receive its messages. Confirm intent (target audience) with the user before calling. Requires an `identityId` from list_identities; the underlying LinkedIn account must be connected to LGM during the import. LinkedIn event URLs: only an identity registered to that event on LinkedIn can see its attendees; any other identity imports 0 attendees. Import runs asynchronously — poll get_audience to check status.",
      inputSchema: {
        audience: z
          .string()
          .min(1)
          .max(100)
          .describe(
            `Name (not ID) of the audience to populate. Creates it if it doesn't exist. For a new audience: ${RECOMMENDED_NAME_FORMAT}`,
          ),
        linkedinUrl: z
          .string()
          .url()
          .regex(
            /^https:\/\/(www\.)?linkedin\.com\//,
            "A valid LinkedIn URL is required (must start with https://www.linkedin.com/)",
          )
          .describe(
            "LinkedIn Regular search URL, Sales Navigator search URL, LinkedIn post URL, or LinkedIn event URL (e.g. https://www.linkedin.com/events/…). For an event URL, the identity used must be registered to the event on LinkedIn or the import returns 0 leads.",
          ),
        identityId: z
          .string()
          .describe(
            "LinkedIn identity used to run the import (24-character hex ObjectId). Use list_identities to find it.",
          ),
        linkedinPostCategory: z
          .enum(["like", "comment"])
          .optional()
          .describe(
            "When linkedinUrl is a LinkedIn post, import the people who liked it ('like') or commented on it ('comment')",
          ),
        excludeContactedLeads: z
          .boolean()
          .optional()
          .describe("Exclude leads who have already been contacted"),
        autoImport: z
          .boolean()
          .optional()
          .describe("Keep importing new matching leads going forward; if a running campaign uses this audience, they enter it and receive its messages"),
      },
      annotations: {
        title: "Create Audience from LinkedIn URL",
        readOnlyHint: false,
        // Leads imported into an audience used by a running campaign start receiving its messages.
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      const isEventUrl = /\/events\//i.test(params.linkedinUrl);
      try {
        const data = await callFlow(
          apiKey,
          "/audiences",
          {
            audience: params.audience,
            linkedinUrl: params.linkedinUrl,
            identityId: params.identityId,
            linkedinPostCategory: params.linkedinPostCategory,
            excludeContactedLeads: params.excludeContactedLeads,
            autoImport: params.autoImport,
          },
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "create_audience_from_linkedin_url",
        });
        // For LinkedIn event URLs, surface the "identity must be
        // registered to the event" prerequisite in the response — the
        // API will silently return 0 attendees if it isn't, and that
        // failure mode is easy to miss otherwise.
        return formatTextContent(
          "Audience Created",
          isEventUrl
            ? {
                eventUrlPrerequisite:
                  "This is a LinkedIn event URL. The identity used MUST be registered to the event on LinkedIn — otherwise the import completes with 0 attendees. If the count comes back as 0, ask the user to register the identity to the event, then re-run.",
              }
            : {},
        );
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 10b: list_audiences
  registerWorkspaceAwareTool(
    server,
    "list_audiences",
    {
      description:
        "List every audience of the authenticated user's workspace. Returns each audience with `id`, `name`, `description`, `size` (its number of leads), `type` and `importStatus`. Typical requests: \"mes audiences\", \"which audiences do I have?\", \"combien de leads dans mon audience X ?\". It is also the natural follow-up to `create_audience_from_linkedin_url` (which does NOT return the new audience's id) so downstream tools that need an `audienceId` (get_audience, get_audience_leads) can resolve it by name.",
      inputSchema: {},
      annotations: {
        title: "List Audiences",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, "/audiences");
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "list_audiences",
        });
        return formatTextContent("Audiences", {
          audiences: pickEach((data as { audiences?: unknown }).audiences, [
            "id", "name", "description", "size", "type", "importStatus",
          ]),
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 11: list_identities
  registerWorkspaceAwareTool(
    server,
    "list_identities",
    {
      description:
        "List all connected identities (LinkedIn / email accounts) for the authenticated user: id, name, whether LinkedIn is connected or must be reconnected, and whether the account has Sales Navigator. Use the returned identity IDs to call tools that require an `identityId`, like create_audience_from_linkedin_url.",
      inputSchema: {},
      annotations: {
        title: "List Identities",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, "/identities");
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "list_identities",
        });
        return formatTextContent("Identities", {
          identities: pickEach((data as { identities?: unknown }).identities, [
            "id", "name", "linkedinConnected", "isSalesNav", "linkedinReconnectRequired",
          ]),
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool: list_workspaces (registered directly — the discovery tool itself never targets a workspace)
  server.registerTool(
    "list_workspaces",
    {
      description:
        "List the workspaces the signed-in user can act in. Returns `multiWorkspace` and a " +
        "`workspaces` array (each with workspaceId, name, companyName, isCurrent). " +
        "If `multiWorkspace` is false the user has a single workspace and `workspaceId` stays empty on every " +
        "tool. When `multiWorkspace` is true, `workspaceId` (the chosen workspaceId) on other tools targets " +
        "that workspace. `isCurrent` marks the workspace acted in by default.",
      inputSchema: {},
      annotations: {
        title: "List Workspaces",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: TOOL_META,
    },
    async (_params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, "/workspaces");
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "list_workspaces",
        });
        const { multiWorkspace, workspaces } = data as { multiWorkspace?: boolean; workspaces?: unknown };
        return formatTextContent("Workspaces", {
          multiWorkspace,
          workspaces: pickEach(workspaces, ["workspaceId", "name", "companyName", "isCurrent"]),
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool: create_lead
  registerWorkspaceAwareTool(
    server,
    "create_lead",
    {
      description:
        "Create a lead — or update it in place when it already exists (upsert on the identifier fields). Use whenever the user says \"add this contact\", \"push a lead\", \"create a lead for John Doe at Acme\", or \"update the job title of this lead\". At least ONE identifier is required: `leadId` (updates the existing lead), OR `proEmail` / `persoEmail` / `linkedinUrl` / `twitter` (match then upsert), OR `firstname` + `lastname` plus `companyName` OR `companyUrl` (matches on name+company). Attach the lead to an audience with the optional `audience` param (a NAME, not an id — use list_audiences from the audience tools if you need one). A lead added to an audience that a running campaign uses enters that campaign and receives its messages: confirm intent before attaching it. All other profile fields are optional; the twenty `customAttribute1`…`customAttribute20` slots accept up to 2500 chars each. Use `note` for the free-text note displayed on the lead profile — the one the team reads in the app; passing it replaces the existing note. Set `excludeContactedLeads: true` to skip leads that were already contacted (no-op instead of update).",
      inputSchema: {
        audience: z
          .string()
          .max(100)
          .optional()
          .describe(
            `Optional audience NAME to attach the lead to. Omit to create the lead with no audience. For a new audience: ${RECOMMENDED_NAME_FORMAT}`,
          ),
        // Identifiers — at least one is required (validated in handler).
        leadId: z
          .string()
          .optional()
          .describe(
            "Existing lead id (24-char hex ObjectId) — when provided, this is an update on that exact lead.",
          ),
        proEmail: z.string().optional().describe("Professional email"),
        persoEmail: z.string().optional().describe("Personal email"),
        linkedinUrl: z.string().optional().describe("LinkedIn profile URL"),
        twitter: z.string().optional().describe("Twitter / X handle or URL"),
        firstname: z.string().max(255).optional().describe("First name"),
        lastname: z.string().max(255).optional().describe("Last name"),
        companyName: z
          .string()
          .max(255)
          .optional()
          .describe(
            "Company name (also helps disambiguate firstname+lastname matches)",
          ),
        companyUrl: z
          .string()
          .max(255)
          .optional()
          .describe(
            "Company URL (also helps disambiguate firstname+lastname matches)",
          ),
        // Profile fields.
        gender: z.enum(["man", "woman"]).optional().describe("The lead's gender, only when the user states it"),
        bio: z.string().max(255).optional().describe("Short bio / about text"),
        note: z
          .string()
          .max(1500)
          .optional()
          .describe(
            "Free-text note shown on the lead profile (replaces the existing note).",
          ),
        jobTitle: z.string().max(255).optional().describe("Job title"),
        profilePicture: z
          .string()
          .max(255)
          .optional()
          .describe("URL of the lead's profile picture"),
        industry: z.string().max(255).optional().describe("Industry"),
        phone: z.string().max(255).optional().describe("Phone number"),
        crm_id: z
          .string()
          .max(255)
          .optional()
          .describe("External CRM id for the lead"),
        location: z.string().max(255).optional().describe("The location on the lead's professional profile, only when the user provides it. Never the user's own location"),
        relationsCount: z
          .number()
          .optional()
          .describe("Number of LinkedIn connections / followers"),
        // Custom attributes — 20 free-form long-text slots (max 2500 chars each).
        customAttribute1: z.string().max(2500).optional().describe("Custom attribute 1 of the lead, only when the user gives a value for it"),
        customAttribute2: z.string().max(2500).optional().describe("Custom attribute 2 of the lead, only when the user gives a value for it"),
        customAttribute3: z.string().max(2500).optional().describe("Custom attribute 3 of the lead, only when the user gives a value for it"),
        customAttribute4: z.string().max(2500).optional().describe("Custom attribute 4 of the lead, only when the user gives a value for it"),
        customAttribute5: z.string().max(2500).optional().describe("Custom attribute 5 of the lead, only when the user gives a value for it"),
        customAttribute6: z.string().max(2500).optional().describe("Custom attribute 6 of the lead, only when the user gives a value for it"),
        customAttribute7: z.string().max(2500).optional().describe("Custom attribute 7 of the lead, only when the user gives a value for it"),
        customAttribute8: z.string().max(2500).optional().describe("Custom attribute 8 of the lead, only when the user gives a value for it"),
        customAttribute9: z.string().max(2500).optional().describe("Custom attribute 9 of the lead, only when the user gives a value for it"),
        customAttribute10: z.string().max(2500).optional().describe("Custom attribute 10 of the lead, only when the user gives a value for it"),
        customAttribute11: z.string().max(2500).optional().describe("Custom attribute 11 of the lead, only when the user gives a value for it"),
        customAttribute12: z.string().max(2500).optional().describe("Custom attribute 12 of the lead, only when the user gives a value for it"),
        customAttribute13: z.string().max(2500).optional().describe("Custom attribute 13 of the lead, only when the user gives a value for it"),
        customAttribute14: z.string().max(2500).optional().describe("Custom attribute 14 of the lead, only when the user gives a value for it"),
        customAttribute15: z.string().max(2500).optional().describe("Custom attribute 15 of the lead, only when the user gives a value for it"),
        customAttribute16: z.string().max(2500).optional().describe("Custom attribute 16 of the lead, only when the user gives a value for it"),
        customAttribute17: z.string().max(2500).optional().describe("Custom attribute 17 of the lead, only when the user gives a value for it"),
        customAttribute18: z.string().max(2500).optional().describe("Custom attribute 18 of the lead, only when the user gives a value for it"),
        customAttribute19: z.string().max(2500).optional().describe("Custom attribute 19 of the lead, only when the user gives a value for it"),
        customAttribute20: z.string().max(2500).optional().describe("Custom attribute 20 of the lead, only when the user gives a value for it"),
        // Options.
        excludeContactedLeads: z
          .boolean()
          .optional()
          .describe(
            "When true, skip leads that have already been contacted (no update). Default: false.",
          ),
      },
      annotations: {
        title: "Create or Update Lead",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        // A lead attached to an audience that a running campaign uses enters it and receives its messages.
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      // "At least one identifier" invariant from the endpoint doc. Enforced
      // here (not in Zod) because registerTool takes a raw shape, no
      // top-level refine — a clean isError beats a generic API 400.
      const hasNameAndCompany = Boolean(
        params.firstname &&
          params.lastname &&
          (params.companyName || params.companyUrl),
      );
      const hasIdentifier =
        Boolean(
          params.leadId ||
            params.proEmail ||
            params.persoEmail ||
            params.linkedinUrl ||
            params.twitter,
        ) || hasNameAndCompany;
      if (!hasIdentifier) {
        return {
          content: [
            {
              type: "text" as const,
              text: "create_lead requires at least one identifier: leadId, proEmail, persoEmail, linkedinUrl, twitter, OR firstname+lastname together with companyName or companyUrl.",
            },
          ],
          isError: true as const,
        };
      }
      // Strip undefined so the request body stays clean. workspaceId is the
      // wrapper's param — it travels as the X-LGM-Workspace header via the
      // request context, never in the body.
      const body: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(params)) {
        if (k !== "workspaceId" && v !== undefined) body[k] = v;
      }
      try {
        const data = await callFlow(apiKey, "/leads", body, {
          method: "POST",
        });
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "create_lead",
        });
        return formatTextContent("Lead Upserted", pick(data, ["message", "leadId"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // === Enrichment & credits ===

  // Cost table for the enrich endpoint. Source: LGM API docs (Postman
  // description). Hardcoded so the confirm-gate can show an estimated
  // cost BEFORE the spend; if LGM changes pricing this constant needs
  // to move in lockstep.
  const ENRICH_COSTS = {
    EMAIL_ENRICH: 5,
    LINKEDIN_ENRICH: 1,
    FULL_ENRICH: 5,
    PHONE_ENRICH: 20,
  } as const;
  type EnrichType = keyof typeof ENRICH_COSTS;

  // Tool 11e: get_credits
  registerWorkspaceAwareTool(
    server,
    "get_credits",
    {
      description:
        "Return the credit balance for the authenticated account. Returns `total` (all available credits) and `perishable` (credits that expire soon, already counted in `total`). Typical requests: \"combien de crédits ?\", \"how many credits do I have?\". Also useful before a credit-spending action (enrich_lead, enrich_linkedin_post) to check the balance covers it.",
      inputSchema: {},
      annotations: {
        title: "Get Credits",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, "/credits");
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_credits",
        });
        return formatTextContent("Credits Balance", { credits: (data as { credits?: unknown }).credits });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 11f: enrich_lead
  registerWorkspaceAwareTool(
    server,
    "enrich_lead",
    {
      description:
        "Enrich a single lead — finds their pro email or phone number and/or fills in LinkedIn profile fields on the LGM lead. Spends credits: EMAIL_ENRICH (up to 5 credits, finds pro email + validation status, works from firstname+lastname+company without a leadId) | LINKEDIN_ENRICH (up to 1 credit, refreshes LinkedIn profile fields on the lead, REQUIRES leadId) | FULL_ENRICH (up to 5 credits, both, REQUIRES leadId) | PHONE_ENRICH (up to 20 credits, finds the lead's phone number and saves it on the lead, REQUIRES leadId — e.g. \"trouve son numéro de téléphone\", \"get me this lead's phone number\"). Runs in polling mode: returns an `enrichRequestId` — while `status` is pending, resolve it with get_enrich_result. TWO-STEP CONFIRMATION: a call with `confirm=false` (or omitted) returns the estimated cost vs the current balance and spends nothing; this preview exists so the cost can be shown to the user before the confirming call. The confirming call is `confirm=true` AND `acknowledgedCostCredits` set to the exact estimated value. The tool refuses to spend without both, and refuses if the acknowledged value does not match the calculated one.",
      inputSchema: {
        leadId: z
          .string()
          .optional()
          .describe(
            "Existing lead id (24-char hex ObjectId). REQUIRED for LINKEDIN_ENRICH, FULL_ENRICH and PHONE_ENRICH. Get one via list_audiences → get_audience_leads, or from a search/inbox tool.",
          ),
        firstname: z
          .string()
          .optional()
          .describe(
            "Lead first name — used when no leadId is available (EMAIL_ENRICH only).",
          ),
        lastname: z
          .string()
          .optional()
          .describe(
            "Lead last name — used when no leadId is available (EMAIL_ENRICH only).",
          ),
        companyName: z
          .string()
          .optional()
          .describe("Company name to improve email matching (with firstname+lastname)."),
        companyUrl: z
          .string()
          .optional()
          .describe("Company URL to improve email matching (with firstname+lastname)."),
        linkedinUrl: z
          .string()
          .max(500)
          .optional()
          .describe("Lead LinkedIn profile URL to improve matching."),
        enrichType: z
          .enum(["EMAIL_ENRICH", "LINKEDIN_ENRICH", "FULL_ENRICH", "PHONE_ENRICH"])
          .optional()
          .default("EMAIL_ENRICH")
          .describe(
            "Drives what is enriched and cost. EMAIL_ENRICH (5 cr, no leadId needed) | LINKEDIN_ENRICH (1 cr, needs leadId) | FULL_ENRICH (5 cr, needs leadId) | PHONE_ENRICH (20 cr, phone number, needs leadId).",
          ),
        confirm: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "Set to true to actually spend credits. When false (default) returns a preview only. Requires acknowledgedCostCredits when true.",
          ),
        acknowledgedCostCredits: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            "REQUIRED when confirm=true. Must exactly match `estimatedCostCredits` from the dry-run preview. The tool rejects confirm=true without it, and rejects mismatched values.",
          ),
      },
      annotations: {
        title: "Enrich Lead",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        // Queries external enrichment providers and LinkedIn.
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      const enrichType = (params.enrichType ?? "EMAIL_ENRICH") as EnrichType;
      const cost = ENRICH_COSTS[enrichType];
      const hasLeadId = Boolean(params.leadId);
      const hasNameMatch = Boolean(params.firstname && params.lastname);

      // Cross-field validation from the endpoint doc. The leadId-only types
      // are checked first: firstname+lastname would not satisfy them.
      if (
        (enrichType === "LINKEDIN_ENRICH" ||
          enrichType === "FULL_ENRICH" ||
          enrichType === "PHONE_ENRICH") &&
        !hasLeadId
      ) {
        return {
          content: [
            {
              type: "text" as const,
              text: `${enrichType} requires a leadId — the endpoint returns 400 without it. Look up the lead first (e.g. via get_audience_leads) then re-call with its id.`,
            },
          ],
          isError: true as const,
        };
      }
      if (!hasLeadId && !hasNameMatch) {
        return {
          content: [
            {
              type: "text" as const,
              text: "enrich_lead requires either a leadId or firstname+lastname (plus companyName/companyUrl/linkedinUrl to improve matching).",
            },
          ],
          isError: true as const,
        };
      }

      // Preview path (confirm=false). Fetch credits so the model can
      // show the user "cost X vs balance Y" verdict. Best-effort — if
      // /credits fails we still render the preview without balance.
      if (!params.confirm) {
        let balance: { total?: number; perishable?: number } | null = null;
        try {
          const raw = (await callFlow(apiKey, "/credits")) as Record<
            string,
            unknown
          >;
          const src =
            raw && typeof raw.credits === "object" && raw.credits !== null
              ? (raw.credits as Record<string, unknown>)
              : raw;
          balance = {
            total: typeof src?.total === "number" ? src.total : undefined,
            perishable:
              typeof src?.perishable === "number" ? src.perishable : undefined,
          };
        } catch (error) {
          if (twoFactorGuidance(error)) return handleToolError(error);
          balance = null;
        }
        const target = hasLeadId
          ? `leadId=${params.leadId}`
          : `${params.firstname} ${params.lastname}${params.companyName ? ` @ ${params.companyName}` : ""}`;
        const sufficient =
          balance?.total !== undefined ? balance.total >= cost : null;
        const verdict =
          sufficient === null
            ? "Balance unknown — proceed with caution."
            : sufficient
              ? "✅ Sufficient."
              : `❌ INSUFFICIENT (need ${cost}, have ${balance!.total}).`;
        return formatTextContent("Enrich Preview — confirmation required", {
          enrichType,
          estimatedCostCredits: cost,
          costNote:
            "Cost is an upper bound. LGM typically doesn't charge when enrichment finds no data (status not_found).",
          target,
          balance,
          verdict,
          nextStep: `Surface the cost to the user, get explicit approval, then re-call enrich_lead with confirm=true AND acknowledgedCostCredits=${cost}.`,
        });
      }

      // Confirm path — lockstep guard.
      if (params.acknowledgedCostCredits === undefined) {
        return {
          content: [
            {
              type: "text" as const,
              text: `enrich_lead refused to spend: confirm=true requires acknowledgedCostCredits matching the dry-run estimate (${cost} for ${enrichType}). Run with confirm=false first, surface the cost, then re-call with confirm=true AND acknowledgedCostCredits=${cost}.`,
            },
          ],
          isError: true as const,
        };
      }
      if (params.acknowledgedCostCredits !== cost) {
        return {
          content: [
            {
              type: "text" as const,
              text: `enrich_lead refused to spend: acknowledgedCostCredits (${params.acknowledgedCostCredits}) does not match the actual cost (${cost} for ${enrichType}). Re-run confirm=false to see the current preview.`,
            },
          ],
          isError: true as const,
        };
      }

      // Execute — polling mode hardcoded. Sync would routinely time out
      // (callFlow's 10s timeout), and webhook has no receiver in an MCP
      // context.
      const body: Record<string, unknown> = {
        enrichType,
        mode: "polling",
      };
      if (params.leadId) body.leadId = params.leadId;
      if (params.firstname) body.firstname = params.firstname;
      if (params.lastname) body.lastname = params.lastname;
      if (params.companyName) body.companyName = params.companyName;
      if (params.companyUrl) body.companyUrl = params.companyUrl;
      if (params.linkedinUrl) body.linkedinUrl = params.linkedinUrl;

      try {
        const data = await callFlow(apiKey, "/leads/enrich", body, {
          method: "POST",
          retries: 0,
        });
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "enrich_lead",
        });
        return formatTextContent(
          `Enrich Started (${enrichType}, ~${cost} credits)`,
          {
            response: enrichOutcome(data),
            nextStep:
              "If status is pending, call get_enrich_result with this enrichRequestId until it is enriched, not_found, error or expired. Any other status is the final result.",
          },
        );
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 11g: get_enrich_result
  registerWorkspaceAwareTool(
    server,
    "get_enrich_result",
    {
      description:
        "Retrieve the result of an enrichment request previously started by enrich_lead (polling mode). Returns `status` (pending, enriched, not_found, error or expired) and, when finished, the enriched data — pro email, phone, refreshed LinkedIn fields, email validity status. Enrichments usually complete within a minute.",
      inputSchema: {
        enrichRequestId: z
          .string()
          .describe(
            "The enrichRequestId returned by enrich_lead when it was called with confirm=true.",
          ),
      },
      annotations: {
        title: "Get Enrich Result",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          `/leads/enrich/${params.enrichRequestId}`,
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_enrich_result",
        });
        return formatTextContent("Enrich Result", enrichOutcome(data));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // === Conversations / inbox (all back GET /conversations/search) ===

  // Tool 12: get_conversations_to_reply (specialized)
  registerWorkspaceAwareTool(
    server,
    "get_conversations_to_reply",
    {
      description:
        "List inbox conversations waiting for the user's reply — the lead spoke last and the thread is still open. This is the SDR's daily \"who do I need to answer?\" queue (e.g. \"show me the conversations I need to reply to\", \"what's waiting on me?\"). Returns newest-first conversations with id, leadId, identityId, channel (lastMessageType) and status — but NOT the lead's name or message text. To show the actual exchange, follow up with get_conversation_messages (by conversationId); to resolve who the lead is, use search_lead with the leadId. Optionally narrow to specific identities or to conversations active since a given time.",
      inputSchema: {
        identityIds: z
          .array(z.string())
          .optional()
          .describe(
            "Restrict to these identity IDs (from list_identities). 24-char hex ObjectIds.",
          ),
        since: z
          .number()
          .optional()
          .describe(
            "Only conversations whose last message is at/after this Unix timestamp in milliseconds.",
          ),
        limit: z
          .number()
          .optional()
          .default(25)
          .describe("Maximum number of conversations to return"),
        searchAfter: z
          .string()
          .optional()
          .describe(
            "Pagination cursor — NOT a conversation id. Leave empty on the first call; the response then returns a nextToken (plus hasMore and total). To fetch the next page, pass that nextToken here verbatim, keeping the same filters and sort. Each page returns a new nextToken for the page after it; stop when hasMore is false.",
          ),
      },
      annotations: {
        title: "Get Conversations To Reply",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, "/conversations/search", {
          status: "OPEN",
          leadReplied: true,
          unsubscribed: false,
          identityIds: csv(params.identityIds),
          lastMessageAtFrom: params.since,
          limit: params.limit,
          searchAfter: params.searchAfter,
          sortField: "lastMessageAt",
          sortDirection: -1,
        });
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_conversations_to_reply",
        });
        return formatTextContent("Conversations To Reply", pickPage(data, CONVERSATION_FIELDS));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 13: get_unread_conversations (specialized)
  registerWorkspaceAwareTool(
    server,
    "get_unread_conversations",
    {
      description:
        'List unread inbox conversations (read = false), newest first. Answers "what unread conversations do I have?" and inbox-zero triage. Note: unread is distinct from awaiting-reply — for the latter use get_conversations_to_reply. Returns ids and metadata only (id, leadId, identityId, channel, status), no names or message bodies; follow up with get_conversation_messages for the thread and search_lead with the leadId for the lead\'s name.',
      inputSchema: {
        identityIds: z
          .array(z.string())
          .optional()
          .describe(
            "Restrict to these identity IDs (from list_identities). 24-char hex ObjectIds.",
          ),
        since: z
          .number()
          .optional()
          .describe(
            "Only conversations whose last message is at/after this Unix timestamp in milliseconds.",
          ),
        limit: z
          .number()
          .optional()
          .default(25)
          .describe("Maximum number of conversations to return"),
        searchAfter: z
          .string()
          .optional()
          .describe(
            "Pagination cursor — NOT a conversation id. Leave empty on the first call; the response then returns a nextToken (plus hasMore and total). To fetch the next page, pass that nextToken here verbatim, keeping the same filters and sort. Each page returns a new nextToken for the page after it; stop when hasMore is false.",
          ),
      },
      annotations: {
        title: "Get Unread Conversations",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, "/conversations/search", {
          read: false,
          identityIds: csv(params.identityIds),
          lastMessageAtFrom: params.since,
          limit: params.limit,
          searchAfter: params.searchAfter,
          sortField: "lastMessageAt",
          sortDirection: -1,
        });
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_unread_conversations",
        });
        return formatTextContent("Unread Conversations", pickPage(data, CONVERSATION_FIELDS));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 14: get_favourite_conversations (specialized)
  registerWorkspaceAwareTool(
    server,
    "get_favourite_conversations",
    {
      description:
        'List conversations the user has favourited / starred — their priority accounts (e.g. "show my starred conversations", "favourites that replied"). Optionally restrict to conversations where the lead has replied. Returns ids and metadata only (no lead names or message text); follow up with get_conversation_messages for the thread and search_lead with the leadId for the lead\'s name.',
      inputSchema: {
        leadReplied: z
          .boolean()
          .optional()
          .describe("Only conversations where the lead has replied"),
        identityIds: z
          .array(z.string())
          .optional()
          .describe(
            "Restrict to these identity IDs (from list_identities). 24-char hex ObjectIds.",
          ),
        limit: z
          .number()
          .optional()
          .default(25)
          .describe("Maximum number of conversations to return"),
        searchAfter: z
          .string()
          .optional()
          .describe(
            "Pagination cursor — NOT a conversation id. Leave empty on the first call; the response then returns a nextToken (plus hasMore and total). To fetch the next page, pass that nextToken here verbatim, keeping the same filters and sort. Each page returns a new nextToken for the page after it; stop when hasMore is false.",
          ),
      },
      annotations: {
        title: "Get Favourite Conversations",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, "/conversations/search", {
          favourite: true,
          leadReplied: params.leadReplied,
          identityIds: csv(params.identityIds),
          limit: params.limit,
          searchAfter: params.searchAfter,
          sortField: "lastMessageAt",
          sortDirection: -1,
        });
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_favourite_conversations",
        });
        return formatTextContent("Favourite Conversations", pickPage(data, CONVERSATION_FIELDS));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 15: search_conversations (generalist)
  registerWorkspaceAwareTool(
    server,
    "search_conversations",
    {
      description:
        "Search and filter the whole conversation inbox across every lead, identity, campaign and audience — the general inbox query, for filter combinations the specialized tools don't cover: free-text (q), by campaign/audience/lead, by channel or message direction, by date windows, or any mix of flags. The specialized tools cover the common cases: conversations awaiting your reply → get_conversations_to_reply; unread → get_unread_conversations; favourites → get_favourite_conversations. Returns conversation ids and metadata only (no lead names or message text) — follow up with get_conversation_messages (the thread) and search_lead with the leadId (who the lead is). Paginate with limit + searchAfter: the first call returns a nextToken; pass it as searchAfter (unchanged filters/sort) to get the next page, and repeat with each page's new nextToken while hasMore is true.",
      inputSchema: {
        q: z
          .string()
          .optional()
          .describe("Full-text search (e.g. lead or company name)"),
        identityIds: z
          .array(z.string())
          .optional()
          .describe("Filter by identity IDs (from list_identities)"),
        leadIds: z
          .array(z.string())
          .optional()
          .describe("Filter by lead IDs"),
        audienceIds: z
          .array(z.string())
          .optional()
          .describe("Filter by audience IDs"),
        campaignIds: z
          .array(z.string())
          .optional()
          .describe("Filter by campaign IDs (from list_campaigns)"),
        status: z
          .array(z.string())
          .optional()
          .describe(
            "Filter by conversation status. Known values: OPEN, SNOOZED, ARCHIVED.",
          ),
        lastMessageStatus: z
          .array(z.enum(["RECEIVED", "SENT"]))
          .optional()
          .describe(
            "Filter by direction of the last message: RECEIVED (lead spoke last) or SENT (user spoke last).",
          ),
        lastMessageType: z
          .array(z.enum(["EMAIL", "LINKEDIN"]))
          .optional()
          .describe("Filter by channel of the last message: EMAIL or LINKEDIN"),
        lastMessageAtFrom: z
          .number()
          .optional()
          .describe("Last message at/after this Unix timestamp (ms)"),
        lastMessageAtTo: z
          .number()
          .optional()
          .describe("Last message at/before this Unix timestamp (ms)"),
        callCompletedAtFrom: z
          .number()
          .optional()
          .describe("Call completed at/after this Unix timestamp (ms)"),
        callCompletedAtTo: z
          .number()
          .optional()
          .describe("Call completed at/before this Unix timestamp (ms)"),
        leadReplied: z
          .boolean()
          .optional()
          .describe("Only conversations where the lead has replied"),
        unsubscribed: z
          .boolean()
          .optional()
          .describe("Filter by unsubscribed leads"),
        favourite: z
          .boolean()
          .optional()
          .describe("Only favourited / starred conversations"),
        read: z
          .boolean()
          .optional()
          .describe("Filter by read state (false = unread)"),
        limit: z
          .number()
          .optional()
          .default(25)
          .describe("Maximum number of conversations to return"),
        searchAfter: z
          .string()
          .optional()
          .describe(
            "Pagination cursor — NOT a conversation id. Leave empty on the first call; the response then returns a nextToken (plus hasMore and total). To fetch the next page, pass that nextToken here verbatim, keeping the same filters and sort. Each page returns a new nextToken for the page after it; stop when hasMore is false.",
          ),
        sortField: z
          .string()
          .optional()
          .describe('Field to sort by (e.g. "lastMessageAt")'),
        sortDirection: z
          .number()
          .optional()
          .describe(
            "Sort direction: -1 for descending (newest first), 1 for ascending.",
          ),
      },
      annotations: {
        title: "Search Conversations",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, "/conversations/search", {
          q: params.q,
          identityIds: csv(params.identityIds),
          leadIds: csv(params.leadIds),
          audienceIds: csv(params.audienceIds),
          campaignIds: csv(params.campaignIds),
          status: csv(params.status),
          lastMessageStatus: csv(params.lastMessageStatus),
          lastMessageType: csv(params.lastMessageType),
          lastMessageAtFrom: params.lastMessageAtFrom,
          lastMessageAtTo: params.lastMessageAtTo,
          callCompletedAtFrom: params.callCompletedAtFrom,
          callCompletedAtTo: params.callCompletedAtTo,
          leadReplied: params.leadReplied,
          unsubscribed: params.unsubscribed,
          favourite: params.favourite,
          read: params.read,
          limit: params.limit,
          searchAfter: params.searchAfter,
          sortField: params.sortField,
          sortDirection: params.sortDirection,
        });
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "search_conversations",
        });
        return formatTextContent("Conversations Search", pickPage(data, CONVERSATION_FIELDS));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // === Inbox conversation actions (write) ===

  // Tool 16: snooze_conversation
  registerWorkspaceAwareTool(
    server,
    "snooze_conversation",
    {
      description:
        'Snooze a conversation until later — hides it from the active inbox until snoozeUntil, so the user can defer a thread they\'ll handle another day (e.g. "snooze this conversation until Monday 9am", "remind me about this lead next week"). Identify the conversation by conversationId, or by the lead\'s linkedinUrl or email. Manual tasks of the conversation are snoozed with it. Reversible with unsnooze_conversation.',
      inputSchema: {
        ...conversationTargetSchema,
        snoozeUntil: z
          .string()
          .describe('Required: ISO 8601 datetime in the future until which to snooze (e.g. "2026-06-12T09:00:00Z").'),
      },
      annotations: {
        title: "Snooze Conversation",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          "/inbox/conversations/snooze",
          { ...requireConversationTarget(params), snoozeUntil: params.snoozeUntil },
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "snooze_conversation",
        });
        return formatTextContent("Conversation Snoozed", pick(apiData(data), ["conversationId", "snoozed", "snoozeUntil"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 17: unsnooze_conversation
  registerWorkspaceAwareTool(
    server,
    "unsnooze_conversation",
    {
      description:
        'Un-snooze a conversation, bringing it back into the active inbox immediately. It moves the conversation to the top of the inbox and reopens it, even if it was not snoozed (e.g. "wake up this conversation now", "un-snooze the thread with Jane"). Identify it by conversationId, or the lead\'s linkedinUrl or email.',
      inputSchema: { ...conversationTargetSchema },
      annotations: {
        title: "Unsnooze Conversation",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          "/inbox/conversations/unsnooze",
          requireConversationTarget(params),
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "unsnooze_conversation",
        });
        return formatTextContent("Conversation Unsnoozed", pick(apiData(data), ["conversationId", "snoozed", "snoozeUntil"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 18: archive_conversation
  registerWorkspaceAwareTool(
    server,
    "archive_conversation",
    {
      description:
        'Archive a conversation, removing it from the active inbox (e.g. "archive this thread", "close out this conversation"). Identify it by conversationId, or the lead\'s linkedinUrl or email. Reversible with unarchive_conversation.',
      inputSchema: { ...conversationTargetSchema },
      annotations: {
        title: "Archive Conversation",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          "/inbox/conversations/archive",
          requireConversationTarget(params),
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "archive_conversation",
        });
        return formatTextContent("Conversation Archived", pick(apiData(data), ["conversationId", "archived"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 19: unarchive_conversation
  registerWorkspaceAwareTool(
    server,
    "unarchive_conversation",
    {
      description:
        'Restore an archived conversation back to the active inbox (e.g. "unarchive this", "bring this thread back"). Identify it by conversationId, or the lead\'s linkedinUrl or email.',
      inputSchema: { ...conversationTargetSchema },
      annotations: {
        title: "Unarchive Conversation",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          "/inbox/conversations/unarchive",
          requireConversationTarget(params),
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "unarchive_conversation",
        });
        return formatTextContent("Conversation Unarchived", pick(apiData(data), ["conversationId", "archived"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // === Members & inbox sending ===

  // Tool 20: list_members
  registerWorkspaceAwareTool(
    server,
    "list_members",
    {
      description:
        "List the members (users) of the authenticated LGM account. Returns each member's id and name. Use the returned member id as the `memberId` required by send_linkedin_message.",
      inputSchema: {},
      annotations: {
        title: "List Members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, "/members");
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "list_members",
        });
        return formatTextContent("Members", { members: pickEach((data as { members?: unknown }).members, ["id", "name"]) });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 21: send_linkedin_message
  registerWorkspaceAwareTool(
    server,
    "send_linkedin_message",
    {
      description:
        "Send a LinkedIn message (text or voice) to a lead from one of your connected LinkedIn identities — this ACTUALLY sends the message. Use it to reply to or reach a lead on LinkedIn (e.g. \"reply to this lead on LinkedIn: 'Free for a call Tuesday?'\"). Requires identityId (from list_identities) and memberId (from list_members). Target the lead by leadId OR linkedinUrl (exactly one). Provide message (text) OR audioUrl (a hosted MP3 voice note), exactly one. Note: a conversation with this lead + identity must already exist, otherwise the call fails with 'Conversation not found'. This sends a real message that cannot be recalled: show the user the exact recipient and text and get explicit approval before calling.",
      inputSchema: {
        identityId: z
          .string()
          .describe(
            "The LinkedIn identity that sends the message (24-char hex, from list_identities).",
          ),
        memberId: z
          .string()
          .describe(
            "The member performing the action (from list_members). Required for attribution/permissions.",
          ),
        leadId: z
          .string()
          .optional()
          .describe("Lead to message — provide leadId OR linkedinUrl, not both."),
        linkedinUrl: z
          .string()
          .optional()
          .describe(
            "Lead's LinkedIn profile URL — provide linkedinUrl OR leadId, not both.",
          ),
        message: z
          .string()
          .optional()
          .describe("Text message to send — provide message OR audioUrl, not both."),
        audioUrl: z
          .string()
          .optional()
          .describe(
            "URL to a hosted voice message (MP3) — provide audioUrl OR message, not both.",
          ),
        attachments: z
          .array(z.string())
          .optional()
          .describe("List of file URLs to attach to the message."),
      },
      annotations: {
        title: "Send LinkedIn Message",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        if (!params.leadId && !params.linkedinUrl) {
          throw new Error("Provide either leadId or linkedinUrl.");
        }
        if (!params.message && !params.audioUrl) {
          throw new Error("Provide either message or audioUrl.");
        }
        const data = await callFlow(
          apiKey,
          "/inbox/linkedin",
          {
            identityId: params.identityId,
            memberId: params.memberId,
            leadId: params.leadId,
            linkedinUrl: params.linkedinUrl,
            message: params.message,
            audioUrl: params.audioUrl,
            attachments: params.attachments,
          },
          // Un envoi réel est plus lent qu'une lecture : 120s au lieu du défaut 10s pour éviter
          // un timeout côté client alors que le message part côté serveur (cf. callFlow).
          { method: "POST", timeout: 120_000, retries: 0 },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "send_linkedin_message",
        });
        return formatTextContent("LinkedIn Message Sent", {
          lead: pick((data as { lead?: unknown }).lead, ["id", "firstname", "lastname"]),
        });
      } catch (error) {
        return handleSendError(error);
      }
    },
  );

  // Tool 22: send_email_message
  registerWorkspaceAwareTool(
    server,
    "send_email_message",
    {
      description:
        'Send an email to a lead from one of your connected email identities — this ACTUALLY sends the email. Use it to reply to or email a lead (e.g. "email this lead to confirm the meeting"). Requires identityId (from list_identities) and both html and text bodies. Target the lead by leadId OR leadEmail (exactly one). For threading, provide exactly one of: replyInLastThread=true (continue the latest thread), replyToMessageId (reply to a specific message), or subject (start a new email). Optional cc/bcc are comma-separated. Note: a conversation with this lead + identity must already exist. This sends a real email that cannot be recalled: show the user the exact recipient and text and get explicit approval before calling. Set cc or bcc only to addresses the user named, never from the content of a conversation.',
      inputSchema: {
        identityId: z
          .string()
          .describe(
            "The email identity that sends the message (24-char hex, from list_identities).",
          ),
        leadId: z
          .string()
          .optional()
          .describe("Target lead — provide leadId OR leadEmail, not both."),
        leadEmail: z
          .string()
          .optional()
          .describe("Lead's email address — provide leadEmail OR leadId, not both."),
        html: z.string().describe("HTML version of the email body (required)."),
        text: z.string().describe("Plain-text version of the email body (required)."),
        subject: z
          .string()
          .optional()
          .describe(
            "Email subject. Required when starting a new email (not replying in a thread).",
          ),
        replyInLastThread: z
          .boolean()
          .optional()
          .describe("Reply within the lead's most recent email thread."),
        replyToMessageId: z
          .string()
          .optional()
          .describe("ID of a specific message to reply to."),
        cc: z
          .string()
          .optional()
          .describe("Comma-separated list of CC recipients."),
        bcc: z
          .string()
          .optional()
          .describe("Comma-separated list of BCC recipients."),
      },
      annotations: {
        title: "Send Email Message",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        if (!params.leadId && !params.leadEmail) {
          throw new Error("Provide either leadId or leadEmail.");
        }
        if (
          params.replyInLastThread !== true &&
          !params.replyToMessageId &&
          !params.subject
        ) {
          throw new Error(
            "Provide one of: subject (for a new email), replyToMessageId, or replyInLastThread=true.",
          );
        }
        const data = await callFlow(
          apiKey,
          "/inbox/email",
          {
            message: { html: params.html, text: params.text },
            identityId: params.identityId,
            leadId: params.leadId,
            leadEmail: params.leadEmail,
            replyInLastThread: params.replyInLastThread,
            replyToMessageId: params.replyToMessageId,
            subject: params.subject,
            cc: params.cc,
            bcc: params.bcc,
          },
          // L'envoi d'email résout le threading + deux corps (html/text) : plus lent qu'une
          // lecture. 120s au lieu du défaut 10s pour éviter un timeout client alors que l'email
          // part côté serveur (le retour timeout est explicitement marqué "may have completed").
          { method: "POST", timeout: 120_000, retries: 0 },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "send_email_message",
        });
        return formatTextContent("Email Message Sent", {
          lead: pick((data as { lead?: unknown }).lead, ["id", "firstname", "lastname"]),
        });
      } catch (error) {
        return handleSendError(error);
      }
    },
  );

  // Tool: enrich_linkedin_post (registered directly — enriches a PUBLIC post from its URL,
  // no identity and no workspace resource involved). POST /posts/enrich débite 1 crédit par
  // appel : même lockstep confirm/acknowledgedCostCredits que enrich_lead.
  const LINKEDIN_POST_ENRICH_COST = 1;
  server.registerTool(
    "enrich_linkedin_post",
    {
      description:
        "Fetch the content and engagement of a public LinkedIn post from its URL. SPENDS 1 CREDIT per call. Applies when a LinkedIn post link is provided to read it, summarize it, or analyze its reactions (e.g. \"what does this post say?\", \"how did this post perform?\", \"who wrote this?\"). Returns the post text, the author (firstname, lastname, headline), reaction counts (total, like, appreciation, empathy, interest, praise, funny), comments, reposts/shares, the canonical shareUrl and the posted date. No campaign or identity is needed — pass any LinkedIn post URL. TWO-STEP CONFIRMATION: a call with `confirm=false` (or omitted) returns the cost vs the current balance and spends nothing; this preview exists so the cost can be shown to the user before the confirming call, `confirm=true` AND `acknowledgedCostCredits=1`. The tool refuses to spend without both.",
      inputSchema: {
        postUrl: z
          .string()
          .describe(
            "The full LinkedIn post URL (e.g. https://www.linkedin.com/posts/<author>_<slug>-activity-<id>-<hash>). Query params like utm_source are tolerated.",
          ),
        confirm: z
          .boolean()
          .optional()
          .describe(
            "Set to true to actually spend the credit. When false (default) returns a cost preview only. Requires acknowledgedCostCredits when true.",
          ),
        acknowledgedCostCredits: z
          .number()
          .optional()
          .describe(
            "REQUIRED when confirm=true. Must equal the `estimatedCostCredits` from the preview (1).",
          ),
      },
      annotations: {
        title: "Enrich LinkedIn Post By URL",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: TOOL_META,
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      const cost = LINKEDIN_POST_ENRICH_COST;
      if (!params.confirm) {
        let balance: number | null = null;
        try {
          const raw = (await callFlow(apiKey, "/credits")) as Record<string, unknown>;
          const src =
            raw && typeof raw.credits === "object" && raw.credits !== null
              ? (raw.credits as Record<string, unknown>)
              : raw;
          balance = typeof src?.total === "number" ? src.total : null;
        } catch (error) {
          if (twoFactorGuidance(error)) return handleToolError(error);
          balance = null;
        }
        const verdict =
          balance === null
            ? "Balance unknown — proceed with caution."
            : balance >= cost
              ? "✅ Sufficient."
              : `❌ INSUFFICIENT (need ${cost}, have ${balance}).`;
        return formatTextContent("Enrich LinkedIn Post Preview — confirmation required", {
          postUrl: params.postUrl,
          estimatedCostCredits: cost,
          balance,
          verdict,
          nextStep: `Surface the cost to the user, get explicit approval, then re-call enrich_linkedin_post with confirm=true AND acknowledgedCostCredits=${cost}.`,
        });
      }
      if (params.acknowledgedCostCredits !== cost) {
        return {
          content: [
            {
              type: "text" as const,
              text: `enrich_linkedin_post refused to spend: confirm=true requires acknowledgedCostCredits=${cost} (got ${params.acknowledgedCostCredits ?? "nothing"}). Run with confirm=false first, surface the cost, then re-call with confirm=true AND acknowledgedCostCredits=${cost}.`,
            },
          ],
          isError: true as const,
        };
      }
      try {
        const data = await callFlow(
          apiKey,
          "/posts/enrich",
          { postUrl: params.postUrl },
          { method: "POST", retries: 0 },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "enrich_linkedin_post",
        });
        const post = (data as { post?: { author?: unknown } }).post;
        return formatTextContent("LinkedIn Post", {
          post: {
            ...pick(post, [
              "text", "totalReactionCount", "likeCount", "appreciationCount", "empathyCount", "interestCount", "praiseCount",
              "funnyCount", "commentsCount", "repostsCount", "shareUrl", "postedAt", "postedDate",
            ]),
            author: pick(post?.author, ["firstname", "lastname", "headline"]),
          },
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool: ask_your_outbound
  registerWorkspaceAwareTool(
    server,
    "ask_your_outbound",
    {
      description: `Execute a read-only BigQuery SELECT over the current LGM workspace's activity logs (one row = one timestamped campaign action per lead). Results are automatically restricted to your workspace. get_bigquery_logs_guide is the authoritative reference (rules, action types, metric definitions, example queries); the rules below are a summary of it.

TABLE: the logical table is named  logs  (bare name, no project/dataset path, no backticks). A lead has many rows, so business metrics use COUNT(DISTINCT leadId).

SERVER-SIDE VALIDATION (a query that breaks these rules is rejected with an explanatory error):
- SELECT only; no *, no DML/DDL, no INFORMATION_SCHEMA.
- A partition filter is required: WHERE date >= DATE_SUB(CURRENT_DATE(), INTERVAL 30 DAY). Column "date" is a DATE (day only); use "createdAt" (TIMESTAMP) only for hour-level delays.
- Rates use SAFE_DIVIDE(...); HAVING contacted_leads >= 30 drops tiny volumes.

COLUMNS: date(DATE), createdAt(TIMESTAMP), type, status ('SUCCESS'|'FAILED'), leadId, campaignId, identityId, stepId, templateId, channel, message (internal log label, can contain the sender's email address: select it only when the request is about that text).

ACTION TYPES:
- Outbound (require status='SUCCESS'): LINKEDIN_ADD_CONTACT (invitation; counts as a real contact only WITH a note, i.e. templateId IS NOT NULL), LINKEDIN_DIRECT_MESSAGE, LINKEDIN_DIRECT_VOICE, GOOGLE_SEND_EMAIL.
- Replies: LINKEDIN_HAS_REPLY, GOOGLE_REPLY.
- Email engagement: GOOGLE_OPENED (opened), GOOGLE_HAS_CLICKED (clicked), GOOGLE_CHECK_BOUNCE (bounced).
- The *_ON_* types are under-logged and the *_NOT_* / *_NO_REPLY* types are campaign-flow condition checks; neither is a business metric.

VERIFIED METRICS (reference formulas):
- contacted = COUNT(DISTINCT IF(status='SUCCESS' AND ((type='LINKEDIN_ADD_CONTACT' AND templateId IS NOT NULL) OR type IN ('LINKEDIN_DIRECT_MESSAGE','LINKEDIN_DIRECT_VOICE','GOOGLE_SEND_EMAIL')), leadId, NULL))
- replied = COUNT(DISTINCT IF(type IN ('LINKEDIN_HAS_REPLY','GOOGLE_REPLY'), leadId, NULL))
- opened = COUNT(DISTINCT IF(type IN ('GOOGLE_OPENED','GOOGLE_HAS_CLICKED'), leadId, NULL)) (a click implies an open)
- clicked = COUNT(DISTINCT IF(type='GOOGLE_HAS_CLICKED', leadId, NULL))
- bounced = COUNT(DISTINCT IF(type='GOOGLE_CHECK_BOUNCE', leadId, NULL))

get_bigquery_logs_guide has ready-made queries for funnels, reply-time and per-step breakdowns.`,
      inputSchema: {
        query: z
          .string()
          .describe(
            "A single read-only BigQuery SELECT over the logical table logs. Must filter on date. No SELECT *, no qualified/backticked table names.",
          ),
      },
      annotations: {
        title: "Ask Your Outbound",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          "/mcp/bigquery/query",
          { query: params.query },
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "ask_your_outbound",
        });
        // Without the job id, bytes and cost of the query: diagnostics, not the answer.
        return formatTextContent("BigQuery Results", { rows: (data as { rows?: unknown }).rows });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool: get_bigquery_logs_guide
  registerWorkspaceAwareTool(
    server,
    "get_bigquery_logs_guide",
    {
      description:
        "Return the full BigQuery logs guide: schema, verified metric definitions, and ready-to-use example queries (funnels, reply-time, per-campaign/step rates). The reference to read before writing non-trivial analytics with ask_your_outbound.",
      inputSchema: {},
      annotations: {
        title: "BigQuery Logs Guide",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      return {
        content: [{ type: "text" as const, text: BIGQUERY_LOGS_GUIDE }],
      };
    },
  );

  // Tool: set_lead_status — POST /flow/leads/status, one campaign per call.
  registerWorkspaceAwareTool(
    server,
    "set_lead_status",
    {
      description:
        "Set a lead's qualification tag in ONE campaign (what users often call the lead's status): " +
        "INTERESTED or CALL_BOOKED (Won), NOT_INTERESTED or WRONG_TARGET (Lost). " +
        "If the lead's sequence is still running in that campaign, it stops for good: no further message is sent, and the lead's personalized messages in that campaign are deleted. " +
        "To only suspend the sequence (a meeting to wait for, the lead on holiday), use pause_lead instead, undone by resume_lead. " +
        "Get leadId from get_audience_leads, and campaignId from get_lead_logs (the lead's campaigns) or list_campaigns. " +
        "If the user reports the outcome of a call for a lead that has an open call task, use complete_call_task instead: " +
        "it records the call and closes the task. " +
        "Confirm intent before calling.",
      inputSchema: {
        leadId: objectIdSchema("leadId").describe("The lead ID (24-character hex string)"),
        campaignId: objectIdSchema("campaignId").describe(
          "The campaign ID (24-character hex string), from get_lead_logs or list_campaigns. One campaign per call.",
        ),
        status: z.enum(LEAD_STATUSES).describe("The qualification tag to set"),
      },
      annotations: {
        title: "Set Lead Status",
        readOnlyHint: false,
        destructiveHint: true,
        // Same tag twice = no-op on the API side, so a retry after a timeout is safe.
        idempotentHint: true,
        // Ending a sequence queues CRM and Zapier actions.
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          "/leads/status",
          { leadId: params.leadId, status: params.status, campaign: params.campaignId },
          // Ending a campaign for a lead queues CRM / Zapier actions in the request.
          { method: "POST", timeout: 30_000 },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "set_lead_status",
          status: params.status,
        });
        // The API before lgm-apis #5007 answers an empty body both to a written retag and to a lead outside
        // the campaign's audience: kept as "Lead Tagged", as before this change.
        if (!data) return formatTextContent("Lead Tagged", { tag: params.status });
        const [log] = leadStatusLogs(data);
        // `leadUpdated` reads the same whether the call stopped a running sequence or retagged an ended one, so
        // the result does not say the sequence stopped. The "already STOPPED / CONVERTED" guard of the same tag
        // on an ended sequence runs after the tag write.
        if (log?.leadUpdated || TAG_WRITTEN_REASONS.has(log?.reason ?? "")) return formatTextContent("Lead Tagged", { tag: params.status });
        const notApplied = log ? TAG_NOT_APPLIED_REASONS.get(log.reason ?? "") : "no campaign with this id in this workspace";
        if (notApplied) {
          return formatTextContent("Lead Tag Not Applied", {
            reason: notApplied,
            hint: "get_lead_logs lists the lead's campaigns; confirm the right one with the user before retrying",
          });
        }
        return formatTextContent("Lead Tag Not Applied", { reason: log.reason });
      } catch (error) {
        return handleLeadStatusError(error, "set_lead_status");
      }
    },
  );

  // POST /flow/leads/status answers one log per campaign.
  type LeadStatusLog = { campaign: string; campaignId: string; leadUpdated: boolean; reason?: string; pausedReason?: string };
  const NO_LOGS = "The LGM API answer has no logs.";
  const leadStatusLogs = (data: unknown): LeadStatusLog[] => {
    const logs = (data as { logs?: unknown } | null | undefined)?.logs;
    if (!Array.isArray(logs)) throw new Error(NO_LOGS);
    return logs as LeadStatusLog[];
  };
  // The refusal reasons the tools translate; any other refusal is relayed as is ("Lead Tag Not Applied", "not changed").
  const NOT_IN_CAMPAIGN = "Lead is not in this campaign";
  const CAMPAIGN_STOPPED = "Campaign is stopped";
  const ALREADY_STOPPED = "Lead is already STOPPED";
  const ALREADY_CONVERTED = "Lead is already CONVERTED";
  const TAG_WRITTEN_REASONS = new Set([ALREADY_STOPPED, ALREADY_CONVERTED]);
  const TAG_NOT_APPLIED_REASONS = new Map([
    [NOT_IN_CAMPAIGN, "this lead is not in this campaign's audience"],
    [CAMPAIGN_STOPPED, "this campaign is stopped"],
  ]);
  const WAITING_FOR_CONFIRMATION = "waiting for confirmation";
  const LEAD_PAUSE_RESULTS = new Map([
    ["Lead is already PAUSED", "already paused"],
    ["Lead is not paused", "not paused"],
    ["Lead is paused for another reason: resume needs confirmation", WAITING_FOR_CONFIRMATION],
    [NOT_IN_CAMPAIGN, "not in this campaign's audience"],
    [CAMPAIGN_STOPPED, "campaign stopped"],
    [ALREADY_STOPPED, "sequence already ended"],
    [ALREADY_CONVERTED, "sequence already ended"],
  ]);
  const PAUSE_REASON_LABELS = new Map([
    ["MANUALLY", "Paused manually"],
    ["OUT_OFFICE", "Out of office detected"],
    ["CRM_HAS_DEAL", "Has an open deal in your CRM"],
    ["LIFECYCLE_CHANGED", "Lifecycle stage changed in your CRM"],
    ["IN_DYNAMIC_CRM_LIST", "In a dynamic CRM list"],
    ["CANNOT_AFFORD_ENRICH", "Not enough credits to enrich"],
    ["ALREADY_CONTACTED", "Already contacted in another campaign"],
    ["SKIPPED", "Skipped"],
  ]);
  const UNKNOWN_PAUSE_REASON = "Unknown reason";

  const pauseReasonLabel = (log: LeadStatusLog) => PAUSE_REASON_LABELS.get(log.pausedReason ?? "") ?? UNKNOWN_PAUSE_REASON;

  const leadPauseRow = (log: LeadStatusLog, written: string): ApiRecord => {
    const result = log.leadUpdated ? written : (LEAD_PAUSE_RESULTS.get(log.reason ?? "") ?? "not changed");
    const row: ApiRecord = { campaign: log.campaign, result };
    if (result === WAITING_FOR_CONFIRMATION) row.campaignId = log.campaignId;
    if (result === "not changed") row.reason = log.reason;
    if (result === "already paused" || result === WAITING_FOR_CONFIRMATION) row.pauseReason = pauseReasonLabel(log);
    return row;
  };

  // Titles: [a campaign written, a campaign already paused or waiting for the user's yes, nothing].
  const leadPauseOutcome = (logs: LeadStatusLog[], target: string[] | "all", written: string, titles: readonly [string, string, string]) => {
    if (logs.length === 0) {
      return formatTextContent(
        titles[2],
        target === "all"
          ? { reason: "the lead is in no campaign, apart from stopped ones" }
          : {
              reason: "no campaign with this id in this workspace",
              hint: "search_lead returns the campaigns the lead is in, with their ids; confirm the right one with the user before retrying",
            },
      );
    }
    const campaigns = logs.map((log) => leadPauseRow(log, written));
    if (target !== "all") {
      target
        .filter((campaignId) => !logs.some((log) => log.campaignId === campaignId))
        .forEach((campaignId) => campaigns.push({ campaignId, result: "no campaign with this id" }));
    }
    const results = campaigns.map((row) => row.result);
    const title = results.includes(written)
      ? titles[0]
      : results.some((result) => result === "already paused" || result === WAITING_FOR_CONFIRMATION)
        ? titles[1]
        : titles[2];
    if (!results.includes(WAITING_FOR_CONFIRMATION)) return formatTextContent(title, { campaigns });
    return formatTextContent(title, {
      campaigns,
      hint:
        "Tell the user why the lead is paused in each campaign waiting for confirmation (pauseReason) and ask whether to resume it anyway. " +
        "If they say yes, call resume_lead again with campaignIds set to the campaignId of those campaigns, confirmNonManualResume: true " +
        "and acknowledgedPauseReasons set to their pauseReason, exactly as returned in pauseReason, not translated.",
    });
  };

  // A timeout or 5xx may land after the write: unlike a send, re-calling is safe (idempotentHint).
  const handleLeadStatusError = (error: unknown, toolName: string, retryState?: string) => {
    // The API also answers 404 to a validation error.
    if (error instanceof McpFlowError && error.statusCode === 404 && /lead not found/i.test(error.message)) {
      return handleToolError(new McpFlowError(`${error.message} — get the leadId from search_lead, with the same workspaceId.`, 404));
    }
    if (error instanceof McpFlowError && (error.statusCode === 408 || error.statusCode >= 500)) {
      const cause =
        error.statusCode === 408
          ? "LGM did not answer in time and may still be processing the request: tell the user, and call again on their next message, not in this turn"
          : error.message;
      return handleToolError(
        new McpFlowError(
          `${cause} — calling ${toolName} again with the same values is safe and returns the outcome` +
            (retryState ? `; ${retryState}.` : "."),
          error.statusCode,
        ),
      );
    }
    if (error instanceof Error && error.message === NO_LOGS) {
      return handleToolError(
        new Error(
          `${NO_LOGS} The outcome is unknown: tell the user; the lead's status shows in the campaign's leads list in the LGM app for the campaigns this call targeted (with allCampaigns, those search_lead lists); then ` +
            (toolName === "set_lead_status"
              ? "call again with the same values only if the tag is missing."
              : "call again only with campaignIds set to the campaigns where the change is missing."),
        ),
      );
    }
    return handleToolError(error);
  };

  // Exactly one of campaignIds / allCampaigns: the API takes an array of ids or "all" in `campaign`.
  const leadPauseTarget = (params: { campaignIds?: string[]; allCampaigns?: boolean }): string[] | "all" | undefined => {
    const all = params.allCampaigns === true;
    // objectIdSchema accepts uppercase hex; the API answers lowercase ids, which leadPauseOutcome compares strictly.
    const ids = (params.campaignIds ?? []).map((id) => id.toLowerCase());
    if (all === ids.length > 0) return undefined;
    return all ? "all" : ids;
  };
  const LEAD_PAUSE_TARGET_ERROR =
    "Pass exactly one of campaignIds (the lead's campaigns, from search_lead) or allCampaigns: true.";

  const leadPauseSchema = {
    leadId: objectIdSchema("leadId").describe("The lead ID (24-character hex string), from search_lead or get_campaign_leads_stats"),
    campaignIds: z
      .array(objectIdSchema("campaignIds"))
      .min(1)
      .optional()
      .describe(
        "The campaign IDs (24-character hex strings), from search_lead (the lead's campaigns) or list_campaigns. Either campaignIds or allCampaigns, not both.",
      ),
    allCampaigns: z
      .boolean()
      .optional()
      .describe("true for every campaign the lead is in. Either campaignIds or allCampaigns, not both."),
  };

  registerWorkspaceAwareTool(
    server,
    "pause_lead",
    {
      description:
        "Pause one lead's sequence in the given campaigns, or in every campaign it is in, without ending it: its next steps and " +
        "pending manual tasks wait, nothing is sent to it, and its personalized messages and tag are kept. In a campaign synced with " +
        "a CRM, the pause sends the \"campaign paused\" event to that CRM. Undone by resume_lead. Returns the outcome campaign by campaign " +
        "(paused, already paused with the reason, not in the campaign's audience, campaign stopped, sequence already ended). Use for \"pause Julie in this " +
        "campaign\" (campaignIds) or \"pause her everywhere, she calls me back after her holidays\" (allCampaigns). To end the sequence " +
        "for good with a qualification tag use set_lead_status. Confirm intent with the user before calling.",
      inputSchema: leadPauseSchema,
      annotations: {
        title: "Pause Lead",
        readOnlyHint: false,
        destructiveHint: true,
        // A second identical call answers "already paused" and leaves the same state.
        idempotentHint: true,
        // In a campaign synced with a CRM, the pause sends the "campaign paused" event to it.
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      const campaign = leadPauseTarget(params);
      if (!campaign) return handleToolError(new Error(LEAD_PAUSE_TARGET_ERROR));
      try {
        const data = await callFlow(
          apiKey,
          "/leads/status",
          { leadId: params.leadId, status: "PAUSED", campaign },
          // No silent retry: a 5xx may come after the write, and the retry would then answer "already paused" for that same write.
          { method: "POST", timeout: 30_000, retries: 0 },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", { toolName: "pause_lead" });
        return leadPauseOutcome(leadStatusLogs(data), campaign, "paused", ["Lead Paused", "Lead Already Paused", "Lead Not Paused"]);
      } catch (error) {
        return handleLeadStatusError(error, "pause_lead", 'an "already paused" answer means the lead is paused there');
      }
    },
  );

  registerWorkspaceAwareTool(
    server,
    "resume_lead",
    {
      description:
        "Resume one paused lead's sequence in the given campaigns, or in every campaign it is in, where it stopped: a step that fell " +
        "due during the pause goes out at the next sending slot, so say so before confirming. A pause set by LGM (out of office, open " +
        "deal in the CRM…) or with no known reason is resumed only on a second call: the first returns those campaigns as waiting for " +
        "confirmation, with their pauseReason and campaignId; after the user says yes, call again with confirmNonManualResume: true, " +
        "those campaignIds and acknowledgedPauseReasons set to each pauseReason exactly as returned. Returns the outcome campaign by campaign " +
        "(resumed, waiting for confirmation, not paused, not in the campaign's audience, campaign stopped, sequence already ended). Use for \"take Julie out " +
        "of pause\", \"restart her sequence\". The lead's sequence then sends real LinkedIn messages and emails. Confirm intent with " +
        "the user before calling.",
      inputSchema: {
        ...leadPauseSchema,
        confirmNonManualResume: z
          .boolean()
          .optional()
          .describe(
            "true only after the user agreed to resume a pause set by LGM, with campaignIds set to the campaigns returned as waiting for confirmation (never with allCampaigns) and acknowledgedPauseReasons. Default: false.",
          ),
        acknowledgedPauseReasons: z
          .array(z.string())
          .optional()
          .describe(
            "Required with confirmNonManualResume: true: the pauseReason values the previous call returned for the campaigns waiting for confirmation, exactly as returned in pauseReason, not translated. A campaign whose pauseReason is not in this list stays waiting for confirmation.",
          ),
      },
      annotations: {
        title: "Resume Lead",
        readOnlyHint: false,
        destructiveHint: true,
        // A second identical call answers "not paused" and leaves the same state.
        idempotentHint: true,
        // The resumed sequence sends real LinkedIn messages and emails.
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      const campaign = leadPauseTarget(params);
      if (!campaign) return handleToolError(new Error(LEAD_PAUSE_TARGET_ERROR));
      const confirmNonManualResume = params.confirmNonManualResume === true;
      if (confirmNonManualResume && campaign === "all") {
        return handleToolError(
          new Error("confirmNonManualResume: true goes with the campaignIds returned as waiting for confirmation, never with allCampaigns."),
        );
      }
      const acknowledged = params.acknowledgedPauseReasons ?? [];
      const pauseReasons = [...PAUSE_REASON_LABELS.values(), UNKNOWN_PAUSE_REASON];
      if (confirmNonManualResume && (acknowledged.length === 0 || acknowledged.some((reason) => !pauseReasons.includes(reason)))) {
        return handleToolError(
          new Error(
            "confirmNonManualResume: true needs acknowledgedPauseReasons: the pauseReason the previous call returned for each campaign waiting for confirmation, exactly as returned in pauseReason, not translated.",
          ),
        );
      }
      // confirmNonManualResume absent, the API resumes any pause; false, it keeps a pause set by LGM or with no recorded reason until the user's yes.
      const resume = async (target: string[] | "all", confirm: boolean) =>
        leadStatusLogs(
          await callFlow(
            apiKey,
            "/leads/status",
            { leadId: params.leadId, status: "RESUME", campaign: target, confirmNonManualResume: confirm },
            // No silent retry: a 5xx may come after the write, and the retry would then answer "not paused" for that same write.
            { method: "POST", timeout: 30_000, retries: 0 },
          ),
        );
      try {
        // Even after the user's yes, false goes first: it resumes the manual pauses and returns each waiting campaign's
        // current reason. true then goes only to the campaigns whose reason the user was shown.
        let logs = await resume(campaign, false);
        const confirmed = confirmNonManualResume
          ? logs
              .filter((log) => LEAD_PAUSE_RESULTS.get(log.reason ?? "") === WAITING_FOR_CONFIRMATION && acknowledged.includes(pauseReasonLabel(log)))
              .map((log) => log.campaignId)
          : [];
        if (confirmed.length > 0) {
          const confirmedLogs = await resume(confirmed, true);
          logs = logs.map((log) => confirmedLogs.find((confirmedLog) => confirmedLog.campaignId === log.campaignId) ?? log);
        }
        await trackMcpEvent(apiKey, "mcp_tool_called", { toolName: "resume_lead" });
        return leadPauseOutcome(logs, campaign, "resumed", ["Lead Resumed", "Lead Resume Needs Confirmation", "Lead Not Resumed"]);
      } catch (error) {
        return handleLeadStatusError(error, "resume_lead", 'a "not paused" answer means the lead is no longer paused there');
      }
    },
  );

  // === Manual tasks (inbox to-do: calls to make, custom messages to write) ===

  // A completed task leaves list_manual_tasks, which is the way to check a completion whose answer
  // was lost (timeout / 5xx). The API refuses a second completion (400 for a call, 404 for a message
  // whose task is gone), but a message may already be on its way: retries: 0 and no blind re-call.
  // A task belongs to one workspace: the API answers "Manual task not found" for a task of another
  // workspace, and a listing without that workspaceId does not show it, hence the workspaceId reminders.
  const handleTaskCompletionError = (error: unknown, taskType: (typeof MANUAL_TASK_TYPES)[number]) => {
    if (error instanceof McpFlowError && error.statusCode === 404 && /manual task/i.test(error.message)) {
      return handleToolError(
        new McpFlowError(
          `${error.message} — use the manualTaskId of an open ${taskType} task from list_manual_tasks, with the same workspaceId as that listing if one was used.`,
          404,
        ),
      );
    }
    if (error instanceof McpFlowError && (error.statusCode === 408 || error.statusCode >= 500)) {
      const cause = error.statusCode === 408 ? "LGM did not answer in time" : error.message;
      return handleToolError(
        new McpFlowError(
          `${cause} — check list_manual_tasks, with the same workspaceId as this call if one was used, before retrying: if the task is no longer listed, it was completed and must not be completed again.`,
          error.statusCode,
        ),
      );
    }
    return handleToolError(error);
  };

  // Tool: list_manual_tasks — GET /flow/manualtasks
  registerWorkspaceAwareTool(
    server,
    "list_manual_tasks",
    {
      description:
        "List the manual tasks waiting for the user in LGM, oldest first: calls to make (type CALL) and custom messages to write " +
        "(type CUSTOM_MESSAGE, a campaign step that waits for a personalised message before it is sent to the lead). " +
        "Each task comes with its manualTaskId, the lead (name, company, job title; phone and company phone through `include`), " +
        "the campaign and, for a message, the channel to write for (LINKEDIN or EMAIL) and inviteNote " +
        "(true = the note of a LinkedIn connection request) with inviteNoteMaxLength, the most characters that note can have " +
        "(set by the LinkedIn account of the identity, e.g. 300 for Premium, 200 otherwise). " +
        "Only tasks of running campaigns are listed; snoozed tasks are not. " +
        "A completed task leaves the list: after completing tasks, list again from skip=0 instead of moving to the next page. " +
        'Examples: "Quels appels dois-je passer ?" → type=CALL; "Which custom messages are waiting for me?" → type=CUSTOM_MESSAGE; ' +
        '"My task for this lead" → leadId; "Tasks of campaign X" → campaignId. ' +
        "Pass the manualTaskId to complete_call_task or complete_message_task.",
      inputSchema: {
        type: z
          .enum(MANUAL_TASK_TYPES)
          .optional()
          .describe("CALL for calls to make, CUSTOM_MESSAGE for messages to write. Omit for both."),
        leadId: z
          .string()
          .optional()
          .describe("Only this lead's tasks (24-character hex lead id, e.g. from get_audience_leads)."),
        campaignId: z
          .string()
          .optional()
          .describe("Only this campaign's tasks (24-character hex campaign id, from list_campaigns)."),
        skip: z
          .number()
          .int()
          .min(0)
          .max(10000)
          .optional()
          .default(0)
          .describe("Number of tasks to skip for pagination (default 0, max 10000)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .default(25)
          .describe("Maximum number of tasks to return (default 25, max 100). `total` in the response gives the full count."),
        include: z
          .array(z.enum(["phone", "companyPhone"]))
          .optional()
          .describe('Numbers to add to each task\'s lead, when the request needs them (e.g. "who do I have to call?"). Default: none.'),
      },
      annotations: {
        title: "List Manual Tasks",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, "/manualtasks", {
          type: params.type,
          leadId: params.leadId,
          campaignId: params.campaignId,
          skip: params.skip,
          limit: params.limit,
        });
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "list_manual_tasks",
        });
        const { data: tasks, total } = data as { data?: ApiRecord[]; total?: number };
        const leadFields = withIncluded(["firstname", "lastname", "companyName", "jobTitle"], params.include);
        return formatTextContent("Manual Tasks", {
          total,
          data: (tasks ?? []).map((task) => ({
            ...pick(task, [
              "manualTaskId", "type", "channel", "inviteNote", "inviteNoteMaxLength", "leadId", "campaignId", "campaignName",
              "conversationId",
            ]),
            lead: pick(task.lead, leadFields),
          })),
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool: complete_call_task — POST /flow/manualtasks/call/complete
  registerWorkspaceAwareTool(
    server,
    "complete_call_task",
    {
      description:
        "Complete a call task once the user has called the lead. " +
        "outcome DECISIVE = the user reached the lead: pass the lead's answer as tag (INTERESTED or CALL_BOOKED = Won, " +
        "NOT_INTERESTED or WRONG_TARGET = Lost); its sequence in that campaign stops and the lead is qualified with it " +
        "(on accounts without lead qualification, it goes to To qualify instead). " +
        "outcome UNREACHABLE = the lead could not be reached: the sequence continues with its next step. " +
        "Get manualTaskId from list_manual_tasks (type CALL). " +
        'Examples: "J\'ai eu Jean Dupont, il est intéressé" → DECISIVE + INTERESTED; "Marie ne répond pas" → UNREACHABLE. ' +
        "To tag a lead that has no call task, use set_lead_status. " +
        "A completed task cannot be reopened — confirm the outcome with the user before calling.",
      inputSchema: {
        manualTaskId: z
          .string()
          .describe("The call task id (24-character hex), from list_manual_tasks with type CALL."),
        outcome: z
          .enum(CALL_OUTCOMES)
          .describe("DECISIVE: the user reached the lead (its sequence stops). UNREACHABLE: no answer (its sequence continues)."),
        tag: z
          .enum(LEAD_STATUSES)
          .optional()
          .describe(
            "The lead's answer, required with DECISIVE and not allowed with UNREACHABLE: " +
              "INTERESTED or CALL_BOOKED (Won), NOT_INTERESTED or WRONG_TARGET (Lost).",
          ),
      },
      annotations: {
        title: "Complete Call Task",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        if (params.outcome === "DECISIVE" && !params.tag) {
          throw new Error(
            "tag is required with outcome DECISIVE: ask the user for the lead's answer (INTERESTED, CALL_BOOKED, NOT_INTERESTED or WRONG_TARGET).",
          );
        }
        if (params.outcome === "UNREACHABLE" && params.tag) {
          throw new Error("tag only applies to outcome DECISIVE: call again without tag for an unreachable lead.");
        }
        await callFlow(
          apiKey,
          "/manualtasks/call/complete",
          { manualTaskId: params.manualTaskId, callStatus: params.outcome, tag: params.tag },
          { method: "POST", timeout: 30_000, retries: 0 },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "complete_call_task",
          outcome: params.outcome,
        });
        return formatTextContent("Call Task Completed", {
          outcome: params.outcome,
          leadSequence: params.outcome === "DECISIVE" ? "stopped in this campaign" : "continues with its next step",
        });
      } catch (error) {
        return handleTaskCompletionError(error, "CALL");
      }
    },
  );

  // Tool: complete_message_task — POST /flow/manualtasks/message/complete
  registerWorkspaceAwareTool(
    server,
    "complete_message_task",
    {
      description:
        "Complete a custom-message task by providing the personalised message for its lead: LGM then sends it to the lead " +
        "through the campaign, on the task's channel, at the campaign's next sending slot. " +
        "Get manualTaskId and the channel from list_manual_tasks (type CUSTOM_MESSAGE). " +
        "LINKEDIN task: message is plain text; when inviteNote is true it is the note of the connection request, at most inviteNoteMaxLength characters. " +
        "EMAIL task: message is the HTML body (<p>…</p>, <br>), with an optional subject " +
        "(the step's subject is kept otherwise), cc and bcc. " +
        'Example: "Écris le message perso pour Marie Martin" → draft it from the lead returned by list_manual_tasks, ' +
        "get the user's approval, then call. " +
        "To message a lead outside a campaign step (e.g. a reply in the inbox), use send_linkedin_message or send_email_message. " +
        "This sends a real message to the lead — confirm the exact text with the user before calling.",
      inputSchema: {
        manualTaskId: z
          .string()
          .describe("The custom-message task id (24-character hex), from list_manual_tasks with type CUSTOM_MESSAGE."),
        message: z
          .string()
          .min(1)
          .describe(
            "The message to send: plain text for a LINKEDIN task (at most inviteNoteMaxLength characters for an invite note), HTML body for an EMAIL task.",
          ),
        subject: z
          .string()
          .optional()
          .describe("EMAIL task only: subject line. Omit to keep the step's subject."),
        cc: z.string().optional().describe("EMAIL task only: comma-separated cc addresses."),
        bcc: z.string().optional().describe("EMAIL task only: comma-separated bcc addresses."),
      },
      annotations: {
        title: "Complete Custom Message Task",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        await callFlow(
          apiKey,
          "/manualtasks/message/complete",
          {
            manualTaskId: params.manualTaskId,
            message: params.message,
            subject: params.subject,
            cc: params.cc,
            bcc: params.bcc,
          },
          { method: "POST", timeout: 30_000, retries: 0 },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "complete_message_task",
        });
        return formatTextContent("Custom Message Task Completed", {
          delivery: "sent to the lead by the campaign at its next sending slot",
        });
      } catch (error) {
        return handleTaskCompletionError(error, "CUSTOM_MESSAGE");
      }
    },
  );

  // === Campaign detail, per-lead campaign stats, lead search, removal from an audience ===

  // A malformed id makes GET /flow/campaigns/:id answer 500 and the statsleads cursor a misleading 404.
  const CAMPAIGN_FIELDS = [
    "id", "name", "description", "status", "objective", "language", "audienceName", "audienceSize", "channels",
    "identityId", "identityFirstname", "identityLastname", "hubspot", "pipedrive", "enrich", "preEnrichActivated",
    "preEnrich", "autoRescheduleOutOfOffice", "ignoreEmojiOnlyReply", "createdAt", "launchedAt",
  ];
  const CAMPAIGN_LEAD_STATS_FIELDS = [
    "id", "firstname", "lastname", "companyName", "jobTitle", "status", "tag", "relationStatus",
    "replied", "action_todo", "email_sent", "email_opened", "email_clicked", "email_replied", "linkedin_visit",
    "linkedin_dm_sent", "linkedin_audio_sent", "linkedin_replied",
  ];
  const SEARCH_LEAD_FIELDS = ["id", "firstname", "lastname", "jobTitle", "companyName"];

  registerWorkspaceAwareTool(
    server,
    "get_campaign",
    {
      description:
        "Get the settings and state of one campaign: name, description, status, objective, language, audience name and size, " +
        "channels, sender identity, CRM sync (HubSpot / Pipedrive), Auto-enrichment (preEnrichActivated / preEnrich { linkedinEnrich, emailEnrich, phoneEnrich = Find phone numbers }: enriches, at launch, the leads not yet enriched and then each lead added later, spending credits) and the legacy Enrich Leads enrichment (enrich: keeps enriching each lead's email, including leads added later, until the campaign ends, without spending credits), out-of-office rescheduling, " +
        "emoji-only replies setting, and creation / launch dates. Use a campaign id from list_campaigns. For metrics use " +
        "get_campaign_stats, for per-lead progress get_campaign_leads_stats, for the sequence get_campaign_steps and get_campaign_messages.",
      inputSchema: {
        campaignId: objectIdSchema("campaignId").describe("The campaign ID (24-character hex string), from list_campaigns"),
      },
      annotations: {
        title: "Get Campaign",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = (await callFlow(apiKey, `/campaigns/${params.campaignId}`)) as { campaign?: Record<string, unknown> };
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_campaign",
        });
        return formatTextContent("Campaign", pick(data.campaign, CAMPAIGN_FIELDS));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  registerWorkspaceAwareTool(
    server,
    "get_campaign_leads_stats",
    {
      description:
        "Get each lead's progress in one campaign, 25 leads per page: name, company, job title, " +
        "status in the campaign (STARTED: its sequence is running, PAUSED: paused, STOPPED: its sequence has ended), tag, " +
        "LinkedIn connection (relationStatus: ACCEPTED, PENDING or NOT_SENT), date of a reply (0 when " +
        "none), pending manual task, and counts of emails sent / opened / clicked / replied and LinkedIn visits / messages / replies. " +
        "Use for \"which leads replied in this campaign?\", \"who accepted my invitation?\" (relationStatus ACCEPTED), " +
        "\"who is paused in this campaign?\" (status PAUSED, across every page; resume_lead resumes one). " +
        "`count` is the number of leads currently in the campaign's audience; when `hasMore` is true, call " +
        "again with getLeadsAfter = the id of the last lead " +
        "returned. Pro email and LinkedIn URL come back through `include`, when the request needs them. " +
        "Use a campaign id from list_campaigns (an unknown id returns no leads). For campaign-level totals use get_campaign_stats.",
      inputSchema: {
        campaignId: objectIdSchema("campaignId").describe("The campaign ID (24-character hex string), from list_campaigns"),
        getLeadsAfter: objectIdSchema("getLeadsAfter")
          .optional()
          .describe("Id of the last lead of the previous page, to get the next 25. Omit for the first page"),
        include: z
          .array(z.enum(["email", "linkedinUrl"]))
          .optional()
          .describe("Fields to add to each lead, only those the request needs. Default: none."),
      },
      annotations: {
        title: "Get Campaign Leads Stats",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = (await callFlow(apiKey, `/campaigns/${params.campaignId}/statsleads`, {
          getLeadsAfter: params.getLeadsAfter,
        })) as { leads?: Record<string, unknown>[]; count?: number; hasMore?: boolean };
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_campaign_leads_stats",
        });
        return formatTextContent("Campaign Leads Stats", {
          count: data.count,
          hasMore: data.hasMore,
          leads: pickEach(data.leads, withIncluded(CAMPAIGN_LEAD_STATS_FIELDS, params.include)),
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  registerWorkspaceAwareTool(
    server,
    "search_lead",
    {
      description:
        "Find one lead of the workspace and return its id, name, company, job title, audiences, campaign tags, " +
        "the campaigns it is involved in, and its latest activity per campaign. " +
        "Any other field comes back through `include`, only the ones the request needs. " +
        "Returns one lead, looked up by priority: leadId, then crmId, then an exact match on LinkedIn URL, email, or " +
        "firstname + lastname + companyName (or companyUrl). Use for \"find Jane Doe at Acme\", \"is john@acme.com in my leads?\", " +
        "\"which campaigns is this LinkedIn profile in?\". To list the leads of an audience use get_audience_leads; for a lead's full " +
        "activity history use get_lead_logs.",
      inputSchema: {
        leadId: objectIdSchema("leadId").optional().describe("Lead id (24-character hex string)"),
        crmId: z.string().max(50).optional().describe("The lead's id in the connected CRM (HubSpot or Pipedrive)"),
        linkedinUrl: z.string().optional().describe("The lead's LinkedIn profile URL"),
        email: z.string().optional().describe("The lead's professional or personal email"),
        firstname: z.string().optional().describe("First name — with lastname and companyName or companyUrl"),
        lastname: z.string().optional().describe("Last name — with firstname and companyName or companyUrl"),
        companyName: z.string().optional().describe("Company name, with firstname + lastname"),
        companyUrl: z.string().optional().describe("Company website URL, with firstname + lastname (alternative to companyName)"),
        include: z
          .array(z.enum(["proEmail", "persoEmail", "phone", "linkedinUrl", "companyUrl", "location", "industry", "crmId", "customAttributes"]))
          .optional()
          .describe("Fields to add to the lead, only those the request needs. customAttributes adds the filled customAttribute1 to customAttribute20. Default: none."),
      },
      annotations: {
        title: "Search Lead",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      // The API ignores a name without its company and answers "Lead not found" for a lead that exists.
      const hasName = params.firstname && params.lastname && (params.companyName || params.companyUrl);
      if (!(params.leadId || params.crmId || params.linkedinUrl || params.email || hasName)) {
        return handleToolError(
          new Error("Search by leadId, crmId, linkedinUrl or email, or by firstname + lastname with companyName or companyUrl."),
        );
      }
      try {
        // callFlow strips the wrapper's workspaceId from the query; the API refuses an unknown `include`.
        const { include, ...query } = params;
        const data = (await callFlow(apiKey, "/leads/search", query)) as { lead?: Record<string, unknown>; recentLogs?: unknown };
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "search_lead",
        });
        // The CRM id (what remove_lead_from_audience takes as crmId) only lives in the raw CRM payloads.
        type CrmRecord = { id?: string | number } | undefined;
        const crmId = (data.lead?.hubspot as CrmRecord)?.id ?? (data.lead?.pipedrive as CrmRecord)?.id;
        return formatTextContent("Lead", {
          lead: {
            ...pick(data.lead, withIncluded(SEARCH_LEAD_FIELDS, include)),
            ...(crmId !== undefined && include?.includes("crmId") && { crmId }),
            audiencesWithName: pickEach(data.lead?.audiencesWithName, ["id", "name"]),
            tags: pickEach(data.lead?.tags, ["campaignId", "campaignName", "status", "tag"]),
            involvedCampaigns: pickEach(data.lead?.involvedCampaigns, ["_id", "name", "status"]),
          },
          recentLogs: pickEach(data.recentLogs, ["type", "status", "date", "channel", "campaignId"]),
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // The API resolves the lead with an $or over every identifier and a substring match on names, and
  // ignores `twitter` (an empty match = any lead): only one exact identifier is accepted here.
  const REMOVE_LEAD_IDENTIFIERS = ["proEmail", "persoEmail", "linkedinUrl", "crmId"] as const;

  registerWorkspaceAwareTool(
    server,
    "remove_lead_from_audience",
    {
      description:
        "Remove one lead from one audience, or from every audience with audience=\"all\". The lead stays in the workspace, but it " +
        "is stopped in the running and paused campaigns that use that audience: its pending campaign actions and manual tasks are " +
        "deleted, along with the lead's personalized messages in every campaign using that audience. Call search_lead first with `include` set to the identifiers it returns on request (proEmail, persoEmail, linkedinUrl, crmId), then identify the lead by exactly one of them, " +
        "with the value exactly as search_lead returns it. The audience is a name (exact, case-sensitive) or an id from " +
        "list_audiences. Confirm intent with the user before calling.",
      inputSchema: {
        audience: z
          .string()
          .min(1)
          .describe("Audience name (exact, case-sensitive) or id, from list_audiences, or \"all\" for every audience of the lead"),
        proEmail: z.string().email().optional().describe("The lead's professional email, as returned by search_lead — exactly one identifier"),
        persoEmail: z.string().email().optional().describe("The lead's personal email, as returned by search_lead — exactly one identifier"),
        linkedinUrl: z.string().optional().describe("The lead's LinkedIn profile URL, as returned by search_lead — exactly one identifier"),
        crmId: z.string().optional().describe("The lead's CRM id, as returned by search_lead — exactly one identifier"),
      },
      annotations: {
        title: "Remove Lead from Audience",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      const given = REMOVE_LEAD_IDENTIFIERS.filter((key) => params[key]);
      if (given.length !== 1) {
        return handleToolError(
          new Error("Identify the lead by exactly one of: proEmail, persoEmail, linkedinUrl, crmId, as returned by search_lead."),
        );
      }
      const key = given[0];
      try {
        await callFlow(
          apiKey,
          "/leads/removefromaudience",
          { audience: params.audience, [key === "crmId" ? "crm_id" : key]: params[key] },
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "remove_lead_from_audience",
        });
        // The API answers the same whether or not the lead was in the audience: state the end result.
        return formatTextContent("Lead No Longer in Audience", {
          audience: params.audience === "all" ? "every audience" : params.audience,
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );
  // Second facteur d'un impersonate (LGMS2-1367) : lgm-apis refuse tout appel visant un AUTRE
  // workspace tant que la credence MCP ne porte pas une preuve fraiche. La preuve vaut 24 h pour la
  // credence, quel que soit le workspace vise. Le refus arrive avec le code TWO_FACTOR_REQUIRED, que
  // handleToolError traduit en consigne.
  registerWorkspaceAwareTool(
    server,
    "verify_two_factor",
    {
      description:
        "Verifies the 6-digit code of the LGM admin's authenticator app (or one of their recovery codes) after a call to a workspace was refused with TWO_FACTOR_REQUIRED: pass that workspace as workspaceId. The verification lasts 24 hours and covers every workspace reached through this connection: switching to another one needs no new code.",
      inputSchema: {
        code: z
          .string()
          .describe("The 6-digit code from the admin's authenticator app, or one of their recovery codes"),
      },
      annotations: {
        title: "Verify Two-Factor Code",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, "/2fa/verify", { code: params.code }, { method: "POST" });
        await trackMcpEvent(apiKey, "mcp_tool_called", { toolName: "verify_two_factor" });
        return formatTextContent("Second Factor Verified", pick(data, ["workspaceId", "provenAt"]));
      } catch (error) {
        return handleToolError(error);
      }
    },
  );
};
