/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z, ZodRawShape } from "zod";
import { callFlow, FlowErrorDetail, LGM_API_UNAVAILABLE, McpFlowError, TIMEOUT_MS } from "./callFlow";
import { trackMcpEvent } from "./tracking";
import { getApiKey, requestContext } from "./requestContext";
import { BIGQUERY_LOGS_GUIDE } from "./bigqueryGuide";
import { identifiersToApi, keyFromApi, rowsFromApi, toApi } from "./vocabulary";
import {
  CAMPAIGN_LANGUAGES,
  NO_CUSTOM_CAMPAIGN_RULE,
  customEndingSchema,
  SEQUENCE_ENDINGS,
  SEQUENCE_GRAPH_ERROR_HINTS,
  SEQUENCE_GRAPH_GUIDE,
  sequenceGraphSchema,
} from "./sequenceGraphContract";

// The reads that answer "is this draft ready to launch?", in the server instructions and in list_campaigns / get_campaign:
// one text, so the three stay the same as the model reads them.
export const LAUNCH_READINESS_READS =
  "get_campaign_steps for the steps still without content, get_campaign_sequence for the call steps, the connection requests " +
  "declared with a note, the period of the Like post steps, the Start link and the sender email addresses (senderEmailAddressIds), " +
  "with list_identity_email_addresses for whether they are connected, and list_identities for the identity's connection and, when " +
  "a connection request carries a note, its account type";

// ponytail: the 4 qualification tags the ticket asks for. POST /flow/leads/status accepts ~20 more
// (lifecycle, internal tags), not exposed here.
const LEAD_STATUSES = ["INTERESTED", "NOT_INTERESTED", "WRONG_TARGET", "CALL_BOOKED"] as const;

// The two manual task types that /flow can complete (call / custom message). Connection request notes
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

export const resolveApiKey = (extra: { authInfo?: { token?: string } }): string => {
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
export const TOOL_META = { securitySchemes: [{ type: "oauth2", scopes: ["openid", "email", "offline_access"] }] };

// `refusesOldNames`: an argument still named in the API's words (`linkedinUrl`) is refused with its new name rather
// than dropped, which would make the call without it. Any other unknown argument is dropped, as by default.
const registerWorkspaceAwareTool = <InputArgs extends ZodRawShape>(
  server: McpServer,
  name: string,
  {
    refusesOldNames,
    ...config
  }: { description?: string; title?: string; annotations?: ToolAnnotations; inputSchema: InputArgs; refusesOldNames?: boolean },
  handler: ToolCallback<InputArgs>,
): void => {
  const mergedSchema = { ...config.inputSchema, ...workspaceIdSchema };
  const knownKeys = new Set(Object.keys(mergedSchema));
  const inputSchema = refusesOldNames
    ? z
        .object(mergedSchema)
        .loose()
        .superRefine((args, ctx) => {
          for (const key of Object.keys(args)) {
            const renamed = keyFromApi(key);
            if (!knownKeys.has(key) && renamed !== key && knownKeys.has(renamed)) {
              ctx.addIssue({ code: "custom", message: `Unknown argument: use ${renamed}` });
            }
          }
        })
    : mergedSchema;
  const wrappedHandler = (looseArgs: Record<string, unknown>, extra: unknown): unknown => {
    // A loose schema lets the unknown arguments through to its check: the handler gets only its own, as by default.
    const args = Object.fromEntries(Object.entries(looseArgs).filter(([key]) => knownKeys.has(key)));
    const store = requestContext.getStore();
    const workspaceId = typeof args.workspaceId === "string" && args.workspaceId.length > 0 ? args.workspaceId : undefined;
    return requestContext.run({ ...store, workspaceId }, () =>
      (handler as (a: unknown, e: unknown) => unknown)(args, extra),
    );
  };
  server.registerTool(name, { ...config, _meta: TOOL_META, inputSchema }, wrappedHandler as never);
};

const formatTextContent = (
  title: string,
  data: unknown,
  note?: string,
): { content: Array<{ type: "text"; text: string }> } => {
  return {
    content: [
      {
        type: "text" as const,
        text: `## ${title}\n\n${note ? `${note}\n\n` : ""}${JSON.stringify(data, null, 2)}`,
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
// What an enrichment found — not the vendor that found it, nor the network's internal ids.
const enrichOutcome = (data: unknown): ApiRecord => {
  const outcome = pick(data, ["enrichRequestId", "status", "email", "emailStatus", "phone"]);
  const profile = (data as { professionalSocialNetworkProfile?: unknown } | null)?.professionalSocialNetworkProfile;
  return profile
    ? {
        ...outcome,
        professionalSocialNetworkProfile: pick(profile, [
          "firstname", "lastname", "jobTitle", "companyName", "companyUrl", "industry", "location", "shortBio", "relationsCount",
        ]),
      }
    : outcome;
};
// lgm-apis writes "Message sent to lead by <the sender's email>" in the label of a log. Global, and
// stopped at a separator (, ; |): a cell of ask_your_outbound can join several labels (STRING_AGG).
export const SENDER_EMAIL_IN_LABEL = / by [^\s,;|@]+@[^\s,;|]+/g;
const withoutSenderEmail = (log: ApiRecord): ApiRecord =>
  typeof log.message === "string" ? { ...log, message: log.message.replace(SENDER_EMAIL_IN_LABEL, "") } : log;
// Same label anywhere in the rows of ask_your_outbound, whatever the column name, down to the arrays and
// structs a query builds (ARRAY_AGG, STRUCT).
const withoutSenderEmailInCells = (value: unknown): unknown => {
  if (typeof value === "string") return value.replace(SENDER_EMAIL_IN_LABEL, "");
  if (Array.isArray(value)) return value.map(withoutSenderEmailInCells);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, cell]) => [key, withoutSenderEmailInCells(cell)]));
  }
  return value;
};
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
// omits the param entirely. A list of API values is translated before the join
// (toApi under its key), as lastMessageType is: callFlow cannot see into the string.
const csv = (v?: string[]): string | undefined =>
  v && v.length ? v.join(",") : undefined;

// Omitted optional params stay out of the body, so the API applies its own defaults.
const withoutUndefined = (object: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

// Refus de second facteur (LGMS2-1367) : lgm-apis les envoie dans `errors[]` avec un code, pour
// qu'on reagisse sans parser le message. Ils peuvent tomber sur N'IMPORTE quel tool, puisque le
// refus vient du middleware d'auth et non d'un controller — d'ou leur place ici et non dans les
// hints par tool. Le connecteur ne demande jamais de code (regle 4.2(b) de l'annuaire ChatGPT) : dans les
// deux cas, l'assistant relaie le refus et s'arrete. Quand lgm-apis joint `verifyUrl` (page LGM ou
// l'admin prouve son second facteur, LAGM-17361), l'assistant donne ce lien a la place.
const TWO_FACTOR_GUIDANCE: Record<string, string> = {
  TWO_FACTOR_REQUIRED:
    "Do NOT ask for a code: this workspace is reached on behalf of an LGM admin and needs a second-factor proof, which this connection does not collect. Open the workspace from the LGM app instead, and stop.",
  TWO_FACTOR_NOT_ENROLLED:
    "Do NOT ask for a code: the account has no second factor yet, so none exists. Relay the instruction above and stop.",
};

const twoFactorGuidance = (error: unknown): string | undefined => {
  if (!(error instanceof McpFlowError)) return undefined;
  const detail = error.details.find((candidate) => TWO_FACTOR_GUIDANCE[candidate.code]);
  if (!detail) return undefined;
  const verifyUrl = typeof detail.verifyUrl === "string" && detail.verifyUrl.startsWith("https://") ? detail.verifyUrl : undefined;
  const guidance = verifyUrl
    ? `Do NOT ask for a code: give the user this La Growth Machine link to confirm their second factor, ${verifyUrl} , then retry the request once they say it is done.`
    : TWO_FACTOR_GUIDANCE[detail.code];
  return `${detail.message} — ${guidance}`;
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
      "The lead's version of the message body, in LGM newHtml format (same rules as edit_campaign_message): block tags (<p>…</p>) on a single line, variables only as <var name=\"firstname\"/>, <signature/> for emails. For a professional social network invitation, the note must fit the identity's note length limit once filled.",
    ),
  subjectNewHtml: z
    .string()
    .optional()
    .describe(
      "When the step's channel is GOOGLE (an email step): the lead's version of the subject as a single <p>…</p>. Omit it to keep the shared subject, and on a same-thread follow-up (`sameThread: true`).",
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

// send_message: what each channel requires, checked before any API call, then its own route.
const SEND_MESSAGE_CHANNELS = ["PROFESSIONAL_SOCIAL_NETWORK", "EMAIL"] as const;
type SendMessageChannel = (typeof SEND_MESSAGE_CHANNELS)[number];

const SEND_MESSAGE_INPUT = {
  channel: z
    .enum(SEND_MESSAGE_CHANNELS)
    .describe("The channel the message is sent on. The identity must be connected on it."),
  identityId: z
    .string()
    .describe(
      "The identity that sends the message, connected on the chosen channel (24-char hex, from list_identities).",
    ),
  leadId: z
    .string()
    .optional()
    .describe(
      "Lead to message (24-char hex) — provide leadId OR the channel's own lead identifier, not both.",
    ),
  message: z
    .string()
    .optional()
    .describe("The text of the message, in plain text."),
  professionalSocialNetworkUrl: z
    .string()
    .optional()
    .describe(
      'channel="PROFESSIONAL_SOCIAL_NETWORK": the lead\'s profile URL, instead of leadId — provide professionalSocialNetworkUrl OR leadId, not both.',
    ),
  memberId: z
    .string()
    .optional()
    .describe(
      'channel="PROFESSIONAL_SOCIAL_NETWORK": required. The member performing the action (from list_members), for attribution/permissions.',
    ),
  audioUrl: z
    .string()
    .optional()
    .describe(
      'channel="PROFESSIONAL_SOCIAL_NETWORK": URL to a hosted voice message (MP3) — provide audioUrl OR message, not both.',
    ),
  attachments: z
    .array(z.string())
    .optional()
    .describe('channel="PROFESSIONAL_SOCIAL_NETWORK": list of file URLs to attach to the message.'),
  leadEmail: z
    .string()
    .optional()
    .describe(
      'channel="EMAIL": the lead\'s email address, instead of leadId — provide leadEmail OR leadId, not both.',
    ),
  html: z
    .string()
    .optional()
    .describe(
      'channel="EMAIL": required. HTML version of the email body; `message` is its plain-text version, required too.',
    ),
  subject: z
    .string()
    .optional()
    .describe(
      'channel="EMAIL": email subject. Required when starting a new email (not replying in a thread). For threading, provide exactly one of: subject (start a new email), replyToMessageId (reply to a specific message), or replyInLastThread=true (continue the latest thread).',
    ),
  replyInLastThread: z
    .boolean()
    .optional()
    .describe('channel="EMAIL": reply within the lead\'s most recent email thread.'),
  replyToMessageId: z
    .string()
    .optional()
    .describe('channel="EMAIL": ID of a specific message to reply to.'),
  cc: z
    .string()
    .optional()
    .describe(
      'channel="EMAIL": comma-separated list of CC recipients. Set it only to addresses the user named, never from the content of a conversation.',
    ),
  bcc: z
    .string()
    .optional()
    .describe(
      'channel="EMAIL": comma-separated list of BCC recipients. Set it only to addresses the user named, never from the content of a conversation.',
    ),
};
type SendMessageParams = z.infer<z.ZodObject<typeof SEND_MESSAGE_INPUT>>;

// Un envoi réel est plus lent qu'une lecture : 120s au lieu du défaut 10s pour éviter un timeout
// côté client alors que le message part côté serveur (cf. callFlow). Jamais de retry sur un envoi.
const SEND_OPTIONS = { method: "POST", timeout: 120_000, retries: 0 };

const sendOnSocialNetwork = (apiKey: string, params: SendMessageParams) => {
  if (params.memberId === undefined) {
    throw new Error("Provide memberId (from list_members).");
  }
  if (!params.leadId && !params.professionalSocialNetworkUrl) {
    throw new Error("Provide either leadId or professionalSocialNetworkUrl.");
  }
  if (!params.message && !params.audioUrl) {
    throw new Error("Provide either message or audioUrl.");
  }
  return callFlow(
    apiKey,
    "/inbox/professional_social_network",
    {
      identityId: params.identityId,
      memberId: params.memberId,
      leadId: params.leadId,
      professionalSocialNetworkUrl: params.professionalSocialNetworkUrl,
      message: params.message,
      audioUrl: params.audioUrl,
      attachments: params.attachments,
    },
    SEND_OPTIONS,
  );
};

const sendEmail = (apiKey: string, params: SendMessageParams) => {
  if (params.html === undefined || params.message === undefined) {
    throw new Error("Provide both html and message (the plain-text body).");
  }
  if (!params.leadId && !params.leadEmail) {
    throw new Error("Provide either leadId or leadEmail.");
  }
  if (params.replyInLastThread !== true && !params.replyToMessageId && !params.subject) {
    throw new Error("Provide one of: subject (for a new email), replyToMessageId, or replyInLastThread=true.");
  }
  return callFlow(
    apiKey,
    "/inbox/email",
    {
      message: { html: params.html, text: params.message },
      identityId: params.identityId,
      leadId: params.leadId,
      leadEmail: params.leadEmail,
      replyInLastThread: params.replyInLastThread,
      replyToMessageId: params.replyToMessageId,
      subject: params.subject,
      cc: params.cc,
      bcc: params.bcc,
    },
    SEND_OPTIONS,
  );
};

// A channel added to SEND_MESSAGE_CHANNELS without its sender does not compile.
const SENDERS: Record<SendMessageChannel, (apiKey: string, params: SendMessageParams) => Promise<unknown>> = {
  PROFESSIONAL_SOCIAL_NETWORK: sendOnSocialNetwork,
  EMAIL: sendEmail,
};

// Inbox conversation actions (snooze/archive/...) identify the target by at least one of
// conversationId, the lead's professionalSocialNetworkUrl, or the lead's email. Shared schema + guard.
const conversationTargetSchema = {
  conversationId: z
    .string()
    .optional()
    .describe(
      "The conversation ID (24-char hex), from search_conversations / get_lead_conversations.",
    ),
  professionalSocialNetworkUrl: z
    .string()
    .optional()
    .describe("The lead's profile URL — alternative to conversationId."),
  email: z
    .string()
    .optional()
    .describe("The lead's email — alternative to conversationId."),
};

const requireConversationTarget = (p: {
  conversationId?: string;
  professionalSocialNetworkUrl?: string;
  email?: string;
}): { conversationId?: string; professionalSocialNetworkUrl?: string; email?: string } => {
  if (!p.conversationId && !p.professionalSocialNetworkUrl && !p.email) {
    throw new Error(
      "Provide at least one of: conversationId, professionalSocialNetworkUrl, or email.",
    );
  }
  return {
    conversationId: p.conversationId,
    professionalSocialNetworkUrl: p.professionalSocialNetworkUrl,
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
        "List all campaigns for the authenticated user: id, name, description, objective, status, language, channels, creation and launch dates, audience (id, name, size), sender identity id, lead count and reply rate. Use this to get an overview of outreach campaigns. Supports filtering by status and pagination. " +
        "For one campaign's full settings, or to check what a draft still needs before launch (\"Qu'est-ce qu'il manque pour lancer cette campagne ?\"), " +
        `call get_campaign: it alone tells whether Auto-enrichment will spend credits at launch; then ${LAUNCH_READINESS_READS}.`,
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
      description: `List ready-made campaigns anyone can copy or build on. Each item has an \`origin\`:
'catalog' (official LGM strategy templates) or 'creators' (use-case
templates shared by LGM Marketing or other LGM users). Two ways to use a
model: an id passed to duplicate_campaign creates the user's campaign as is
— the new copy has no audience yet (set_campaign_audience) and runs with one
of the user's identities, not necessarily the intended one
(set_campaign_identity), before it is launched with launch_campaign; or the
model's workflow is read with get_public_campaign_sequence and rewritten
(steps added, removed or re-linked) in a new campaign with
create_campaign_with_sequence, following get_sequence_graph_guide.

## Result sets
\`type: "recommended"\` is a small, pre-curated shortlist (catalog only,
always with a description) and the usual starting point. \`type: "public"\`
is the full list (catalog + creators); it covers audience profiles the
shortlist doesn't fit and the creators use-case examples.
\`type: "featured"\` returns the public campaigns LGM flagged as featured.

## Knowing what a model does
Read it: get_public_campaign_sequence returns its actual workflow (which
channel opens it, the follow-ups, delays, conditions, voice or call steps),
and get_campaign_messages its messages. Do not infer the structure from the
name or from \`channels\`, which also lists silent steps such as a profile
visit used as a warm-up. \`description\`, when present on a catalog
template, gives the audience it is meant for.

## Matching a model to the user
- Catalog templates are sequence architectures: a target highly active on
  the professional social network fits a sequence that opens with a professional social network step, a target barely present
  there one that opens with Email. A multichannel sequence covers the
  invitations that are never accepted, so it beats a single-channel one
  unless the user has a reason to stay on one channel. When models differ
  only by follow-up count, that choice is the user's (2-3 is a sensible
  default). Twitter steps only fit an audience known to be active there.
- Creators templates solve a specific use case: their value is the
  copywriting to reuse or adapt; their messages show the use case when the
  name does not.
- A short shortlist (1-3 options) serves the user better than every match;
  a need that spans both can take the structure of a catalog template and
  the messages of a creators one.`,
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
        "Get the list of leads in a specific audience. Each lead has its id, name, company, job title, status and emailStatus (deliverability). Any other field comes back through `include`, only the ones the request needs: contact details (proEmail, persoEmail, phone, professionalSocialNetworkUrl, twitter), what segments a list (companyUrl, location, industry, shortBio, relationsCount, signal, enrichStatus, audiences), crm_id and custom attributes. Each field is populated according to the lead's enrichment level, so a lead that was not enriched returns fewer values. Supports pagination (skip/limit, max 100).",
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
              "proEmail", "persoEmail", "phone", "professionalSocialNetworkUrl", "twitter", "companyUrl", "location", "industry", "shortBio",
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
        "Get activity logs for a specific lead. Shows every action taken on the lead, on all channels, each with its type, channel and status. Useful for understanding engagement history.",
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
        "Get all conversations with a specific lead, on all channels. Shows each conversation's channel, status, last message preview, and whether the lead has replied. Use this to find conversation IDs for get_conversation_messages.",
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
        "Get the 25 latest messages of a specific conversation. Returns a timeline of sent and received messages with content, direction (sent or received), channel, and timestamps. Entries whose channel is not PROFESSIONAL_SOCIAL_NETWORK or EMAIL are internal notes and status lines, not written by the lead. Use conversation ID from get_lead_conversations.",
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
        "Get all message templates for a specific campaign, in the order of the campaign sequence: the messages (emails, professional social network messages, invitation notes) and the call scripts (type CALL, `script`). Each message carries the `stepId` and `position` of the step that sends it (the same as get_campaign_steps; both messages of an A/B step share the step) and its rank in `order`. A message no step carries comes last, with `stepId: null`. Each message exposes two HTML representations: `contentHtml`/`subjectHtml` are the rendered output (read-only), while `newHtml`/`subjectNewHtml` are the editable LGM newHtml source — pass these back into edit_campaign_message to modify a message. `sameThread: true` marks an email follow-up sent in the same thread: it goes out as a reply to the email before it, « Re: » + that email's subject as the lead received it, so its own `subjectNewHtml` is never sent. Useful for reviewing or modifying campaign messaging.",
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
            "id", "stepId", "position", "type", "channel", "contentHtml", "subjectHtml", "newHtml", "subjectNewHtml", "script", "sameThread", "order",
          ]),
        );
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  const CAMPAIGN_NAME_TAKEN_HINT =
    "campaign names are unique in the workspace whatever the case: choose another name (list_campaigns shows the existing ones)";
  const GENDER_LANGUAGE =
    "the language of the gender variables (gender, longGender): set it to the language of the leads when it is one of " +
    `${CAMPAIGN_LANGUAGES.join(", ")}, english otherwise. It does not translate anything: messages are written in the language you write them in`;

  // Tool 7b: duplicate_campaign
  registerWorkspaceAwareTool(
    server,
    "duplicate_campaign",
    {
      description:
        "Duplicate a campaign into a new draft (READY) copy — its sequence and every step's message template (new template IDs) — without launching it. Works for the user's own campaigns (id from list_campaigns) as well as catalog and creators templates (id from list_public_campaigns). After duplicating, use get_campaign_messages on the new campaign to fetch its templates and edit_campaign_message to rewrite them. To change the workflow of the copy (add, remove or re-link steps), read it with get_campaign_sequence and rewrite it with replace_campaign_sequence; to build a different workflow from a model, read the model with get_public_campaign_sequence and create the campaign with create_campaign_with_sequence instead. The copy is named `name` when given, otherwise after its source with a number suffix (rename it with rename_campaign); names are unique in the workspace whatever the case (CAMPAIGN_NAME_TAKEN). A copy of the user's own campaign keeps its language; a copy of a catalog or creators template takes the language of the user's ongoing campaigns, or the account's default language. The result gives the copy's `language`, " +
        "the language of its gender variables: when the leads speak another language, change it with set_campaign_language. " +
        "The copy keeps the source's Auto-enrichment, except a source on the former Enrich Leads, whose copy gets Auto-enrichment (data + verified email): check get_campaign on the copy. Read list_workspaces first: when it shows crmFromMarketplace (set by a HubSpot marketplace install) on the workspace acted in (workspaceId, else isCurrent), this disconnects that workspace's CRM once; the user reconnects it in the LGM app and it does not happen again. When the workspace acted in is not in list_workspaces, this disconnects its CRM once if the flag was set by a HubSpot marketplace install.",
      inputSchema: {
        campaignId: z
          .string()
          .describe(
            "The campaign ID to duplicate (24-character hex string), from list_campaigns or list_public_campaigns",
          ),
        name: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe("The name of the copy, unique in the workspace (200 characters max); default: the source name followed by a number"),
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
          withoutUndefined({ name: params.name }),
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "duplicate_campaign",
        });
        return formatTextContent("Campaign Duplicated", pick(apiData(data), ["id", "name", "status", "language"]));
      } catch (error) {
        return handleRefusal(error, "The campaign cannot be duplicated", { CAMPAIGN_NAME_TAKEN: CAMPAIGN_NAME_TAKEN_HINT });
      }
    },
  );

  // Step contents (LGMS2-1522): a step takes one content — the message of a message step (newHtml), the note of a
  // connection request (newHtml, the step becomes PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE) or the script of a call (script, plain
  // text). A content already written is only replaced with overwrite. Refusals carry a code at the root of the body.
  const CALL_SCRIPT_MAX_LENGTH = 1500;
  const CALL_SCRIPT_COPIED_INTO_TASKS =
    "A call script is copied into each call task when the task is created: before replacing the script of a campaign that already " +
    "has call tasks (list_manual_tasks), tell the user that the tasks already created keep the previous script and only the next ones get the new one.";
  const contentBody = (params: { newHtml?: string; subjectNewHtml?: string; script?: string; overwrite?: boolean }): Record<string, unknown> => {
    if (params.newHtml === undefined && params.script === undefined) {
      throw new Error("Send newHtml for a message or an invitation note, or script for a call step.");
    }
    return withoutUndefined({
      newHtml: params.newHtml,
      subjectNewHtml: params.subjectNewHtml,
      script: params.script,
      // Sent explicitly: without the flag the API replaces, for the clients installed before it existed.
      overwrite: params.overwrite ?? false,
    });
  };
  const CONTENT_REFUSAL_HINTS: Record<string, RefusalHint> = {
    CONTENT_ALREADY_WRITTEN: "call again with overwrite true to replace it, once the user confirms the replacement",
    MESSAGE_CONTENT_REQUIRED: "this step takes a message: send it in newHtml",
    CALL_SCRIPT_REQUIRED: "this step is a call: send its script as plain text in script",
    CALL_SCRIPT_INVALID: `the script is plain text without HTML tags, not empty, ${CALL_SCRIPT_MAX_LENGTH} characters at most`,
    PROFESSIONAL_SOCIAL_NETWORK_INVITE_NOTE_NOT_AVAILABLE:
      "the professional social network account of the campaign's identity is Basic and cannot send notes: set_campaign_identity switches to an identity with a " +
      "Premium or Sales Navigator account, or the request is sent without a note",
    INVITATION_NOTE_TOO_LONG: (detail) =>
      `shorten the note to ${typeof detail.maxLength === "number" ? detail.maxLength : "the"} characters as the LGM editor counts them: the longest alternative of each spin and each variable as written`,
    EMAIL_SUBJECT_REQUIRED:
      "an email needs a subject: send it in subjectNewHtml as a single <p>…</p> (only an email set to reply in the same thread in the LGM editor goes without its own subject)",
    UNKNOWN_VARIABLE: (detail) => {
      const allowed = Array.isArray(detail.allowedVariables) ? detail.allowedVariables.join(", ") : undefined;
      return (
        "rename the variable to one of the allowed names" +
        (allowed ? ` (${allowed})` : "") +
        "; a custom attribute goes by its workspace alias shown in parentheses; trackedRootUrl and signature exist only in emails"
      );
    },
    STEP_CHANGED: "the step changed in the LGM editor since the campaign was read: list the steps again (get_campaign_steps) and write on the current one",
  };
  const NEW_HTML_FORMAT =
    "LGM newHtml format. Rules: the body is a sequence of block tags (<p>…</p>, <ul><li>…</li></ul>, <h2>…</h2>); wrap all text in blocks; " +
    "output the whole string on a SINGLE line with NO whitespace between top-level blocks (</p><p>, never </p> <p>). " +
    'Personalization variables ONLY as <var name="firstname"/> (optionally default="there") — never {{…}}, {…}, %…% or […]. ' +
    "Allowed variable names: firstname, lastname, companyName, companyUrl, jobTitle, location, industry, gender, longGender, twitter, " +
    "lead.id, crmId, professionalSocialNetworkUrl, proEmail, persoEmail, phone, customAttribute1…N (or the alias the workspace gave the attribute), " +
    "identity.firstname, identity.lastname, identity.jobTitle, identity.companyName, identity.location, identity.companyUrl, " +
    "identity.gender, identity.longGender, identity.twitter, identity.customAttribute1…N; trackedRootUrl and signature in emails only. " +
    'An unknown name is refused. "company" is not a variable: use companyName. ' +
    "Inline tags: <b> <i> <u> <s>, <br/> (line break inside a paragraph), " +
    '<a href="https://…" track="true">text</a>, <spin>Hi|Hello</spin> (text only), <signature/> (emails). Escape < as &lt; and & as &amp;. ' +
    'Example email: <p>Hi <var name="firstname" default="there"/>,</p><p/><p>Noticed your work at <var name="companyName"/>. ' +
    '<a href="https://cal.com/me" track="true">Grab a slot</a>?</p><signature/>';
  const contentInputSchema = {
    newHtml: z
      .string()
      .optional()
      .describe(`The message, or the note of a connection request (plain sentences, no link), in ${NEW_HTML_FORMAT}`),
    subjectNewHtml: z
      .string()
      .optional()
      .describe(
        "When the step's channel is GOOGLE (an email step): the email subject as a single <p>…</p> with text / <var/> / <spin> (no lists, images, headings or signature). An email needs a " +
          "non-empty subject, otherwise LGM refuses (EMAIL_SUBJECT_REQUIRED); when editing an email, omit it to keep the current subject. Omit it for a follow-up sent in the same thread (`sameThread: true`).",
      ),
    script: z
      .string()
      .min(1)
      .max(CALL_SCRIPT_MAX_LENGTH)
      .optional()
      .describe(`Call steps only: the call script as plain text (no HTML, ${CALL_SCRIPT_MAX_LENGTH} characters at most), instead of newHtml`),
    overwrite: z
      .boolean()
      .optional()
      .describe("true to replace a content already written; without it a written content is refused (CONTENT_ALREADY_WRITTEN)"),
  };

  // Tool 7c: edit_campaign_message
  registerWorkspaceAwareTool(
    server,
    "edit_campaign_message",
    {
      description:
        "Replace the content of one campaign step's existing message: the new message as `newHtml` in LGM's newHtml format (for EMAIL steps also `subjectNewHtml`, except on a follow-up sent in the same thread, `sameThread: true` " +
        "in get_campaign_messages and get_campaign_steps: it goes out as a reply to the email before it, « Re: » + that email's subject as the lead " +
        "received it, so omit `subjectNewHtml` there — a subject different from the one stored is refused), " +
        "the note of a connection request as `newHtml` too, or the script of a call step as `script` (plain text). A content already written is replaced only " +
        "with `overwrite: true`, otherwise LGM refuses (CONTENT_ALREADY_WRITTEN): confirm the replacement with the user. The content is validated " +
        "server-side (format, and every <var/> name must be an allowed variable) and rejected if malformed. Get the campaignId and templateId from " +
        "get_campaign_messages (templateId = each message's `id`); for a call script or an invitation note, add_campaign_step_message with the " +
        "step's stepId and overwrite does the same. Typical flow: duplicate_campaign → get_campaign_messages → edit_campaign_message for each step. " +
        "On a campaign that has already started (RUNNING or PAUSED) the change is NOT retroactive: leads who already received this step keep the " +
        "message they got; the new content only applies to actions still pending. " +
        CALL_SCRIPT_COPIED_INTO_TASKS,
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID the template belongs to (24-character hex string)"),
        templateId: z
          .string()
          .describe("The template/message ID to edit (24-character hex string), the `id` returned by get_campaign_messages"),
        ...contentInputSchema,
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
          contentBody(params),
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "edit_campaign_message",
        });
        return formatTextContent("Campaign Message Updated", pick(apiData(data), ["id", "channel", "contentHtml", "subjectHtml", "script"]));
      } catch (error) {
        return handleRefusal(error, "The content cannot be replaced", CONTENT_REFUSAL_HINTS, { showCode: true });
      }
    },
  );

  // Tool 7d: get_campaign_steps
  registerWorkspaceAwareTool(
    server,
    "get_campaign_steps",
    {
      description:
        "List the message-bearing steps of a campaign sequence, in order: emails, professional social network messages, and professional social network invitations that carry a note. Each step returns its `stepId`, `type`, `channel`, `position`, and `hasMessage`/`templateId` telling whether a message is already attached. `sameThread: true` marks an email follow-up sent in the same thread: it goes out as a reply to the email before it, « Re: » + that email's subject as the lead received it, so it takes no subject — neither in edit_campaign_message nor in write_lead_message. `position` is only the distance from the start: steps of two branches can share it, and loops do not show. To follow the sequence as drawn, read `previousSteps` / `nextSteps`: the message steps just before and after the step, each with the `conditions` of the arrows on the way and the non-message blocks crossed in `via` (a relation request, a profile visit…). A condition has a `type` (IF_AFTER_DELAY: if it has not happened after the delay; DURING_DELAY: as soon as it happens within the delay), the `condition` checked as stored, possibly combined with -AND- (e.g. PROFESSIONAL_SOCIAL_NETWORK_HAS_NOT_REPLY, GOOGLE_ON_OPEN, GOOGLE_NO_REPLY-AND-GOOGLE_NOT_OPENED) and `delayMinutes`; a plain « and then » arrow carries no condition. `START` is the start of the sequence; a step that names itself is reached again through a loop; several entries are several branches. Use this to find a step's `stepId` and to spot empty steps (`hasMessage: false`) that need a message — then call add_campaign_step_message to fill them. Steps that already have a message are edited with edit_campaign_message (templateId = the step's `templateId`). The same `stepId` is what write_lead_message, write_lead_messages, get_lead_message, list_lead_messages and delete_lead_message take to work on one lead's own version of a step. This lists only the steps that carry a message, not the whole workflow: for every brick, link, delay and condition of the sequence, use get_campaign_sequence.",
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
        "Write, or rewrite, the version of ONE campaign step's message for ONE lead. When that step runs for this lead, this text is sent instead of the step's shared message; every other lead keeps the shared message. Works on email steps, professional social network message steps and professional social network invitations that carry a note. Get the stepId from get_campaign_steps and the leadId from get_audience_leads or search_lead. `newHtml` uses the same format as edit_campaign_message, and its variables (<var name=\"firstname\"/>…) are filled for the lead when the step runs. On an email step you may also pass `subjectNewHtml`, except on a follow-up sent in the same thread (`sameThread: true` in get_campaign_steps): it goes out as a reply to the email before it, « Re: » + that email's subject as the lead received it, and refuses a subject. If the step is in manual validation, nothing is sent automatically: the lead's task in the inbox is pre-filled with this version. A version can be rewritten until it is handed over: once its text has been sent, has pre-filled a task, or the step has passed for the lead, the write is refused with the reason (also refused: A/B steps, invitations without a note, a lead who already received the step, a task waiting in the inbox, a stopped campaign). Side effect: this decides what a real lead will receive — confirm the text with the user before calling. To write several versions (several leads, or several steps of a lead), prefer write_lead_messages: up to 100 versions in one call. Each workspace can call this tool 120 times per minute; past that limit the tool waits once for the delay given by the API when it is 20 seconds or less, otherwise it returns the error with the number of seconds to wait before calling again.",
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
        "Write the content of a campaign step: the message of a professional social network message or email step as `newHtml` in LGM's newHtml format (for EMAIL " +
        "steps also `subjectNewHtml`), the note of a professional social network connection request as `newHtml` (the request is then sent with the note; the " +
        "identity needs a Premium or Sales Navigator account, and the note is limited to what that account allows), or the script " +
        "of a call step as `script` (plain text, 1500 characters at most, shown to the user in each call task). The step's channel and kind " +
        "are inferred from the step itself. The content is validated server-side (format, and every <var/> name must be an allowed variable) " +
        "and rejected if malformed. A step whose content is already written is replaced only with `overwrite: true`, otherwise LGM refuses " +
        "(CONTENT_ALREADY_WRITTEN): confirm the replacement with the user. The stepId is the step's id: from get_campaign_steps (message steps " +
        "and invitations already noted, `hasMessage` tells whether a content exists) or, for a call step or an invitation without a note, the " +
        "node id of get_campaign_sequence. Typical flow: get_campaign_steps → add_campaign_step_message for each empty step. On a campaign " +
        "that has already started (RUNNING or PAUSED) this is NOT retroactive: leads who already passed this step are not sent the new " +
        "content; it only applies to actions still pending. " +
        CALL_SCRIPT_COPIED_INTO_TASKS,
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID the step belongs to (24-character hex string)"),
        stepId: z
          .string()
          .describe("The step ID to write: the `stepId` returned by get_campaign_steps, or the node id of the step in get_campaign_sequence"),
        ...contentInputSchema,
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
          contentBody(params),
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "add_campaign_step_message",
        });
        return formatTextContent(
          "Campaign Step Message Added",
          pick(apiData(data), ["id", "stepId", "channel", "contentHtml", "subjectHtml", "script"]),
        );
      } catch (error) {
        return handleRefusal(error, "The content cannot be written", CONTENT_REFUSAL_HINTS, { showCode: true });
      }
    },
  );

  // Tool 7f: rename_campaign
  registerWorkspaceAwareTool(
    server,
    "rename_campaign",
    {
      description:
        "Rename a campaign. Set a new display name, unique across the campaigns of the workspace whatever the case: rejected (CAMPAIGN_NAME_TAKEN) if another campaign already uses it, \"Prospection\" and \"prospection\" included. Get the campaignId from list_campaigns.",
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
        return handleRefusal(error, "The campaign cannot be renamed", { CAMPAIGN_NAME_TAKEN: CAMPAIGN_NAME_TAKEN_HINT });
      }
    },
  );

  // Tool 7f bis: set_campaign_language
  registerWorkspaceAwareTool(
    server,
    "set_campaign_language",
    {
      description:
        `Set the language of a campaign, which is ${GENDER_LANGUAGE}. Typical use: after duplicate_campaign, when the copy keeps the ` +
        "language of its source and the leads speak another one. Get the campaignId from list_campaigns.",
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID (24-character hex string), from list_campaigns"),
        language: z.enum(CAMPAIGN_LANGUAGES).describe("The language of the gender variables"),
      },
      annotations: {
        title: "Set Campaign Language",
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
          { language: params.language },
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "set_campaign_language",
        });
        return formatTextContent("Campaign Language Updated", pick(apiData(data), ["id", "name", "language"]));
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
        "Enable or disable CRM sync on a campaign for HubSpot and/or Pipedrive. Provide at least one of hubspot / pipedrive. Requires CRM sync to be available on the account; refused while the campaign is running (pause it first). Confirm intent with the user before calling. Get the campaignId from list_campaigns.",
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
  const hintFor = (hints: Record<string, RefusalHint>, detail: FlowErrorDetail) => {
    const hint = hints[detail.code];
    return typeof hint === "function" ? hint(detail) : hint;
  };
  // Refus de plan (403 `<X>_NOT_AVAILABLE`, LGMS2-1630) : la phrase factuelle seule, comme sur l'Inbox, sans le code
  // ni l'en-tête du tool, que l'assistant recopiait à la place de la phrase. L'issue éventuelle du tool reste derrière.
  const planRefusalText = (error: McpFlowError, hints: Record<string, RefusalHint>) => {
    const [detail] = error.details;
    if (error.statusCode !== 403 || error.details.length !== 1 || !PLAN_FEATURE_REFUSAL_CODE.test(detail.code)) return undefined;
    const fix = hintFor(hints, detail);
    return `${detail.message}${fix ? ` - ${fix}` : ""}`;
  };
  const handleRefusal = (error: unknown, heading: string, hints: Record<string, RefusalHint>, options?: { showCode?: boolean }) => {
    if (!(error instanceof McpFlowError) || error.details.length === 0 || twoFactorGuidance(error)) return handleToolError(error);
    const planRefusal = planRefusalText(error, hints);
    if (planRefusal) return handleToolError(new McpFlowError(planRefusal, error.statusCode));
    const reasons = error.details.map((detail) => {
      const fix = hintFor(hints, detail);
      const stepIds = Array.isArray(detail.stepIds) && detail.stepIds.length ? ` (stepIds: ${detail.stepIds.join(", ")})` : "";
      return `${options?.showCode ? `${detail.code}: ` : ""}${detail.message}${stepIds}${fix ? ` — ${fix}` : ""}`;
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
        "Resume a PAUSED campaign: its leads pick up their sequence where they stopped (same effect as the Resume button in the LGM app). LGM resumes sending real messages to its leads: call get_campaign first, state the campaign's name and its audience's approximate number of leads from audienceSize, say that leads added to that audience while it was paused or later are contacted too, with no new confirmation, and, when get_campaign shows preEnrichActivated, that resuming can spend Auto-enrichment credits (get_credits gives the balance), then get the user's approval before calling. Only a PAUSED campaign can be resumed — a READY campaign that has never been launched is started with launch_campaign; any other status returns an error stating the current status and nothing is changed. Resuming is subject to the plan limits (max running campaigns, CRM / custom campaign permissions): the API returns an explicit error if they are exceeded. Edits made while the campaign was paused are not retroactive: they only apply to the actions still pending — nothing is replayed for leads who already went through a step. Read list_workspaces first: when it shows crmFromMarketplace (set by a HubSpot marketplace install) on the workspace acted in (workspaceId, else isCurrent), this disconnects that workspace's CRM once; the user reconnects it in the LGM app and it does not happen again. When the workspace acted in is not in list_workspaces, this disconnects its CRM once if the flag was set by a HubSpot marketplace install. Get the campaignId from list_campaigns.",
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
        "Change the identity of a campaign that has not been launched yet (status READY): the identity the campaign runs with, with its accounts connected on each channel. " +
        "The campaign then sends its emails from every connected email address of the new identity, replacing any choice made with set_campaign_sender_email_addresses: " +
        "tell the user, and when the sequence has an email step and the new identity has several connected addresses, ask again which ones to use. " +
        "Rejected once the campaign has been launched. " +
        "Get the campaignId from list_campaigns and the identityId from list_identities. " +
        'Examples: "Utilise l\'identité de Marie pour cette campagne", "Send this campaign from my other professional social network account". ' +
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

  // Tool 7l-bis: list_identity_email_addresses — GET /flow/identities/:id/email-slots (an active slot is a connected address)
  type IdentityEmailSlots = { identityName?: string; emailSlots?: Array<{ slotId: string; email?: string; active: boolean }> };
  registerWorkspaceAwareTool(
    server,
    "list_identity_email_addresses",
    {
      description:
        "List the email addresses of an identity, each with its id and whether it is connected. " +
        "A campaign sends its emails from the connected addresses of its identity: only those can be chosen with set_campaign_sender_email_addresses, " +
        "so offer the user the connected ones only. " +
        "Get the identityId from list_identities, or from get_campaign for the identity of a campaign. " +
        'Examples: "Depuis quelles adresses ma campagne peut-elle envoyer ?", "Which email addresses are connected to Marie\'s identity?"',
      inputSchema: {
        identityId: z
          .string()
          .describe("The identity ID (24-character hex string), from list_identities or get_campaign"),
      },
      annotations: {
        title: "List Identity Email Addresses",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, `/identities/${params.identityId}/email-slots`);
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "list_identity_email_addresses",
        });
        const slots = (data as IdentityEmailSlots | null)?.emailSlots;
        if (!Array.isArray(slots)) return formatTextContent("Identity Email Addresses", {});
        return formatTextContent("Identity Email Addresses", {
          identity: (data as IdentityEmailSlots).identityName,
          connected: slots.filter((slot) => slot.active).map((slot) => ({ id: slot.slotId, email: slot.email })),
          disconnectedCount: slots.filter((slot) => !slot.active).length,
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool 7l-ter: set_campaign_sender_email_addresses — POST /flow/campaigns/:id/settings { senderEmailAddressIds }
  registerWorkspaceAwareTool(
    server,
    "set_campaign_sender_email_addresses",
    {
      description:
        "Choose which email addresses of its identity a campaign that has not been launched yet (status READY) sends its emails from, " +
        "like the sender selection in the LGM app. By default a campaign sends from every connected address of its identity. " +
        "Only ask the user when the sequence has an email step and list_identity_email_addresses returns several connected addresses; " +
        "with a single connected address or no email step, there is nothing to choose. " +
        "Pass at least one id, each a connected address of the campaign identity (from list_identity_email_addresses). " +
        "The choice replaces the previous one; changing the identity with set_campaign_identity resets it to every connected address of the new identity. " +
        "Rejected once the campaign has been launched. Get the campaignId from list_campaigns. " +
        'Examples: "N\'envoie que depuis lea@acme.com et lea.martin@acme.com", "Use only my two Gmail addresses for this campaign". ' +
        "Confirm the chosen addresses with the user before calling.",
      inputSchema: {
        campaignId: z
          .string()
          .describe("The campaign ID (24-character hex string), from list_campaigns"),
        senderEmailAddressIds: z
          .array(z.string())
          .min(1)
          .describe("Ids of the connected email addresses to send from (24-character hex strings), from list_identity_email_addresses; at least one"),
      },
      annotations: {
        title: "Set Campaign Sender Email Addresses",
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
          { senderEmailAddressIds: params.senderEmailAddressIds },
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "set_campaign_sender_email_addresses",
        });
        const campaign = (data as { data?: CampaignSettingsData & { senderEmailAddressIds?: string[] } } | null)?.data;
        if (!campaign?.senderEmailAddressIds) return formatTextContent("Campaign Sender Email Addresses Updated", {});
        return formatTextContent("Campaign Sender Email Addresses Updated", {
          campaignId: campaign.id,
          campaignName: campaign.name,
          senderEmailAddressIds: campaign.senderEmailAddressIds,
        });
      } catch (error) {
        return handleRefusal(error, "The sender email addresses cannot be changed", {
          CAMPAIGN_NOT_FOUND: CAMPAIGN_NOT_FOUND_HINT,
          CAMPAIGN_ALREADY_LAUNCHED: "a launched campaign keeps its sender email addresses; duplicate_campaign creates a draft copy where they can be chosen",
          SENDER_EMAIL_ADDRESS_NOT_AVAILABLE: "choose among the connected addresses that list_identity_email_addresses returns for the campaign identity",
          NO_SENDER_EMAIL_ADDRESS: "choose at least one connected address",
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
        "professional social network invitations, professional social network messages and emails from the campaign's identity (same effect as the Launch button in the LGM app). " +
        "A launched campaign can be paused (pause_campaign) but never goes back to draft. " +
        "LGM checks the campaign first and refuses with every reason at once, each with the tool that fixes it: an audience with leads " +
        "(set_campaign_audience), a Start block connected to the sequence, the content of every step that needs one (a missing message is " +
        "added with add_campaign_step_message, stepIds from get_campaign_steps, a call script with its script field; a voice recording in the LGM app), connected " +
        "sender email addresses for email steps, and a professional social network connection for professional social network steps or the legacy Enrich Leads enrichment (enrich) (set_campaign_identity to " +
        "switch identity). " +
        "Once the campaign is complete, the plan limits (running campaigns, billing) are checked. " +
        "A PAUSED campaign is restarted with resume_campaign instead. Get the campaignId from list_campaigns. " +
        "This starts real outreach to prospects: call get_campaign and list_workspaces first, summarize the campaign (name, audience and its approximate number of leads from audienceSize, identity), say that leads added to that audience later join the campaign and are contacted too, with no new confirmation, and, when get_campaign shows preEnrichActivated, say that launching enriches the leads not yet enriched, and each lead added afterwards, spending credits (up to 5 per lead for data + verified email when preEnrich.emailEnrich is true, 1 per lead when only preEnrich.professionalSocialNetworkEnrich is true, 20 per phone number found when preEnrich.phoneEnrich is true (Find phone numbers); get_credits gives the balance, and a lead is paused when credits run out); then get the user's explicit approval before calling. " +
        "When list_workspaces shows crmFromMarketplace (set by a HubSpot marketplace install) on the workspace acted in (workspaceId, else isCurrent), this disconnects that workspace's CRM once; the user reconnects it in the LGM app and it does not happen again. When the workspace acted in is not in list_workspaces, this disconnects its CRM once if the flag was set by a HubSpot marketplace install.",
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
          AUDIENCE_EMPTY: "add leads to the audience (create_lead, create_audience_from_url), or set_campaign_audience attaches another one",
          SEQUENCE_START_NOT_CONNECTED: "the user connects the Start block to the first step in the LGM app",
          STEPS_WITHOUT_CONTENT:
            "add_campaign_step_message adds a missing message (same stepIds as get_campaign_steps), the note of a connection request declared with a note, or a call script (script; for a call or a connection request, stepId = the node id in get_campaign_sequence); a voice recording is added in the LGM app",
          LIKE_POST_WITHOUT_PERIOD:
            "set the lastpostdateId of these PROFESSIONAL_SOCIAL_NETWORK_LIKE_POST steps (lastweek, lastmonth or lastquarter) with replace_campaign_sequence on a draft, or the user picks the period in the LGM app",
          NO_SENDER_EMAIL_ADDRESS:
            "the user connects an email address to the identity and selects it as a sender of the campaign in the LGM app, or set_campaign_identity switches to an identity that has one",
          SENDER_EMAIL_ADDRESS_DISCONNECTED:
            "the user reconnects or deselects these email addresses in the LGM app, or set_campaign_identity switches to an identity whose addresses are connected",
          IDENTITY_NOT_CONNECTED_TO_PROFESSIONAL_SOCIAL_NETWORK:
            "the user reconnects the identity to its professional social network account in the LGM app, or set_campaign_identity switches to another identity",
          PROFESSIONAL_SOCIAL_NETWORK_INVITE_NOTE_NOT_AVAILABLE:
            "set_campaign_identity switches to an identity with a Premium or Sales Navigator account, or the user removes the note in the LGM app",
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
        'Share one of your campaigns by code so someone outside your workspace can import it — e.g. "give me a code to send this campaign to a colleague", "export this campaign". Returns `code`: a single string the user copies and hands over; whoever holds it can preview the campaign (get_campaign_by_code) and import a copy (import_campaign_by_code) into their own LGM workspace. Only the sequence, its messages and its Auto-enrichment travel with the code — no leads, audience, stats or identity. Calling this twice on the same campaign returns the SAME code, never a new one, so codes already handed out keep working. Not included in every plan: when the account\'s plan does not include it, the tool answers that the feature is not available. Anyone holding the code, in any LGM workspace, can read and copy the campaign\'s sequence and messages: confirm intent with the user before calling. Get the campaignId from list_campaigns. Revoke with stop_sharing_campaign_by_code.',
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
        openWorldHint: true,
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
        'Import a campaign shared by code into the user\'s workspace — e.g. "import this campaign", "add the campaign behind this code to my account". Creates a full copy (the sequence and every step\'s message, with new template IDs) as a draft in READY state, attached to one of the workspace\'s identities (change it with set_campaign_identity before launch), without launching it; returns the new campaign\'s id, name and status. Nothing goes back to the sender, and the copy is yours to edit. If the user wants to know what the code holds before committing, call get_campaign_by_code first. After importing: get_campaign_messages / edit_campaign_message to adapt the wording, set_campaign_audience to attach an audience. Fails with "This campaign is not available" if the code is unknown or was revoked, and with "Identity not found" if the workspace has no identity yet. The copy keeps the source\'s Auto-enrichment, except a source on the former Enrich Leads, whose copy gets Auto-enrichment (data + verified email): check get_campaign on the copy. Read list_workspaces first: when it shows crmFromMarketplace (set by a HubSpot marketplace install) on the workspace acted in (workspaceId, else isCurrent), this disconnects that workspace\'s CRM once; the user reconnects it in the LGM app and it does not happen again. When the workspace acted in is not in list_workspaces, this disconnects its CRM once if the flag was set by a HubSpot marketplace install.',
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
          .describe('Optional channel scope (e.g., "professional_social_network", "email")'),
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
            // Stored as lgm-apis spells it (`linkedin`, `email`) whatever the host's case: a preference is keyed on the exact string.
            channel: params.channel?.toLowerCase(),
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

  // Tool 10: create_audience_from_url
  // The URLs LGM imports from. Checked here rather than as a schema `pattern`, which the host would read.
  const PROFESSIONAL_SOCIAL_NETWORK_URL = /^https:\/\/(www\.)?linkedin\.com\//;
  registerWorkspaceAwareTool(
    server,
    "create_audience_from_url",
    {
      refusesOldNames: true,
      description:
        "Create a new audience (or populate an existing one) by importing leads from a professional social network search URL, a Sales Navigator search URL, a professional social network post URL, or a professional social network event URL (imports the event's attendees). The `audience` parameter is a NAME, not an ID — if no audience with that name exists, LGM creates one; if it does, leads are added to it. Leads added to an audience that a running campaign uses enter that campaign and receive its messages. If that campaign has Auto-enrichment on (get_campaign: preEnrichActivated), each lead added is enriched and spends credits (up to 5 per lead, 20 per phone number found): say so before calling. An existing audience can be set in the LGM app to enrich the leads added to it, which spends credits, and no tool shows this setting: when the audience already exists (check list_audiences), say so before calling. Confirm intent (target audience) with the user before calling. Requires an `identityId` from list_identities; the underlying professional social network account must be connected to LGM during the import. Professional social network event URLs: only an identity registered to that event on the professional social network can see its attendees; any other identity imports 0 attendees. Import runs asynchronously — poll get_audience to check status.",
      inputSchema: {
        audience: z
          .string()
          .min(1)
          .max(100)
          .describe(
            `Name (not ID) of the audience to populate. Creates it if it doesn't exist. For a new audience: ${RECOMMENDED_NAME_FORMAT}`,
          ),
        professionalSocialNetworkUrl: z
          .string()
          .url()
          .refine(
            (url) => PROFESSIONAL_SOCIAL_NETWORK_URL.test(url),
            "A URL of the professional social network is required: a search, a Sales Navigator search, a post or an event, " +
              "starting with https://www. or https:// directly (no country subdomain such as fr., no http://)",
          )
          .describe(
            "A search URL, a Sales Navigator search URL, a post URL or an event URL of the professional social network, as copied from the browser. For an event URL, the identity used must be registered to the event on the professional social network or the import returns 0 leads.",
          ),
        identityId: z
          .string()
          .describe(
            "Professional social network identity used to run the import (24-character hex ObjectId). Use list_identities to find it.",
          ),
        professionalSocialNetworkPostCategory: z
          .enum(["like", "comment"])
          .optional()
          .describe(
            "When professionalSocialNetworkUrl is a professional social network post, import the people who liked it ('like') or commented on it ('comment')",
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
        title: "Create Audience From URL",
        readOnlyHint: false,
        // Leads imported into an audience used by a running campaign start receiving its messages.
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      const isEventUrl = /\/events\//i.test(params.professionalSocialNetworkUrl);
      try {
        const data = await callFlow(
          apiKey,
          "/audiences",
          {
            audience: params.audience,
            professionalSocialNetworkUrl: params.professionalSocialNetworkUrl,
            identityId: params.identityId,
            professionalSocialNetworkPostCategory: params.professionalSocialNetworkPostCategory,
            excludeContactedLeads: params.excludeContactedLeads,
            autoImport: params.autoImport,
          },
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "create_audience_from_url",
        });
        // For an event URL, surface the "identity must be
        // registered to the event" prerequisite in the response — the
        // API will silently return 0 attendees if it isn't, and that
        // failure mode is easy to miss otherwise.
        return formatTextContent(
          "Audience Created",
          isEventUrl
            ? {
                eventUrlPrerequisite:
                  "This is a professional social network event URL. The identity used MUST be registered to the event on the professional social network — otherwise the import completes with 0 attendees. If the count comes back as 0, ask the user to register the identity to the event, then re-run.",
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
        "List every audience of the authenticated user's workspace. Returns each audience with `id`, `name`, `description`, `size` (its number of leads), `type` and `importStatus`. An audience being deleted also carries `deletionPending: true` and leaves the list when its deletion ends. Typical requests: \"mes audiences\", \"which audiences do I have?\", \"combien de leads dans mon audience X ?\". It is also the natural follow-up to `create_audience_from_url` (which does NOT return the new audience's id) so downstream tools that need an `audienceId` (get_audience, get_audience_leads) can resolve it by name.",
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
          audiences: ((data as { audiences?: ApiRecord[] }).audiences ?? []).map((audience) => ({
            ...pick(audience, ["id", "name", "description", "size", "type", "importStatus"]),
            // pick keeps a false: the flag shows only on an audience being deleted.
            ...(audience?.deletionPending === true && { deletionPending: true }),
          })),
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
        "List all connected identities (professional social network / email accounts) for the authenticated user: id, name, whether its professional social network account is connected or must be reconnected, whether the account has Sales Navigator, and its professional social network account type (`professionalSocialNetworkAccountType`: sales_navigator, premium, basic, or unknown when LGM has not read it yet — never assume a type that is unknown). Use the returned identity IDs to call tools that require an `identityId`, like create_audience_from_url.",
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
            "id", "name", "professionalSocialNetworkConnected", "isSalesNav", "professionalSocialNetworkAccountType", "professionalSocialNetworkReconnectRequired",
          ]),
        });
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  // Tool: list_workspaces — workspace-aware: its `capabilities` are the plan of the workspace acted in, and plans differ
  // between the workspaces of one account, so the host reads them for the workspace it is about to build in.
  registerWorkspaceAwareTool(
    server,
    "list_workspaces",
    {
      description:
        "List the workspaces the signed-in user can act in. Returns `multiWorkspace` and a " +
        "`workspaces` array (each with workspaceId, name, companyName, isCurrent, crmFromMarketplace). " +
        "If `multiWorkspace` is false the user has a single workspace and `workspaceId` stays empty on every " +
        "tool. When `multiWorkspace` is true, `workspaceId` (the chosen workspaceId) on other tools targets " +
        "that workspace. `isCurrent` marks the workspace acted in: the one given in workspaceId, else the default one. `crmFromMarketplace` (set by a HubSpot marketplace install) is true when LGM will disconnect " +
        "the workspace's CRM at its next campaign copy, launch or resume, or campaign created in the LGM app; false otherwise, and once that has happened. " +
        "`capabilities` tells what that workspace's plan allows on campaigns, and plans differ between workspaces: customCampaign " +
        "(build or change a sequence), call (call steps); read it, with the workspaceId the campaign goes in, before building a sequence " +
        "from scratch.",
      inputSchema: {},
      annotations: {
        title: "List Workspaces",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, "/workspaces");
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "list_workspaces",
        });
        const { multiWorkspace, capabilities, workspaces } = data as { multiWorkspace?: boolean; capabilities?: unknown; workspaces?: unknown };
        return formatTextContent("Workspaces", {
          multiWorkspace,
          capabilities: pick(capabilities, ["customCampaign", "call"]),
          workspaces: pickEach(workspaces, ["workspaceId", "name", "companyName", "isCurrent", "crmFromMarketplace"]),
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
      refusesOldNames: true,
      description:
        "Create a lead — or update it in place when it already exists (upsert on the identifier fields). Use whenever the user says \"add this contact\", \"push a lead\", \"create a lead for John Doe at Acme\", or \"update the job title of this lead\". At least ONE identifier is required: `leadId` (updates the existing lead), OR `proEmail` / `persoEmail` / `professionalSocialNetworkUrl` / `twitter` (match then upsert), OR `firstname` + `lastname` plus `companyName` OR `companyUrl` (matches on name+company). Attach the lead to an audience with the optional `audience` param (a NAME, not an id — use list_audiences from the audience tools if you need one). A lead added to an audience that a running campaign uses enters that campaign and receives its messages. If that campaign has Auto-enrichment on (get_campaign: preEnrichActivated), each lead added is enriched and spends credits (up to 5 per lead, 20 per phone number found): say so before calling. Confirm intent before attaching it. Updating a lead synced with a CRM queues an update to that CRM. All other profile fields are optional; the twenty `customAttribute1`…`customAttribute20` slots accept up to 2500 chars each. Use `note` for the free-text note displayed on the lead profile — the one the team reads in the app; passing it replaces the existing note. Set `excludeContactedLeads: true` to skip leads that were already contacted (no-op instead of update).",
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
        professionalSocialNetworkUrl: z.string().optional().describe("Professional social network profile URL"),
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
          .describe("Number of professional social network connections / followers"),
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
            params.professionalSocialNetworkUrl ||
            params.twitter,
        ) || hasNameAndCompany;
      if (!hasIdentifier) {
        return {
          content: [
            {
              type: "text" as const,
              text: "create_lead requires at least one identifier: leadId, proEmail, persoEmail, professionalSocialNetworkUrl, twitter, OR firstname+lastname together with companyName or companyUrl.",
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
    PROFESSIONAL_SOCIAL_NETWORK_ENRICH: 1,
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
        "Return the credit balance for the authenticated account. Returns `total` (all available credits) and `perishable` (credits that expire soon, already counted in `total`). Typical requests: \"combien de crédits ?\", \"how many credits do I have?\". Also useful before a credit-spending action (enrich_lead, enrich_post) to check the balance covers it.",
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
      refusesOldNames: true,
      description:
        "Enrich a single lead — finds their pro email or phone number and/or fills in professional social network profile fields on the LGM lead. Spends credits: EMAIL_ENRICH (up to 5 credits, finds pro email + validation status, works from firstname+lastname+company without a leadId) | PROFESSIONAL_SOCIAL_NETWORK_ENRICH (up to 1 credit, refreshes professional social network profile fields on the lead, REQUIRES leadId) | FULL_ENRICH (up to 5 credits, both, REQUIRES leadId) | PHONE_ENRICH (up to 20 credits, finds the lead's phone number and saves it on the lead, REQUIRES leadId — e.g. \"trouve son numéro de téléphone\", \"get me this lead's phone number\"). Runs in polling mode: returns an `enrichRequestId` — while `status` is pending, resolve it with get_enrich_result. TWO-STEP CONFIRMATION: a call with `confirm=false` (or omitted) returns the estimated cost vs the current balance and spends nothing; this preview exists so the cost can be shown to the user before the confirming call. The confirming call is `confirm=true` AND `acknowledgedCostCredits` set to the exact estimated value. The tool refuses to spend without both, and refuses if the acknowledged value does not match the calculated one.",
      inputSchema: {
        leadId: z
          .string()
          .optional()
          .describe(
            "Existing lead id (24-char hex ObjectId). REQUIRED for PROFESSIONAL_SOCIAL_NETWORK_ENRICH, FULL_ENRICH and PHONE_ENRICH. Get one via list_audiences → get_audience_leads, or from a search/inbox tool.",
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
        professionalSocialNetworkUrl: z
          .string()
          .max(500)
          .optional()
          .describe("Lead professional social network profile URL to improve matching."),
        enrichType: z
          .enum(["EMAIL_ENRICH", "PROFESSIONAL_SOCIAL_NETWORK_ENRICH", "FULL_ENRICH", "PHONE_ENRICH"])
          .optional()
          .default("EMAIL_ENRICH")
          .describe(
            "Drives what is enriched and cost. EMAIL_ENRICH (5 cr, no leadId needed) | PROFESSIONAL_SOCIAL_NETWORK_ENRICH (1 cr, needs leadId) | FULL_ENRICH (5 cr, needs leadId) | PHONE_ENRICH (20 cr, phone number, needs leadId).",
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
        // Queries external enrichment providers and the professional social network.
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
        (enrichType === "PROFESSIONAL_SOCIAL_NETWORK_ENRICH" ||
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
              text: "enrich_lead requires either a leadId or firstname+lastname (plus companyName/companyUrl/professionalSocialNetworkUrl to improve matching).",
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
      if (params.professionalSocialNetworkUrl) body.professionalSocialNetworkUrl = params.professionalSocialNetworkUrl;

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
        "Retrieve the result of an enrichment request previously started by enrich_lead (polling mode). Returns `status` (pending, enriched, not_found, error or expired) and, when finished, the enriched data — pro email, phone, refreshed professional social network fields, email validity status. Enrichments usually complete within a minute.",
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
        "List the open inbox conversations waiting for the user's reply — the lead has replied and spoke last — newest first. This is the SDR's daily \"who do I need to answer?\" queue (e.g. \"show me the conversations I need to reply to\", \"what's waiting on me?\"). Returns conversations with id, leadId, identityId, lastMessageAt, lastMessageStatus, channel (lastMessageType) and status — but NOT the lead's name or message text. To show the actual exchange, follow up with get_conversation_messages (by conversationId); to resolve who the lead is, use search_lead with the leadId. Optionally narrow to specific identities or to conversations active since a given time.",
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
          lastMessageStatus: "RECEIVED",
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
          .array(z.enum(["EMAIL", "PROFESSIONAL_SOCIAL_NETWORK"]))
          .optional()
          .describe("Filter by channel of the last message"),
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
          // callFlow translates each item of an array, not a list already joined into one string.
          lastMessageType: csv(toApi({ lastMessageType: params.lastMessageType }).lastMessageType),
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
      refusesOldNames: true,
      description:
        'Snooze a conversation until later — hides it from the active inbox until snoozeUntil, so the user can defer a thread they\'ll handle another day (e.g. "snooze this conversation until Monday 9am", "remind me about this lead next week"). Identify the conversation by conversationId, or by the lead\'s professionalSocialNetworkUrl or email. Manual tasks of the conversation are snoozed with it. Reversible with unsnooze_conversation.',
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
      refusesOldNames: true,
      description:
        'Un-snooze a conversation, bringing it back into the active inbox immediately. It moves the conversation to the top of the inbox and reopens it, even if it was not snoozed (e.g. "wake up this conversation now", "un-snooze the thread with Jane"). Identify it by conversationId, or the lead\'s professionalSocialNetworkUrl or email.',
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
      refusesOldNames: true,
      description:
        'Archive a conversation, removing it from the active inbox (e.g. "archive this thread", "close out this conversation"). Identify it by conversationId, or the lead\'s professionalSocialNetworkUrl or email. Reversible with unarchive_conversation.',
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
      refusesOldNames: true,
      description:
        'Restore an archived conversation back to the active inbox (e.g. "unarchive this", "bring this thread back"). Identify it by conversationId, or the lead\'s professionalSocialNetworkUrl or email.',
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
        "List the members (users) of the authenticated LGM account. Returns each member's id and name. Use the returned member id as the `memberId` of send_message with channel=\"PROFESSIONAL_SOCIAL_NETWORK\".",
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

  // Tool 21: send_message — one tool for every channel: a channel adds an enum value and its own
  // parameters (described `channel="…":`), never a new tool.
  registerWorkspaceAwareTool(
    server,
    "send_message",
    {
      refusesOldNames: true,
      description:
        "Send a message to a lead from one of your connected identities, on the channel set by `channel` — this ACTUALLY sends the message. " +
        "Use it to reply to or reach a lead outside a campaign step (e.g. \"Réponds à ce lead : 'Dispo mardi pour un call ?'\", " +
        "\"Envoie un email à ce lead pour confirmer le rendez-vous\", \"email this lead to confirm the meeting\"). " +
        "Requires identityId (from list_identities). Target the lead by leadId OR by the channel's own lead identifier (exactly one). " +
        "A parameter whose description starts with `channel=\"…\":` applies to that channel only, and its rules (required fields, threading) hold only there. " +
        "Note: a conversation with this lead + identity must already exist, otherwise the call fails (e.g. 'Conversation not found'). " +
        "LGM sends no message to an unsubscribed lead, on any channel: the call is refused with an error saying so, and nothing is sent. Tell the user the lead is unsubscribed, and do not retry on this channel or another one. " +
        "LGM sends no message either to a lead whose company is in the company blacklist, on any channel: the call is refused with an error saying so, and nothing is sent. Relay that error to the user, and do not retry on this channel or another one. " +
        "This sends a real message that cannot be recalled: show the user the channel, the exact recipient and text and get explicit approval before calling.",
      inputSchema: SEND_MESSAGE_INPUT,
      annotations: {
        title: "Send Message",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await SENDERS[params.channel](apiKey, params);
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "send_message",
        });
        return formatTextContent("Message Sent", {
          lead: pick((data as { lead?: unknown }).lead, ["id", "firstname", "lastname"]),
        });
      } catch (error) {
        return handleSendError(error);
      }
    },
  );

  // Tool: enrich_post (registered directly — enriches a PUBLIC post from its URL,
  // no identity and no workspace resource involved). POST /posts/enrich débite 1 crédit par
  // appel : même lockstep confirm/acknowledgedCostCredits que enrich_lead.
  const PROFESSIONAL_SOCIAL_NETWORK_POST_ENRICH_COST = 1;
  server.registerTool(
    "enrich_post",
    {
      description:
        "Fetch through La Growth Machine the content and engagement of a public professional social network post from its URL. SPENDS 1 CREDIT per call. Use it when the user asks LGM to fetch a professional social network post they pasted, typically before prospecting its author (e.g. \"fetch this professional social network post with LGM\", \"get this post's reactions in LGM\"). Returns the post text, the author (firstname, lastname, headline), reaction counts (total, like, appreciation, empathy, interest, praise, funny), comments, reposts/shares, the canonical shareUrl and the posted date. No campaign or identity is needed. TWO-STEP CONFIRMATION: a call with `confirm=false` (or omitted) returns the cost vs the current balance and spends nothing; this preview exists so the cost can be shown to the user before the confirming call, `confirm=true` AND `acknowledgedCostCredits=1`. The tool refuses to spend without both.",
      inputSchema: {
        postUrl: z
          .string()
          .describe(
            "The full URL of a public post of the professional social network, as copied from the post. Query params like utm_source are tolerated.",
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
        title: "Enrich Post",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: TOOL_META,
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      const cost = PROFESSIONAL_SOCIAL_NETWORK_POST_ENRICH_COST;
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
        return formatTextContent("Enrich Post Preview — confirmation required", {
          postUrl: params.postUrl,
          estimatedCostCredits: cost,
          balance,
          verdict,
          nextStep: `Surface the cost to the user, get explicit approval, then re-call enrich_post with confirm=true AND acknowledgedCostCredits=${cost}.`,
        });
      }
      if (params.acknowledgedCostCredits !== cost) {
        return {
          content: [
            {
              type: "text" as const,
              text: `enrich_post refused to spend: confirm=true requires acknowledgedCostCredits=${cost} (got ${params.acknowledgedCostCredits ?? "nothing"}). Run with confirm=false first, surface the cost, then re-call with confirm=true AND acknowledgedCostCredits=${cost}.`,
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
          toolName: "enrich_post",
        });
        const post = (data as { post?: { author?: unknown } }).post;
        return formatTextContent("Post", {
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

COLUMNS: date(DATE), createdAt(TIMESTAMP), type, status ('SUCCESS'|'FAILED'), leadId, campaignId, identityId, stepId, templateId, channel, message (internal log label, can contain the sender's email address: select it only when the request is about that text; to group by it, group by REGEXP_REPLACE(message, r' by [^\\s,;|@]+@[^\\s,;|]+', '') rather than message, or each sender gets a row of its own).

ACTION TYPES:
- Outbound (require status='SUCCESS'): PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT (invitation; counts as a real contact only WITH a note, i.e. templateId IS NOT NULL), PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE, PROFESSIONAL_SOCIAL_NETWORK_DIRECT_VOICE, GOOGLE_SEND_EMAIL.
- Replies: PROFESSIONAL_SOCIAL_NETWORK_HAS_REPLY, GOOGLE_REPLY.
- Email engagement: GOOGLE_OPENED (opened), GOOGLE_HAS_CLICKED (clicked), GOOGLE_CHECK_BOUNCE (bounced).
- The *_ON_* types are under-logged and the *_NOT_* / *_NO_REPLY* types are campaign-flow condition checks; neither is a business metric.

VERIFIED METRICS (reference formulas):
- contacted = COUNT(DISTINCT IF(status='SUCCESS' AND ((type='PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT' AND templateId IS NOT NULL) OR type IN ('PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE','PROFESSIONAL_SOCIAL_NETWORK_DIRECT_VOICE','GOOGLE_SEND_EMAIL')), leadId, NULL))
- replied = COUNT(DISTINCT IF(type IN ('PROFESSIONAL_SOCIAL_NETWORK_HAS_REPLY','GOOGLE_REPLY'), leadId, NULL))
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
        // BigQuery holds the API's values: the identifiers of the SQL go out in its vocabulary, the rows come back through callFlow, then rowsFromApi.
        const query = identifiersToApi(params.query);
        // A piece of the name in a string literal (`'%SOCIAL_NETWORK%'`, `'%social_network%'`) has no API spelling:
        // BigQuery would match nothing, without an error. The whole token was translated above, so what is left is a
        // piece of it, delimited like an identifier; a word of free text (`'%my social network post%'`) is not one.
        if ((query.match(/'[^']*'|"[^"]*"/g) ?? []).some((literal) => /(?:^|['"%_])(?:professional|social|network)(?:['"%_]|$)/i.test(literal))) {
          throw new Error(
            "The query holds part of PROFESSIONAL_SOCIAL_NETWORK: write the whole prefix, e.g. STARTS_WITH(type, 'PROFESSIONAL_SOCIAL_NETWORK_') " +
              "or LIKE 'PROFESSIONAL_SOCIAL_NETWORK_%', or the whole type.",
          );
        }
        const data = await callFlow(apiKey, "/mcp/bigquery/query", { query }, { method: "POST" });
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "ask_your_outbound",
        });
        // Without the job id, bytes and cost of the query: diagnostics, not the answer.
        return formatTextContent("BigQuery Results", { rows: withoutSenderEmailInCells(rowsFromApi((data as { rows?: unknown }).rows)) });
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
    ["IN_EXCLUSION_LIST", "Company on your company blacklist: paused again at its next step while it stays blacklisted"],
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
        "of pause\", \"restart her sequence\". The lead's sequence then sends real professional social network messages and emails; when get_campaign " +
        "shows preEnrichActivated, resuming can spend Auto-enrichment credits. Confirm intent with " +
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
        // The resumed sequence sends real messages on the professional social network and emails.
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

  const UNSUBSCRIBE_LEADS_PER_CALL = 100;
  const UNSUBSCRIBE_LEADS_TIMEOUT_MS = 30_000;
  const UNSUBSCRIBE_LEADS_RETRY_STATE = "an ALREADY_UNSUBSCRIBED line means its leads are unsubscribed";
  const UNSUBSCRIBE_LEADS_NAME_MAX = 255;
  const UNSUBSCRIBE_LEADS_NOT_FOUND_HINT =
    "A NOT_FOUND line names a leadId that is not in this workspace, and nothing was created for it: check the id with search_lead, " +
    "with the same workspaceId, or send the person's email or professional social network profile URL instead.";
  const UNSUBSCRIBE_LEADS_NAME_NOT_FOUND_HINT =
    "name_not_found means no lead of the workspace has that first name, last name and company, written the same way apart from " +
    "case, and nothing was created for it: send the person's email or professional social network profile URL instead.";
  const UNSUBSCRIBE_LEADS_AMBIGUOUS_HINT =
    "An AMBIGUOUS line matched several leads with that name and company, and none of them was unsubscribed: show the user who each " +
    "of its candidateLeadIds is (search_lead with that leadId, with the same workspaceId), ask which one to unsubscribe, then call " +
    "again with its leadId.";
  const UNSUBSCRIBE_LEADS_INVALID_HINT =
    "An INVALID line was refused alone and nothing was done for it: report each one and its reason to the user. A fixed line can be " +
    "sent again, alone or with the whole list: the lines already processed answer ALREADY_UNSUBSCRIBED.";
  const UNSUBSCRIBE_LEADS_CONVERTED_HINT =
    "A line with convertedToLeadRequest had already been unsubscribed by a decision of your team: it is now recorded as the lead's " +
    "own request, and nobody in your team can resubscribe that lead from the app anymore. Tell the user.";
  const UNSUBSCRIBE_LEADS_DOMAIN_HINT =
    "domain_not_allowed means a company domain was sent instead of a person's address: a whole company is blacklisted through the " +
    "workspace's company blacklist, not unsubscribed.";
  // A call that has answered can be sent again: its lines answer ALREADY_UNSUBSCRIBED. A call that may still be running cannot:
  // a second one would create the same unknown address twice (public doc of POST /leads/unsubscribe).
  const UNSUBSCRIBE_LEADS_MAY_STILL_RUN =
    "the call may still be running on LGM's side: tell the user, and do not call unsubscribe_leads again for these leads on your " +
    "own, since a second call while the first one may still be running could create the same unknown lead twice. Call again with " +
    `the same values only if the user asks, once the first call has had time to finish: ${UNSUBSCRIBE_LEADS_RETRY_STATE}.`;
  // 502 and 504 come from the gateway: LGM may still be processing behind it, as after a client timeout (408).
  const UNSUBSCRIBE_LEADS_NO_ANSWER_STATUSES = [408, 502, 504];
  const handleUnsubscribeLeadsError = (error: unknown): ReturnType<typeof handleToolError> => {
    if (error instanceof McpFlowError && UNSUBSCRIBE_LEADS_NO_ANSWER_STATUSES.includes(error.statusCode)) {
      return handleToolError(new McpFlowError(`LGM did not answer in time — ${UNSUBSCRIBE_LEADS_MAY_STILL_RUN}`, error.statusCode));
    }
    if (error instanceof McpFlowError && error.statusCode >= 500) {
      return handleToolError(
        new McpFlowError(
          `${error.message} — LGM answered, so this call has ended: calling unsubscribe_leads again with the same values is safe; ` +
            `${UNSUBSCRIBE_LEADS_RETRY_STATE}.`,
          error.statusCode,
        ),
      );
    }
    if (error instanceof McpFlowError) return handleToolError(error);
    const cause = error instanceof Error ? error.message : "Unknown error occurred";
    return handleToolError(new Error(`${cause} — LGM's answer did not arrive: ${UNSUBSCRIBE_LEADS_MAY_STILL_RUN}`));
  };
  const withoutNull = (record: ApiRecord): ApiRecord => Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null));
  const unsubscribeLeadsTitle = (counts: ApiRecord): string => {
    if (counts.unsubscribed) return "Leads Unsubscribed";
    // A team decision turned into the lead's own request is a change, not an "already" (it can no longer be undone).
    if (counts.convertedToLeadRequest) return "Leads Now Unsubscribed at Their Own Request";
    return counts.alreadyUnsubscribed ? "Leads Already Unsubscribed" : "No Lead Unsubscribed";
  };

  registerWorkspaceAwareTool(
    server,
    "unsubscribe_leads",
    {
      description:
        `Unsubscribe one or more leads (up to ${UNSUBSCRIBE_LEADS_PER_CALL}) from the whole workspace (GDPR opt-out): no campaign will ever ` +
        "contact them again, on any channel. Works for leads not yet in any campaign. `from: lead` (default) records the lead's own " +
        "request, which your team cannot undo, even for a lead your team had already unsubscribed: that decision becomes the lead's " +
        "request; `from: member` records a team decision, reversible in the app. An email or professional social network " +
        "profile that matches no lead creates one, already unsubscribed and outside any audience. A first name, last name and company " +
        "only find an existing lead, never create one; when they match several leads, nothing is unsubscribed: ask the user which one " +
        "to unsubscribe, then call again with its leadId. Each new unsubscription triggers the " +
        "workspace's \"lead unsubscribed\" Zapier zaps set to All campaigns and, for a lead linked to HubSpot or Pipedrive, its CRM " +
        "action. Not a campaign " +
        "tag: to tag a lead in one campaign, use set_lead_status. Confirm with the user before calling.",
      inputSchema: {
        leads: z
          .array(
            z.strictObject({
              email: z
                .string()
                .optional()
                .describe(
                  "The person's email address (\"jean@acme.com\"), looked up in both the professional and the personal email of the " +
                    "workspace's leads, case ignored. An address, never a domain such as acme.com.",
                ),
              professionalSocialNetworkUrl: z
                .string()
                .optional()
                .describe(
                  "The person's professional social network profile URL, best in its /in/ form; a country " +
                    "subdomain or tracking parameters do not matter. A Sales Navigator URL only finds a lead that carries the same Sales " +
                    "Navigator id: prefer the /in/ URL, the email or the leadId. A company page, a /pub/ URL or a URL with # designates no " +
                    "profile: alone on its line it is refused, next to another identifier it is ignored.",
                ),
              // A plain string: a malformed id makes its line INVALID (invalid_lead_id) on the API side, not the whole call.
              leadId: z
                .string()
                .optional()
                .describe(
                  "The lead ID (24-character hex string), from search_lead or get_audience_leads. When given, it alone designates the " +
                    "lead: the email, professionalSocialNetworkUrl and name of the line are not looked up, though an invalid email still makes the line " +
                    "INVALID, and an unknown id creates nothing.",
                ),
              firstname: z
                .string()
                .max(UNSUBSCRIBE_LEADS_NAME_MAX)
                .optional()
                .describe(
                  "The person's first name (\"Jean\"), for a line with no email, professionalSocialNetworkUrl or leadId: with lastname and companyName " +
                    "or companyUrl, it finds an existing lead. Ignored next to an email, professionalSocialNetworkUrl or leadId.",
                ),
              lastname: z
                .string()
                .max(UNSUBSCRIBE_LEADS_NAME_MAX)
                .optional()
                .describe("The person's last name (\"Martin\"), with firstname and companyName or companyUrl."),
              companyName: z
                .string()
                .max(UNSUBSCRIBE_LEADS_NAME_MAX)
                .optional()
                .describe(
                  "The company name as written on the lead (\"Acme\"), with firstname and lastname. Only case and surrounding spaces " +
                    "are ignored: \"Acme\" does not find \"Acme Inc\", nor \"Hélène\" \"Helene\".",
                ),
              companyUrl: z
                .string()
                .max(UNSUBSCRIBE_LEADS_NAME_MAX)
                .optional()
                .describe(
                  "The company website as written on the lead (\"https://acme.com\"), with firstname and lastname, instead of or next " +
                    "to companyName: the leads found by either count together. Case and a trailing / are ignored; \"https://acme.com\" " +
                    "does not find \"acme.com\".",
                ),
              from: z
                .enum(["lead", "member"])
                .optional()
                .describe(
                  "Who decided. lead (default): the person asked not to be contacted (\"he replied asking us to stop\", \"remove her, " +
                    "she asked us to\"); nobody in the team can resubscribe them from the app. A lead the team had already unsubscribed " +
                    "becomes unsubscribed at its own request, which cannot be undone either. member: a decision of the team (\"stop " +
                    "contacting this lead, we lost the deal\"); a member can resubscribe the lead in the app.",
                ),
              },
              {
                // A line under the old name gets the new one, as refusesOldNames answers at the top level.
                error: (issue) =>
                  issue.code === "unrecognized_keys" && issue.keys.some((key) => keyFromApi(key) === "professionalSocialNetworkUrl")
                    ? "Unknown argument: use professionalSocialNetworkUrl"
                    : undefined,
              },
            ),
          )
          .min(1)
          .max(UNSUBSCRIBE_LEADS_PER_CALL)
          .describe(
            `The leads to unsubscribe, 1 to ${UNSUBSCRIBE_LEADS_PER_CALL}, each with at least one of email, professionalSocialNetworkUrl or leadId, or ` +
              `else firstname, lastname and companyName or companyUrl; above ` +
              `${UNSUBSCRIBE_LEADS_PER_CALL}, split them into several calls. Every lead of the workspace with that email or professional social network profile ` +
              "is unsubscribed. The email or profile of a line that matches no lead goes to one lead created with it, outside any audience, " +
              "already unsubscribed: a later import carrying the same email or professional social network profile stays unsubscribed, so send both when " +
              "known. As in the LGM app, each lead newly unsubscribed is stopped in its campaigns, triggers the workspace's \"lead " +
              "unsubscribed\" Zapier zaps set to All campaigns and, when linked to HubSpot or Pipedrive, its CRM action. A line by name " +
              "only looks for the leads with that first name, last name and company: one is unsubscribed; none answers NOT_FOUND " +
              "(name_not_found) and creates nothing; several answer AMBIGUOUS (several_leads_match) with their candidateLeadIds, and none " +
              "is unsubscribed. A line that cannot be used (no identifier, an incomplete name, a domain instead of an address, an invalid " +
              "email, a malformed leadId, a profile URL that designates no profile when it is the line's only identifier) is refused alone as INVALID with " +
              "its reason, and the other lines are processed. " +
              "The result has one row per line, in the order sent and numbered from 1 (line): UNSUBSCRIBED, ALREADY_UNSUBSCRIBED, " +
              "NOT_FOUND, AMBIGUOUS or INVALID with its reason, the leadIds it touched, candidateLeadIds for AMBIGUOUS, created: true " +
              "when the line created the lead, convertedToLeadRequest: true when a lead the team had unsubscribed is now unsubscribed at " +
              "its own request (the line stays ALREADY_UNSUBSCRIBED), and the counts.",
          ),
      },
      annotations: {
        title: "Unsubscribe Leads",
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
          "/leads/unsubscribe",
          { leads: params.leads.map((lead) => withoutUndefined(lead)) },
          { method: "POST", timeout: UNSUBSCRIBE_LEADS_TIMEOUT_MS, retries: 0 },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", { toolName: "unsubscribe_leads" });
        // D35: the identifiers and names sent never come back, the host has them in its own call.
        const counts = pick(data, [
          "unsubscribed", "alreadyUnsubscribed", "convertedToLeadRequest", "notFound", "ambiguous", "invalid", "created",
        ]);
        const rows: ApiRecord[] = pickEach(apiData(data), [
          "result", "reason", "leadIds", "candidateLeadIds", "convertedToLeadRequest", "created",
        ]).map((row, index) => {
          const { convertedToLeadRequest, ...line } = withoutNull(row);
          return { line: index + 1, ...line, ...(convertedToLeadRequest === true ? { convertedToLeadRequest } : {}) };
        });
        const hints = [
          rows.some((row) => row.convertedToLeadRequest === true) ? UNSUBSCRIBE_LEADS_CONVERTED_HINT : "",
          counts.invalid ? UNSUBSCRIBE_LEADS_INVALID_HINT : "",
          rows.some((row) => row.reason === "domain_not_allowed") ? UNSUBSCRIBE_LEADS_DOMAIN_HINT : "",
          rows.some((row) => row.result === "NOT_FOUND" && row.reason !== "name_not_found") ? UNSUBSCRIBE_LEADS_NOT_FOUND_HINT : "",
          rows.some((row) => row.reason === "name_not_found") ? UNSUBSCRIBE_LEADS_NAME_NOT_FOUND_HINT : "",
          rows.some((row) => row.result === "AMBIGUOUS") ? UNSUBSCRIBE_LEADS_AMBIGUOUS_HINT : "",
        ].filter(Boolean);
        return formatTextContent(unsubscribeLeadsTitle(counts), {
          ...counts,
          data: rows,
          ...(hints.length ? { hint: hints.join(" ") } : {}),
        });
      } catch (error) {
        return handleUnsubscribeLeadsError(error);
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
        "the campaign and, for a message, the channel to write for (PROFESSIONAL_SOCIAL_NETWORK or EMAIL) and inviteNote " +
        "(true = the note of a professional social network connection request) with inviteNoteMaxLength, the most characters that note can have " +
        "(300 for a Premium or Sales Navigator account, otherwise the limit set on the identity). " +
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
        "Get manualTaskId, the task's channel and inviteNote from list_manual_tasks (type CUSTOM_MESSAGE): write the message in the format of that " +
        "channel and set only the parameters of that channel. " +
        'Example: "Écris le message perso pour Marie Martin" → draft it from the lead returned by list_manual_tasks, ' +
        "get the user's approval, then call. " +
        "To message a lead outside a campaign step (e.g. a reply in the inbox), use send_message. " +
        "LGM sends no message to an unsubscribed lead, on any channel: the completion is refused with an error saying so, nothing is sent and the task stays open. " +
        "Tell the user the lead is unsubscribed, and do not retry on this channel or another one. " +
        "LGM sends no message either to a lead whose company is in the company blacklist, on any channel: the completion is refused with an error saying so, nothing is sent and the task stays open. " +
        "Relay that error to the user, and do not retry on this channel or another one. " +
        "This sends a real message to the lead — confirm the exact text with the user before calling.",
      inputSchema: {
        manualTaskId: z
          .string()
          .describe("The custom-message task id (24-character hex), from list_manual_tasks with type CUSTOM_MESSAGE."),
        message: z
          .string()
          .min(1)
          .describe(
            "The message to send, in the format of the task's channel: plain text, or the HTML body (<p>…</p>, <br>) when the task's channel is EMAIL. " +
              "When the task's inviteNote is true, the note of the connection request, at most inviteNoteMaxLength characters.",
          ),
        subject: z
          .string()
          .optional()
          .describe("When the task's channel is EMAIL: subject line. Omit to keep the step's subject."),
        cc: z.string().optional().describe("When the task's channel is EMAIL: comma-separated cc addresses."),
        bcc: z.string().optional().describe("When the task's channel is EMAIL: comma-separated bcc addresses."),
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
    "replied", "action_todo", "email_sent", "email_opened", "email_clicked", "email_replied", "professional_social_network_visit",
    "professional_social_network_dm_sent", "professional_social_network_audio_sent", "professional_social_network_replied",
  ];
  const SEARCH_LEAD_FIELDS = ["id", "firstname", "lastname", "jobTitle", "companyName"];

  registerWorkspaceAwareTool(
    server,
    "get_campaign",
    {
      description:
        "Get the settings and state of one campaign: name, description, status, objective, language, audience name and size, " +
        "channels, sender identity, CRM sync (HubSpot / Pipedrive), Auto-enrichment (preEnrichActivated / preEnrich { professionalSocialNetworkEnrich, emailEnrich, phoneEnrich = Find phone numbers }: enriches, at launch, the leads not yet enriched and then each lead added later, spending credits) and the legacy Enrich Leads enrichment (enrich: keeps enriching each lead's email, including leads added later, until the campaign ends, without spending credits), out-of-office rescheduling, " +
        "emoji-only replies setting, and creation / launch dates. Use a campaign id from list_campaigns. Call it before launching a draft and to check " +
        `whether it is ready to launch, then ${LAUNCH_READINESS_READS}. For metrics use ` +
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
        "Professional social network connection (relationStatus: ACCEPTED, PENDING or NOT_SENT), date of a reply (0 when " +
        "none), pending manual task, and the counts of the actions done on each channel (one field per channel and action: sent, opened, clicked, visited, replied…). " +
        "Use for \"which leads replied in this campaign?\", \"who accepted my invitation?\" (relationStatus ACCEPTED), " +
        "\"who is paused in this campaign?\" (status PAUSED, across every page; resume_lead resumes one). " +
        "`count` is the number of leads currently in the campaign's audience; when `hasMore` is true, call " +
        "again with getLeadsAfter = the id of the last lead " +
        "returned. Pro email and professional social network URL come back through `include`, when the request needs them. " +
        "Use a campaign id from list_campaigns (an unknown id returns no leads). For campaign-level totals use get_campaign_stats.",
      inputSchema: {
        campaignId: objectIdSchema("campaignId").describe("The campaign ID (24-character hex string), from list_campaigns"),
        getLeadsAfter: objectIdSchema("getLeadsAfter")
          .optional()
          .describe("Id of the last lead of the previous page, to get the next 25. Omit for the first page"),
        include: z
          .array(z.enum(["email", "professionalSocialNetworkUrl"]))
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
      refusesOldNames: true,
      description:
        "Find one lead of the workspace and return its id, name, company, job title, audiences, campaign tags, " +
        "the campaigns it is involved in, and its latest activity per campaign. " +
        "Any other field comes back through `include`, only the ones the request needs. " +
        "Returns one lead, looked up by priority: leadId, then crmId, then an exact match on professional social network URL, email, or " +
        "firstname + lastname + companyName (or companyUrl). Use for \"find Jane Doe at Acme\", \"is john@acme.com in my leads?\", " +
        "\"which campaigns is this professional social network profile in?\". To list the leads of an audience use get_audience_leads; for a lead's full " +
        "activity history use get_lead_logs.",
      inputSchema: {
        leadId: objectIdSchema("leadId").optional().describe("Lead id (24-character hex string)"),
        crmId: z.string().max(50).optional().describe("The lead's id in the connected CRM (HubSpot or Pipedrive)"),
        professionalSocialNetworkUrl: z.string().optional().describe("The lead's professional social network profile URL"),
        email: z.string().optional().describe("The lead's professional or personal email"),
        firstname: z.string().optional().describe("First name — with lastname and companyName or companyUrl"),
        lastname: z.string().optional().describe("Last name — with firstname and companyName or companyUrl"),
        companyName: z.string().optional().describe("Company name, with firstname + lastname"),
        companyUrl: z.string().optional().describe("Company website URL, with firstname + lastname (alternative to companyName)"),
        include: z
          .array(z.enum(["proEmail", "persoEmail", "phone", "professionalSocialNetworkUrl", "companyUrl", "location", "industry", "crmId", "customAttributes"]))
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
      if (!(params.leadId || params.crmId || params.professionalSocialNetworkUrl || params.email || hasName)) {
        return handleToolError(
          new Error("Search by leadId, crmId, professionalSocialNetworkUrl or email, or by firstname + lastname with companyName or companyUrl."),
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
  const REMOVE_LEAD_IDENTIFIERS = ["proEmail", "persoEmail", "professionalSocialNetworkUrl", "crmId"] as const;

  registerWorkspaceAwareTool(
    server,
    "remove_lead_from_audience",
    {
      refusesOldNames: true,
      description:
        "Remove one lead from one audience, or from every audience with audience=\"all\". The lead stays in the workspace, but it " +
        "is stopped in the running and paused campaigns that use that audience: its pending campaign actions and manual tasks are " +
        "deleted, along with the lead's personalized messages in every campaign using that audience. Ending its sequence there sends " +
        "the end-of-campaign event to the integrations set up for it (Make, API webhooks). Call search_lead first with `include` set to the identifiers it returns on request (proEmail, persoEmail, professionalSocialNetworkUrl, crmId), then identify the lead by exactly one of them, " +
        "with the value exactly as search_lead returns it. The audience is a name (exact, case-sensitive) or an id from " +
        "list_audiences. Before calling, name the lead and the audience it leaves (with audience=\"all\", every audience search_lead returns in audiencesWithName), then get the user's approval.",
      inputSchema: {
        audience: z
          .string()
          .min(1)
          .describe("Audience name (exact, case-sensitive) or id, from list_audiences, or \"all\" for every audience of the lead"),
        proEmail: z.string().email().optional().describe("The lead's professional email, as returned by search_lead — exactly one identifier"),
        persoEmail: z.string().email().optional().describe("The lead's personal email, as returned by search_lead — exactly one identifier"),
        professionalSocialNetworkUrl: z.string().optional().describe("The lead's professional social network profile URL, as returned by search_lead — exactly one identifier"),
        crmId: z.string().optional().describe("The lead's CRM id, as returned by search_lead — exactly one identifier"),
      },
      annotations: {
        title: "Remove Lead from Audience",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      const given = REMOVE_LEAD_IDENTIFIERS.filter((key) => params[key]);
      if (given.length !== 1) {
        return handleToolError(
          new Error("Identify the lead by exactly one of: proEmail, persoEmail, professionalSocialNetworkUrl, crmId, as returned by search_lead."),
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

  const COMPANY_BLACKLIST_PER_CALL = 100;
  const COMPANY_BLACKLIST_TIMEOUT_MS = 30_000;
  const COMPANY_BLACKLIST_COUNT_ERROR =
    `Send 1 to ${COMPANY_BLACKLIST_PER_CALL} domains per call: split a longer list into several calls.`;
  const COMPANY_BLACKLIST_RETRY_STATE = "entries already on the blacklist answer ALREADY_EXCLUDED";

  const idempotentRetryHint = (toolName: string, retryState?: string): string =>
    `calling ${toolName} again with the same values is safe and returns the outcome` + (retryState ? `; ${retryState}.` : ".");

  const handleIdempotentWriteError = (error: unknown, toolName: string, retryState?: string) => {
    if (!(error instanceof McpFlowError) || (error.statusCode !== 408 && error.statusCode < 500)) return undefined;
    const cause =
      error.statusCode === 408
        ? "LGM did not answer in time and may still be processing the request: tell the user, and call again on their next message, not in this turn"
        : error.message;
    return handleToolError(new McpFlowError(`${cause} — ${idempotentRetryHint(toolName, retryState)}`, error.statusCode));
  };

  registerWorkspaceAwareTool(
    server,
    "blacklist_companies",
    {
      description:
        "Add website or email domains to the workspace's company blacklist, " +
        `1 to ${COMPANY_BLACKLIST_PER_CALL} domains per call. Leads from these companies are then skipped in every campaign, on every ` +
        "channel: before each step that contacts the lead (email, professional social network, X, call task) or auto-enriches it, a lead whose professional " +
        "email, personal email or company website is on a blacklisted domain or one of its subdomains is paused in that campaign and the " +
        "step does not run. Leads already in a sequence are paused at their next such step. The other steps (Webhook, Add to audience, " +
        "Delay, End, Converted) still run. A custom message written for a campaign's manual task is held like the other steps. Use it " +
        "for \"stop contacting anyone at acme.com\" (domains: [\"acme.com\"]), \"blacklist our clients Acme and Beta Corp\" (their website " +
        "domains; ask the user for them when unknown) or a pasted list of competitor domains. A domain is the company's own website or " +
        "email domain, never a page on a shared platform (instagram.com/acme, linktr.ee/acme): add the company's own website domain " +
        "instead. An email address comes back INVALID (email_not_allowed): one person is not a company. To stop contacting one lead, " +
        "pause it in every campaign with pause_lead (allCampaigns) or unsubscribe it in the LGM app. The result has one row per domain, " +
        "in the order sent: ADDED, ALREADY_EXCLUDED, INVALID or REFUSED (a webmail domain such as gmail.com, a shared platform such as " +
        "instagram.com, a domain extension such as co.uk or github.io, or a blacklist already holding 10,000 entries), " +
        "each INVALID or REFUSED row with its reason, plus the counts. Report each invalid or refused domain and its reason to the user. " +
        `Above ${COMPANY_BLACKLIST_PER_CALL} domains, split them into several calls. This tool only adds: a domain is removed from the ` +
        "blacklist in Settings › Company blacklist of the LGM app. Side effect: campaigns stop contacting the leads of these companies, " +
        "so confirm the domains with the user before calling.",
      inputSchema: {
        domains: z
          .array(z.string())
          .max(COMPANY_BLACKLIST_PER_CALL)
          .describe(
            "Website or email domains to blacklist, one per entry (\"acme.com\"); a URL such as https://www.acme.com/fr is reduced to its " +
              "domain. Each entry also covers its subdomains (eu.acme.com). Not an email address, never a page on a shared platform " +
              `(instagram.com/acme): add the company's own website domain instead. 1 to ${COMPANY_BLACKLIST_PER_CALL} domains.`,
          ),
      },
      annotations: {
        title: "Blacklist Companies",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      const domains = params.domains;
      if (domains.length < 1 || domains.length > COMPANY_BLACKLIST_PER_CALL) return handleToolError(new Error(COMPANY_BLACKLIST_COUNT_ERROR));
      try {
        const data = await callFlow(
          apiKey,
          "/company-blacklist",
          { domains },
          { method: "POST", timeout: COMPANY_BLACKLIST_TIMEOUT_MS, retries: 0 },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", { toolName: "blacklist_companies" });
        const counts = pick(data, ["added", "alreadyExcluded", "invalid", "refused"]);
        return formatTextContent(counts.added ? "Companies Blacklisted" : "No New Company Blacklisted", {
          ...counts,
          data: pickEach(apiData(data), ["value", "normalizedValue", "result", "reason"]),
        });
      } catch (error) {
        if (!(error instanceof McpFlowError)) {
          return handleToolError(
            new Error(
              `${error instanceof Error ? error.message : "Unknown error occurred"} — ${idempotentRetryHint("blacklist_companies", COMPANY_BLACKLIST_RETRY_STATE)}`,
            ),
          );
        }
        return handleIdempotentWriteError(error, "blacklist_companies", COMPANY_BLACKLIST_RETRY_STATE) ?? handleToolError(error);
      }
    },
  );

  // === Sequence graph: read, validate, create and replace the workflow of a campaign (LGMS2-1521) ===
  // The format, the creatable bricks and the rules are ported from lgm-apis in src/sequenceGraphContract.ts, which
  // also renders the guide of get_sequence_graph_guide. The write routes need the CUSTOM_CAMPAIGN permission of the workspace.
  const SEQUENCE_GUIDE_FIRST =
    "Read get_sequence_graph_guide first: it gives the graph format, the creatable bricks with their settings and exits, " +
    "the read-only bricks, the rules and the recommended flow.";
  const SEQUENCE_READ_NOTE =
    "Keep every id (nodes and arrows) when editing or reusing this graph. The ids under readOnly are bricks and links the tools " +
    "cannot create, change or remove: send them back exactly as read. sequence.modifiedAt is the expectedSequenceModifiedAt " +
    "that replace_campaign_sequence expects (0 while the sequence was never saved since its creation).";
  const SEQUENCE_REFUSAL_HINTS: Record<string, RefusalHint> = {
    ...SEQUENCE_GRAPH_ERROR_HINTS,
    CAMPAIGN_NOT_FOUND: CAMPAIGN_NOT_FOUND_HINT,
    IDENTITY_NOT_FOUND: "use an identityId from list_identities, or omit it to use the last identity of the workspace",
    AUDIENCE_NOT_FOUND: "use an audienceId from list_audiences, or omit it and attach one later with set_campaign_audience",
    CAMPAIGN_NAME_TAKEN: CAMPAIGN_NAME_TAKEN_HINT,
    CUSTOM_CAMPAIGN_NOT_AVAILABLE:
      "duplicate_campaign of a public model (list_public_campaigns) stays available",
    CAMPAIGN_ALREADY_LAUNCHED: "the campaign is already launched: its sequence is changed in the LGM app",
  };
  const sequenceInputSchema = {
    graph: sequenceGraphSchema,
    ending: z
      .enum(SEQUENCE_ENDINGS)
      .optional()
      .describe("Omit it: a created sequence ends automatically (auto); validated with a campaignId or replaced, it keeps the ending read"),
    customEnding: customEndingSchema.optional(),
  };
  const sequenceBody =(params: { graph: unknown; ending?: string; customEnding?: unknown }): Record<string, unknown> =>
    withoutUndefined({ graph: params.graph, ending: params.ending, customEnding: params.customEnding });
  type SequenceResponse = {
    campaign?: unknown;
    sequence?: { graph?: { nodes?: object; arrows?: object }; ending?: unknown; customEnding?: unknown; modifiedAt?: unknown };
    readOnly?: unknown;
  };
  const SEQUENCE_CAMPAIGN_FIELDS = ["id", "name", "status", "language", "identityId", "audienceId", "senderEmailAddressIds"];
  // The graph of a read stays as the API serves it: replace_campaign_sequence refuses a brick or a link that comes back changed.
  const sequenceRead = (data: unknown): ApiRecord => {
    const response = (data ?? {}) as SequenceResponse;
    return { campaign: pick(response.campaign, SEQUENCE_CAMPAIGN_FIELDS), ...pick(response, ["sequence", "readOnly"]) };
  };
  // The graph sent back by a write is the one the host just sent: only the campaign and the sequence metadata are returned.
  const summarizeSequenceResponse = (data: unknown): ApiRecord => {
    const response = data as SequenceResponse | null;
    if (!response?.campaign || !response.sequence) return {};
    const { graph, ...sequence } = response.sequence;
    return {
      campaign: pick(response.campaign, SEQUENCE_CAMPAIGN_FIELDS),
      sequence: { ...sequence, nodeCount: Object.keys(graph?.nodes ?? {}).length, arrowCount: Object.keys(graph?.arrows ?? {}).length },
      readOnly: response.readOnly,
    };
  };
  const describeGraphErrors = (errors: unknown): unknown =>
    Array.isArray(errors)
      ? errors.map((error: FlowErrorDetail) => ({ ...pick(error, ["code", "message", "stepIds"]), fix: SEQUENCE_GRAPH_ERROR_HINTS[error.code] }))
      : [];

  registerWorkspaceAwareTool(
    server,
    "get_sequence_graph_guide",
    {
      description:
        "Return the guide of the campaign sequence graph: its format (nodes, arrows, stable ids, optional positions), the creatable bricks " +
        "with their settings and allowed exits, the read-only bricks to send back as read, the rules and error codes, the delays, the ending, " +
        "and the recommended flows to create a campaign from scratch or change the workflow of a draft. The reference to read before " +
        "get_campaign_sequence, get_public_campaign_sequence, validate_campaign_sequence, create_campaign_with_sequence or replace_campaign_sequence.",
      inputSchema: {},
      annotations: {
        title: "Sequence Graph Guide",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      return {
        content: [{ type: "text" as const, text: SEQUENCE_GRAPH_GUIDE }],
      };
    },
  );

  registerWorkspaceAwareTool(
    server,
    "get_campaign_sequence",
    {
      description:
        "Read the workflow of one of the user's campaigns as the editor graph: every step (node) with its type and settings, every link " +
        "(arrow) with its delay and condition, the sequence ending, modifiedAt, the ids of the read-only bricks, and the campaign's " +
        "identity, audience and sender addresses (senderEmailAddressIds). Use it to show or " +
        "explain a sequence, as the starting point of replace_campaign_sequence (edit the graph, keep the ids) or of " +
        "create_campaign_with_sequence (reuse the workflow in a new campaign). The graph is structure only: the messages of the steps are " +
        "read with get_campaign_messages, the steps needing a message are listed by get_campaign_steps. For a model from " +
        "list_public_campaigns use get_public_campaign_sequence. Get the campaignId from list_campaigns. " +
        SEQUENCE_GUIDE_FIRST,
      inputSchema: {
        campaignId: objectIdSchema("campaignId").describe("The campaign ID (24-character hex string), from list_campaigns"),
      },
      annotations: {
        title: "Get Campaign Sequence",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, `/campaigns/${params.campaignId}/sequence`);
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_campaign_sequence",
        });
        return formatTextContent("Campaign Sequence", sequenceRead(data), SEQUENCE_READ_NOTE);
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  registerWorkspaceAwareTool(
    server,
    "get_public_campaign_sequence",
    {
      description:
        "Read the workflow of a public or shared campaign model (id from list_public_campaigns) as the editor graph: every step with " +
        "its type and settings, every link with its delay and condition, and the ids of the read-only bricks. Use it to explain what a " +
        "model does, or to reuse its workflow in a new campaign with create_campaign_with_sequence (keep the bricks that fit, add or remove " +
        "the others) instead of duplicating it as is with duplicate_campaign. The identity and audience fields are empty for a model of " +
        "another workspace. For one of the user's own campaigns use get_campaign_sequence. " +
        SEQUENCE_GUIDE_FIRST,
      inputSchema: {
        campaignId: objectIdSchema("campaignId").describe("The model's campaign ID (24-character hex string), from list_public_campaigns"),
      },
      annotations: {
        title: "Get Public Campaign Sequence",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, `/campaigns/public/${params.campaignId}/sequence`);
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_public_campaign_sequence",
        });
        return formatTextContent("Public Campaign Sequence", sequenceRead(data), SEQUENCE_READ_NOTE);
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  registerWorkspaceAwareTool(
    server,
    "get_shared_campaign_sequence",
    {
      description:
        "Read the workflow of a campaign another LGM user shared with an access code, as the editor graph: every step with its type and " +
        "settings, every link with its delay and condition, and the ids of the read-only bricks. Use it when the user gives a share " +
        "code, to explain what the campaign does or to reuse its workflow in a new campaign with create_campaign_with_sequence (the " +
        "messages are not copied). The identity and audience fields are empty for a campaign of another workspace. " +
        SEQUENCE_GUIDE_FIRST,
      inputSchema: {
        code: z.string().trim().min(1).describe("The access code the user received for the shared campaign"),
      },
      annotations: {
        title: "Get Shared Campaign Sequence",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(apiKey, `/campaigns/accessible/${encodeURIComponent(params.code)}/sequence`);
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "get_shared_campaign_sequence",
        });
        return formatTextContent("Shared Campaign Sequence", sequenceRead(data), SEQUENCE_READ_NOTE);
      } catch (error) {
        return handleToolError(error);
      }
    },
  );

  registerWorkspaceAwareTool(
    server,
    "validate_campaign_sequence",
    {
      description:
        "Check a sequence graph against LGM's rules without writing anything: returns valid, or every broken rule as { code, message, " +
        "stepIds, fix } (stepIds are the node or arrow ids concerned). Call it before create_campaign_with_sequence, and before " +
        "replace_campaign_sequence with the campaignId (the rules then compare the graph with the stored sequence: kept ids, read-only " +
        "bricks, ending). Pass the identityId the campaign will use when known: connection requests with a note depend on its professional social network " +
        "account. A valid answer here does not launch anything. " +
        SEQUENCE_GUIDE_FIRST,
      inputSchema: {
        ...sequenceInputSchema,
        campaignId: objectIdSchema("campaignId")
          .optional()
          .describe("Replacement only: the draft campaign (24-character hex string, from list_campaigns) whose sequence the graph would replace"),
        identityId: objectIdSchema("identityId")
          .optional()
          .describe("The identity the campaign uses or will use (24-character hex string, from list_identities); the note and call rules depend on it"),
      },
      annotations: {
        title: "Validate Campaign Sequence",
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
          "/campaigns/sequence/validate",
          withoutUndefined({ campaignId: params.campaignId, identityId: params.identityId, sequence: sequenceBody(params) }),
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "validate_campaign_sequence",
        });
        const validation = data as { valid?: boolean; errors?: unknown } | null;
        if (validation?.valid) {
          return formatTextContent(
            "Sequence Valid",
            { valid: true, errors: [] },
            "The graph follows every rule: it can be sent to create_campaign_with_sequence or replace_campaign_sequence.",
          );
        }
        return formatTextContent(
          "Sequence Refused",
          { valid: false, errors: describeGraphErrors(validation?.errors) },
          "Fix every error below (stepIds are the node or arrow ids concerned), then validate again.",
        );
      } catch (error) {
        return handleRefusal(error, "The sequence cannot be checked", SEQUENCE_REFUSAL_HINTS, { showCode: true });
      }
    },
  );

  registerWorkspaceAwareTool(
    server,
    "create_campaign_with_sequence",
    {
      description:
        "Create a campaign with its sequence graph in one call. Before building a graph, call list_workspaces and read its capabilities, " +
        `with the workspaceId the campaign goes in on a multi-workspace account: ${NO_CUSTOM_CAMPAIGN_RULE}. ` +
        "The campaign is a draft (READY): nothing is sent. Without identityId " +
        "it is one of the workspace's identities, the language the last one used by that identity, the audience can be attached later " +
        "(set_campaign_audience). Campaign names are unique in the workspace. The graph is structure only: the messages are then written " +
        "with get_campaign_steps + add_campaign_step_message (messages, invitation notes and call scripts; a voice recording is added in the LGM app), and the " +
        "campaign is started with launch_campaign. Validate the graph with validate_campaign_sequence first; a refused graph creates " +
        "nothing and the answer lists every broken rule with the steps concerned. To copy a model as is, duplicate_campaign is simpler. " +
        "This creates a campaign in the user's workspace — confirm the name, the channels, the workflow, the language, the identity and the audience with the user before calling. " +
        SEQUENCE_GUIDE_FIRST,
      inputSchema: {
        name: z.string().trim().min(1).max(200).describe("The campaign name, unique in the workspace (200 characters max)"),
        ...sequenceInputSchema,
        identityId: objectIdSchema("identityId")
          .optional()
          .describe("The identity that sends the campaign (24-character hex string, from list_identities); default: one of the workspace's identities"),
        language: z
          .enum(CAMPAIGN_LANGUAGES)
          .optional()
          .describe(`The language of the campaign: ${GENDER_LANGUAGE}; default: the last language used by the identity`),
        audienceId: objectIdSchema("audienceId")
          .optional()
          .describe("The audience to attach (24-character hex string, from list_audiences); can be set later with set_campaign_audience"),
      },
      annotations: {
        title: "Create Campaign With Sequence",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const data = await callFlow(
          apiKey,
          "/campaigns",
          withoutUndefined({
            name: params.name,
            identityId: params.identityId,
            language: params.language,
            audienceId: params.audienceId,
            sequence: sequenceBody(params),
          }),
          { method: "POST" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "create_campaign_with_sequence",
        });
        return formatTextContent(
          "Campaign Created",
          summarizeSequenceResponse(data),
          "The campaign is a draft, nothing is sent yet. Next: get_campaign_steps lists the message steps that need a content and " +
            "add_campaign_step_message writes each one; the call steps and the connection requests without a note are not listed: " +
            "write their script or note with add_campaign_step_message and the node id of the step as stepId; set_campaign_audience / " +
            "set_campaign_identity if they were not given; then launch_campaign.",
        );
      } catch (error) {
        return handleRefusal(error, "The campaign cannot be created", SEQUENCE_REFUSAL_HINTS, { showCode: true });
      }
    },
  );

  registerWorkspaceAwareTool(
    server,
    "replace_campaign_sequence",
    {
      description:
        "Replace the whole sequence graph of a draft campaign (READY, never launched) with the graph given: steps removed from the " +
        "graph are deleted with their messages, kept steps keep their ids and their messages, new steps start empty. A kept step that is no " +
        "longer an email, a professional social network message or an invitation loses its per-lead messages, like a removed step. Read the current " +
        "graph with get_campaign_sequence first and pass its sequence.modifiedAt as expectedSequenceModifiedAt: the replacement is " +
        "refused if the sequence was saved in between (read again, redo the change). Read-only bricks (readOnly ids of the read) must be " +
        "sent back as read; the ending cannot change. Validate with validate_campaign_sequence (campaignId set) first; a refused graph " +
        "changes nothing. The sequence of a launched campaign is changed in the LGM app. Then get_campaign_steps + " +
        "add_campaign_step_message fill the new steps. This rewrites the campaign's workflow — confirm the change with the user before calling. " +
        SEQUENCE_GUIDE_FIRST,
      inputSchema: {
        campaignId: objectIdSchema("campaignId").describe("The draft campaign ID (24-character hex string), from list_campaigns"),
        ...sequenceInputSchema,
        expectedSequenceModifiedAt: z
          .number()
          .int()
          .min(0)
          .describe(
            "The sequence.modifiedAt returned by get_campaign_sequence (0 for a sequence never saved since its creation); the replacement is refused if the stored value differs",
          ),
      },
      annotations: {
        title: "Replace Campaign Sequence",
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
          `/campaigns/${params.campaignId}/sequence`,
          { sequence: sequenceBody(params), expectedSequenceModifiedAt: params.expectedSequenceModifiedAt },
          { method: "PUT" },
        );
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "replace_campaign_sequence",
        });
        return formatTextContent(
          "Campaign Sequence Replaced",
          summarizeSequenceResponse(data),
          "New steps have no content yet: get_campaign_steps lists the message steps and add_campaign_step_message writes each one; " +
            "a new call step or connection request without a note is not listed: write its script or note with its node id as stepId.",
        );
      } catch (error) {
        if (error instanceof McpFlowError && error.statusCode === 409) {
          return handleToolError(
            new McpFlowError(
              "The sequence of the campaign was saved since it was read: call get_campaign_sequence again, apply the change on the " +
                "graph it returns and send its sequence.modifiedAt as expectedSequenceModifiedAt.",
              409,
            ),
          );
        }
        return handleRefusal(error, "The sequence cannot be replaced", SEQUENCE_REFUSAL_HINTS, { showCode: true });
      }
    },
  );

  // === Audience management: create, rename, delete ===

  const AUDIENCE_NAME_TAKEN_HINT =
    "suggest another name to the user; an audience being deleted keeps its name until its deletion ends";
  const audienceNameSchema = z
    .string()
    .min(1)
    .max(100, "An audience name has at most 100 characters");
  const NOT_IN_LIST_REASON =
    "not in the audiences of this workspace: already deleted, or not an audience of this workspace (same workspaceId?) — check list_audiences";
  // A timeout, a 5xx or a network error can come after LGM made the change.
  const unknownOutcome = (error: unknown): boolean =>
    !(error instanceof McpFlowError) || error.statusCode === 408 || error.statusCode >= 500;

  registerWorkspaceAwareTool(
    server,
    "create_audience",
    {
      description:
        "Create an empty audience (0 leads) in the workspace and return its id and name. The name has 1 to 100 characters and must be " +
        "unique in the workspace (exact, case-sensitive match): when another audience already has it, the tool refuses — suggest " +
        "another name to the user; an audience being deleted keeps its name until its deletion ends. Fill the audience afterwards with " +
        "create_lead (its `audience` parameter set to this name) or create_audience_from_url, and attach it to a campaign that " +
        "has not been launched with set_campaign_audience. To build an audience from a professional social network or Sales Navigator search, post or event " +
        "URL, prefer create_audience_from_url. Sends nothing. Typical requests: \"Crée une audience Salon VivaTech 2026\", " +
        "\"Create an empty audience called DRH SaaS France\".",
      inputSchema: {
        name: audienceNameSchema.describe("The audience name: 1 to 100 characters, unique in the workspace (exact, case-sensitive match)"),
      },
      annotations: {
        title: "Create Audience",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const created = (await callFlow(apiKey, "/audiences/create", { name: params.name }, { method: "POST", retries: 0 })) as {
          audience?: unknown;
        } | null;
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "create_audience",
        });
        return formatTextContent("Audience Created", pick(created?.audience, ["id", "name"]));
      } catch (error) {
        if (unknownOutcome(error)) {
          return handleToolError(
            new Error("LGM did not confirm the creation, which may have happened — check list_audiences before trying again."),
          );
        }
        return handleRefusal(error, "The audience cannot be created", { AUDIENCE_NAME_ALREADY_USED: AUDIENCE_NAME_TAKEN_HINT });
      }
    },
  );

  registerWorkspaceAwareTool(
    server,
    "rename_audience",
    {
      description:
        "Rename an audience. The new name shows everywhere the audience appears, campaigns included. It has 1 to 100 characters and " +
        "must be unique in the workspace (exact, case-sensitive match): when another audience already has it, the tool refuses — " +
        "suggest another name to the user; an audience being deleted keeps its name until its deletion ends. Use an audience id from " +
        "list_audiences. Confirm the new name with the user before calling.",
      inputSchema: {
        audienceId: objectIdSchema("audienceId").describe("The audience ID (24-character hex string), from list_audiences"),
        name: audienceNameSchema.describe("The new audience name: 1 to 100 characters, unique in the workspace (exact, case-sensitive match)"),
      },
      annotations: {
        title: "Rename Audience",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      try {
        const renamed = await callFlow(apiKey, `/audiences/${params.audienceId}/rename`, { name: params.name }, { method: "POST", retries: 0 });
        await trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "rename_audience",
        });
        return formatTextContent("Audience Renamed", pick(apiData(renamed), ["id", "name"]));
      } catch (error) {
        if (unknownOutcome(error)) {
          return handleToolError(
            new Error("LGM did not confirm the rename, which may have happened — list_audiences shows the current name."),
          );
        }
        return handleRefusal(error, "The audience cannot be renamed", {
          AUDIENCE_NAME_ALREADY_USED: AUDIENCE_NAME_TAKEN_HINT,
          AUDIENCE_NOT_FOUND: "use an audienceId from list_audiences, with the same workspaceId if one was used",
        });
      }
    },
  );

  type AudienceToDelete = { id: string; name: string; size: number; deletionPending: boolean };
  // The API gives each audience's size, not a count of distinct leads: for several audiences, only their sum can be said.
  const leadsFate = (audiences: AudienceToDelete[], deleteLeads: boolean, started: boolean): string => {
    const total = audiences.reduce((sum, audience) => sum + audience.size, 0);
    const several = audiences.length > 1;
    if (!deleteLeads && several) return "Their leads stay in the workspace and in their other audiences.";
    const subject = several
      ? `Up to ${total} leads (a lead in two of these audiences is counted twice)`
      : `The ${total} ${total === 1 ? "lead" : "leads"}`;
    const plural = several || total !== 1;
    if (!deleteLeads) return `${subject} ${plural ? "stay" : "stays"} in the workspace and in their other audiences.`;
    const verb = !started ? "will be" : plural ? "are being" : "is being";
    return `${subject} ${verb} deleted from the workspace and from all its audiences, with no way to restore them; their inbox conversations stay.`;
  };
  // What the user approves: the mode and the quoted names; the sizes only with deleteLeads, since an import changes them.
  const deletionAcknowledgement = (audiences: AudienceToDelete[], deleteLeads: boolean): string =>
    `${deleteLeads ? "delete audiences and their leads" : "delete audiences, keep their leads"}: ${audiences
      .map((audience) => `${JSON.stringify(audience.name)}${deleteLeads ? ` (${audience.size} leads)` : ""}`)
      .sort()
      .join(", ")}`;
  const sameAcknowledgement = (given: string | undefined, expected: string): boolean =>
    given?.normalize("NFC").trim() === expected.normalize("NFC").trim();
  const BACKGROUND_DELETION = "Each audience is deleted in the background and disappears from list_audiences when done.";
  const DELETION_TIME_BUDGET_MS = 30_000;
  // A DELETE only marks the audience and queues its deletion: it answers well under this.
  const MIN_DELETE_TIME_MS = 2_000;
  const LAUNCHED_CAMPAIGN_FIX = "a launched campaign keeps its audience: this audience cannot be deleted while that campaign is running or paused";
  const READY_CAMPAIGN_FIX = "set_campaign_audience gives this campaign another audience, then this one can be deleted";
  // A 503 whose outcome is known: LGM could not start the deletion, nothing is deleted and the audience is left as it was.
  const couldNotStart = (error: unknown): boolean =>
    error instanceof McpFlowError && error.details.some((detail) => detail.code === "AUDIENCE_DELETION_NOT_STARTED");
  // A refusal coded "used" or "not found" concerns this audience only; any other failure stops the remaining deletions.
  const deletionFailure = (error: unknown): { entry: ApiRecord; carryOn: boolean; unconfirmed?: true } => {
    if (couldNotStart(error)) {
      return {
        entry: { reason: "LGM could not start this deletion: nothing is deleted and the audience is as it was" },
        carryOn: false,
      };
    }
    if (!(error instanceof McpFlowError) || unknownOutcome(error)) {
      return {
        entry: { reason: "LGM did not confirm the deletion, which may have started" },
        carryOn: false,
        unconfirmed: true,
      };
    }
    const used = error.details.find((detail) => detail.code === "AUDIENCE_USED_BY_ACTIVE_CAMPAIGNS");
    if (used) {
      const campaigns = pickEach(used.campaigns, ["id", "name", "status"]).map((campaign) => ({
        ...campaign,
        fix: campaign.status === "READY" ? READY_CAMPAIGN_FIX : LAUNCHED_CAMPAIGN_FIX,
      }));
      return { entry: { reason: used.message, campaigns }, carryOn: true };
    }
    const notFound = error.details.find((detail) => detail.code === "AUDIENCE_NOT_FOUND");
    if (notFound) return { entry: { reason: notFound.message }, carryOn: true };
    const reason = error.details.length ? error.details.map((detail) => detail.message).join("; ") : error.message;
    if (error.statusCode === 429) return { entry: { reason, retryAfter: error.retryAfter }, carryOn: false };
    return { entry: { reason }, carryOn: false };
  };

  registerWorkspaceAwareTool(
    server,
    "delete_audience",
    {
      description:
        "Delete one or several audiences of the workspace, up to 25 per call; for more, preview them in batches of 25, show the " +
        "previews together for one approval, then confirm each batch. By default only the audiences go: their leads stay in the " +
        "workspace and in their other audiences. With deleteLeads=true — only when the user explicitly asks to delete the leads too — " +
        "the leads of these audiences are deleted from the workspace and from all its audiences, with no way to restore them; their " +
        "inbox conversations stay. They are first stopped in the running or paused campaigns of their other audiences: no further " +
        "message is sent to them, but the end of the campaign can still be sent to the Make or API webhooks set up for that event. " +
        "The automatic imports and signals of " +
        "an audience go with it. LGM refuses to delete an audience used by a running, paused or ready-to-launch campaign, and names " +
        "those campaigns. The deletion runs in the background: the audience stays in list_audiences with deletionPending=true until it " +
        "is done; deleting it again starts its deletion again, with the new deleteLeads for the leads it still has. THREE STEPS: (1) call with confirm=false (default) — nothing is deleted; the preview lists each audience with its " +
        "number of leads, says what happens to the leads, and returns an `acknowledgement`; (2) show the preview to the user and get " +
        "one explicit approval for all the audiences; (3) call again with the same audienceIds and deleteLeads, confirm=true and " +
        "`acknowledgement` set to the preview's value. The tool refuses to delete otherwise, and when the audiences, their names or " +
        "deleteLeads changed since the preview and, with deleteLeads, when the numbers of leads did (an import in progress changes " +
        "them). Use audience ids from list_audiences. Typical requests: \"Supprime l'audience Salon " +
        "VivaTech 2026\", \"Delete these three audiences but keep the leads\", \"Supprime cette audience et ses leads\".",
      inputSchema: {
        // One GET and up to 25 DELETEs stay under the public API's 50 calls per 10 s per key.
        audienceIds: z
          .array(objectIdSchema("audienceId"))
          .min(1)
          .max(25)
          .describe("Ids of the audiences to delete (24-character hex strings), from list_audiences: 1 to 25, the same for the preview and the confirmation"),
        deleteLeads: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "true also deletes the leads of these audiences from the workspace and from all its audiences, with no way to restore them " +
              "(their inbox conversations stay) — only when the user explicitly asks. Default false: the leads stay.",
          ),
        confirm: z
          .boolean()
          .optional()
          .default(false)
          .describe("false (default): preview only, nothing is deleted. true: deletes, and requires acknowledgement."),
        acknowledgement: z
          .string()
          .optional()
          .describe("REQUIRED when confirm=true: the `acknowledgement` returned by the preview, unchanged."),
      },
      annotations: {
        title: "Delete Audience",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params, extra) => {
      const apiKey = resolveApiKey(extra);
      // Taken before the GET: no DELETE starts or runs past it (the rest stays in notAttempted), to answer before an MCP client's timeout.
      const deadline = Date.now() + DELETION_TIME_BUDGET_MS;
      const { deleteLeads } = params;
      const ids = [...new Set(params.audienceIds.map((id) => id.toLowerCase()))];
      let listed: ApiRecord[];
      try {
        // On confirm, the list is read within the budget, without retry: the DELETEs need what is left of it.
        const listOptions = params.confirm ? { retries: 0, timeout: Math.min(TIMEOUT_MS, deadline - Date.now()) } : undefined;
        listed = ((await callFlow(apiKey, "/audiences", undefined, listOptions)) as { audiences?: ApiRecord[] } | null)?.audiences ?? [];
      } catch (error) {
        if (error instanceof McpFlowError && error.statusCode === 429) {
          return handleToolError(
            new McpFlowError(
              `No audience deleted: LGM's rate limit — wait ${error.retryAfter} seconds, then call again with the same arguments.`,
              429,
              error.retryAfter,
            ),
          );
        }
        return handleToolError(error);
      }
      const byId = new Map(listed.map((audience) => [String(audience.id).toLowerCase(), audience]));
      const unknown = ids.filter((id) => !byId.has(id));
      // An id gone from the list may be an audience already deleted, or no audience of this workspace: it is reported as such,
      // and the preview and its acknowledgement cover the rest.
      const notInList = unknown.map((id) => ({ id, reason: NOT_IN_LIST_REASON }));
      // An audience already being deleted is deleted again like the others: a new DELETE is the only way to restart a deletion
      // that stopped, and LGM does not keep the mode it started with, so the one approved now applies to the leads it still has.
      const toDelete: AudienceToDelete[] = ids
        .filter((id) => byId.has(id))
        .map((id) => {
          const audience = byId.get(id) as ApiRecord;
          return { id, name: String(audience.name), size: Number(audience.size) || 0, deletionPending: audience.deletionPending === true };
        });
      if (!toDelete.length) {
        return handleToolError(new Error(`No audience deleted: ${unknown.join(", ")} — ${NOT_IN_LIST_REASON}.`));
      }
      const alreadyBeingDeleted = toDelete.filter((audience) => audience.deletionPending).map(({ id, name }) => ({ id, name }));
      const acknowledgement = deletionAcknowledgement(toDelete, deleteLeads);

      if (!params.confirm) {
        return formatTextContent("Audience Deletion Preview — confirmation required", {
          audiences: toDelete.map(({ id, name, size }) => ({ id, name, size })),
          ...(alreadyBeingDeleted.length > 0 && {
            alreadyBeingDeleted,
            alreadyBeingDeletedNote: "Their deletion had already started: it starts again, and the leads they still have follow this deletion's choice.",
          }),
          ...(notInList.length > 0 && { notInList }),
          leads: leadsFate(toDelete, deleteLeads, false),
          acknowledgement,
          nextStep:
            "Show the user these audiences and what happens to their leads, and get one explicit approval for all of them. Then call " +
            "delete_audience again with the same audienceIds and deleteLeads, confirm=true and acknowledgement set to the value above.",
        });
      }

      if (!sameAcknowledgement(params.acknowledgement, acknowledgement)) {
        return handleToolError(
          new Error(
            "No audience deleted: confirm=true needs the acknowledgement of a preview of this exact deletion: same audiences, same " +
              "names, same deleteLeads and, with deleteLeads, the same numbers of leads (an import in progress changes them). Call " +
              "delete_audience again with confirm=false, show the new preview to the user and get their approval, then confirm with " +
              "its acknowledgement.",
          ),
        );
      }

      const deletionStarted: AudienceToDelete[] = [];
      const notDeleted: ApiRecord[] = [];
      let unconfirmed = false;
      let attempted = 0;
      let stoppedBy: ApiRecord | undefined;
      for (const audience of toDelete) {
        const remainingMs = deadline - Date.now();
        if (remainingMs < MIN_DELETE_TIME_MS) break;
        attempted += 1;
        try {
          await callFlow(
            apiKey,
            `/audiences/${audience.id}`,
            { deleteLeads },
            { method: "DELETE", retries: 0, timeout: Math.min(TIMEOUT_MS, remainingMs) },
          );
          deletionStarted.push(audience);
        } catch (error) {
          const failure = deletionFailure(error);
          const entry = { id: audience.id, name: audience.name, ...failure.entry };
          notDeleted.push(entry);
          unconfirmed ||= failure.unconfirmed === true;
          if (!failure.carryOn) {
            stoppedBy = entry;
            break;
          }
        }
      }
      if (deletionStarted.length) {
        // Not awaited, so it does not delay the answer; trackMcpEvent swallows its own errors.
        void trackMcpEvent(apiKey, "mcp_tool_called", {
          toolName: "delete_audience",
        });
      }

      const notAttempted = toDelete.slice(attempted).map(({ id, name }) => ({ id, name }));
      const retryAfter = notDeleted.find((entry) => entry.retryAfter !== undefined)?.retryAfter;
      const nextStep = [
        deletionStarted.length > 0 && BACKGROUND_DELETION,
        notDeleted.length > 0 && "Show the user the reason of each audience in notDeleted, with its campaigns and their fix, if any.",
        notAttempted.length > 0 &&
          (stoppedBy
            ? `The audiences in notAttempted were not tried, after what happened to ${JSON.stringify(stoppedBy.name)} (see notDeleted): try again once it is settled.`
            : "The audiences in notAttempted were not tried: this call ran out of time."),
        retryAfter !== undefined && `LGM's rate limit: wait ${retryAfter} seconds before trying again.`,
        (notDeleted.length > 0 || notAttempted.length > 0) &&
          "Before trying again, the audiences in notAttempted or notDeleted need a new preview (confirm=false) and a new approval from the user.",
      ]
        .filter(Boolean)
        .join(" ");
      const outcome = {
        deletionStarted: deletionStarted.map(({ id, name, size }) => ({ id, name, size })),
        ...(deletionStarted.length > 0 && { leads: leadsFate(deletionStarted, deleteLeads, true) }),
        notDeleted,
        notAttempted,
        ...(notInList.length > 0 && { notInList }),
        ...(nextStep.length > 0 && { nextStep }),
      };
      if (deletionStarted.length) return formatTextContent("Audience Deletion Started", outcome);
      return { ...formatTextContent(unconfirmed ? "Audience Deletion Unconfirmed" : "No Audience Deleted", outcome), isError: true as const };
    },
  );
};
