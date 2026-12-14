/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import { z } from "zod";

// Contract of the campaign sequence graph accepted by the /flow sequence routes of lgm-apis, ported from
// src/queue/Domain/Campaign/sequenceGraph/{input,editableBricks,errors,validateSequenceGraph}.ts and
// seqV2ToSeqV1/type.ts. lgm-apis is the source of truth: the tables below feed the zod schemas of the tools and
// the guide returned by get_sequence_graph_guide, so a change on one side is a change on the other, its values
// written in the MCP vocabulary: an lgm-apis `LINKEDIN_*` brick is ported as `PROFESSIONAL_SOCIAL_NETWORK_*`.

// What to do when the plan of the workspace cannot build a sequence: one text in the server instructions, the guide's
// first step and create_campaign_with_sequence, so the three stay the same as the model reads them.
export const NO_CUSTOM_CAMPAIGN_RULE =
  "when capabilities.customCampaign is false the workspace cannot build a sequence, so do not build one and offer the " +
  "closest model from list_public_campaigns (duplicate_campaign) instead";

export const START_NODE_ID = "START";
export const MAX_SEQUENCE_GRAPH_NODES = 100;
export const ONE_DAY_MS = 24 * 3600 * 1000;
// An arrow whose delay is still empty: the editor keeps it, the API refuses it once edited (UNFINISHED_LINK).
export const UNFINISHED_ARROW_VALUE = "";
export const EMAIL_BOUNCED_CONDITION = "GOOGLE_ON_BOUNCED";

export const NODE_TYPES = [
  "START",
  "PROFESSIONAL_SOCIAL_NETWORK_VISIT_PROFILE",
  "PROFESSIONAL_SOCIAL_NETWORK_VISIT_ENRICH",
  "MANUAL_TASK_CALL",
  "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT",
  "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE",
  "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE_AB",
  "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE_A",
  "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE_B",
  "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE",
  "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE_AB",
  "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_VOICE",
  "PROFESSIONAL_SOCIAL_NETWORK_FOLLOW",
  "PROFESSIONAL_SOCIAL_NETWORK_LIKE_POST",
  "GOOGLE_SEND_EMAIL",
  "GOOGLE_SEND_EMAIL_AB",
  "TWITTER_TWEET",
  "TWITTER_FAVOURITE",
  "TWITTER_RETWEET",
  "TWITTER_FOLLOW",
  "TWITTER_UNFOLLOW",
  "TWITTER_SEND_MESSAGE",
  "LGM_ADD_TO_CAMPAIGN",
  "LGM_ADD_DELAY",
  "LGM_WEBHOOK",
  "LGM_END_CAMPAIGN",
  "LGM_CONVERTED",
  "LGM_HAS_ATTRIBUTE",
  "PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST",
  "TWITTER_FOLLOW_BACK",
  "PROFESSIONAL_SOCIAL_NETWORK_IS_ACTIVE",
] as const;
export type NodeType = (typeof NODE_TYPES)[number];

export const ARROW_DELAYS = [
  "AND_THEN",
  "DURING_DELAY",
  "IF_AFTER_DELAY",
  "IF_BOUNCED",
  "LGM_HAS_ATTRIBUTE",
  "LGM_HAS_NOT_ATTRIBUTE",
  "PROFESSIONAL_SOCIAL_NETWORK_IS_ACTIVE",
  "PROFESSIONAL_SOCIAL_NETWORK_IS_NOT_ACTIVE",
  "PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST",
  "PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST",
  "TWITTER_FOLLOW_BACK",
  "TWITTER_DONT_FOLLOW_BACK",
] as const;
export type ArrowDelay = (typeof ARROW_DELAYS)[number];

export const DURING_DELAY_CONDITIONS = [
  "GOOGLE_ON_OPEN",
  "GOOGLE_ON_CLICKED",
  "GOOGLE_ON_REPLY",
  "PROFESSIONAL_SOCIAL_NETWORK_ON_REPLY",
  "PROFESSIONAL_SOCIAL_NETWORK_ON_ACCEPT_REQUEST",
  "PROFESSIONAL_SOCIAL_NETWORK_ON_VISIT_BACK",
  "TWITTER_FOLLOW_BACK",
] as const;

export const IF_AFTER_DELAY_CONDITIONS = [
  "GOOGLE_NO_REPLY",
  "GOOGLE_NO_REPLY-AND-GOOGLE_OPENED",
  "GOOGLE_NO_REPLY-AND-GOOGLE_NOT_OPENED",
  "GOOGLE_NO_REPLY-AND-GOOGLE_HAS_CLICKED",
  "GOOGLE_NO_REPLY-AND-GOOGLE_HAS_NOT_CLICKED",
  "PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST",
  "PROFESSIONAL_SOCIAL_NETWORK_HAS_NOT_REPLY",
  "PROFESSIONAL_SOCIAL_NETWORK_NO_VISIT_BACK",
  "TWITTER_DONT_FOLLOW_BACK",
] as const;

// Every condition value an arrow can carry: the split delays repeat their own name as condition, AND_THEN too.
export const ARROW_CONDITIONS = [
  ...new Set<string>([...ARROW_DELAYS, ...DURING_DELAY_CONDITIONS, ...IF_AFTER_DELAY_CONDITIONS, EMAIL_BOUNCED_CONDITION]),
] as readonly string[];

// Delays whose condition is constrained by the input schema of lgm-apis (Joi.when on `delay`); the other delays
// accept any condition so that an arrow read from an old campaign can be sent back unchanged.
export const ARROW_CONDITIONS_BY_DELAY: Partial<Record<ArrowDelay, readonly string[]>> = {
  DURING_DELAY: DURING_DELAY_CONDITIONS,
  IF_AFTER_DELAY: [...IF_AFTER_DELAY_CONDITIONS, "AND_THEN"],
  IF_BOUNCED: [EMAIL_BOUNCED_CONDITION],
};

// Delays that wait: their delayValue is mandatory and lasts at least a day.
export const ARROW_DELAYS_WITH_VALUE: readonly ArrowDelay[] = ["DURING_DELAY", "IF_AFTER_DELAY"];

export const SEQUENCE_ENDINGS = ["auto", "none", "custom"] as const;
export const CAMPAIGN_LANGUAGES = ["english", "french", "spanish", "german", "italian", "portuguese"] as const;

// The values the LGM editor offers in its selects; the API refuses any other (UNKNOWN_SETTING_VALUE).
export const LIKE_POST_PERIODS = ["lastweek", "lastmonth", "lastquarter"] as const;
export const ACTIVITY_THRESHOLDS = [100, 500, 1000] as const;
export const LEAD_ATTRIBUTES_TO_CHECK = [
  "firstname", "lastname", "companyName", "companyUrl", "jobTitle", "twitter", "proEmail", "persoEmail", "industry",
  "location", "phone", "professionalSocialNetworkUrl", "gender", "profilePicture", "shortBio",
] as const;

export interface ArrowExit {
  delay: ArrowDelay;
  condition: string;
  meaning: string;
}

const AND_THEN_EXIT: ArrowExit = { delay: "AND_THEN", condition: "AND_THEN", meaning: "then (unconditional, right after the step)" };
const duringDelay = (condition: (typeof DURING_DELAY_CONDITIONS)[number], meaning: string): ArrowExit => ({
  delay: "DURING_DELAY",
  condition,
  meaning: `as soon as ${meaning}, within delayValue ms`,
});
const ifAfterDelay = (condition: (typeof IF_AFTER_DELAY_CONDITIONS)[number], meaning: string): ArrowExit => ({
  delay: "IF_AFTER_DELAY",
  condition,
  meaning: `after delayValue ms, if ${meaning}`,
});

const ONLY_AND_THEN: ArrowExit[] = [AND_THEN_EXIT];
const PROFESSIONAL_SOCIAL_NETWORK_VISIT_EXITS: ArrowExit[] = [
  AND_THEN_EXIT,
  duringDelay("PROFESSIONAL_SOCIAL_NETWORK_ON_VISIT_BACK", "the lead visits the identity's profile back"),
  ifAfterDelay("PROFESSIONAL_SOCIAL_NETWORK_NO_VISIT_BACK", "the lead has not visited back"),
];
const PROFESSIONAL_SOCIAL_NETWORK_INVITE_EXITS: ArrowExit[] = [
  AND_THEN_EXIT,
  duringDelay("PROFESSIONAL_SOCIAL_NETWORK_ON_ACCEPT_REQUEST", "the lead accepts the connection request"),
  ifAfterDelay("PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST", "the connection request is still not accepted"),
];
const PROFESSIONAL_SOCIAL_NETWORK_MESSAGE_EXITS: ArrowExit[] = [AND_THEN_EXIT, ifAfterDelay("PROFESSIONAL_SOCIAL_NETWORK_HAS_NOT_REPLY", "the lead has not replied on the professional social network")];
const EMAIL_EXITS: ArrowExit[] = [
  AND_THEN_EXIT,
  duringDelay("GOOGLE_ON_OPEN", "the email is opened"),
  duringDelay("GOOGLE_ON_CLICKED", "a link of the email is clicked"),
  ifAfterDelay("GOOGLE_NO_REPLY", "the lead has not replied to the email"),
  ifAfterDelay("GOOGLE_NO_REPLY-AND-GOOGLE_OPENED", "no reply but the email was opened"),
  ifAfterDelay("GOOGLE_NO_REPLY-AND-GOOGLE_NOT_OPENED", "no reply and the email was not opened"),
  ifAfterDelay("GOOGLE_NO_REPLY-AND-GOOGLE_HAS_CLICKED", "no reply but a link was clicked"),
  ifAfterDelay("GOOGLE_NO_REPLY-AND-GOOGLE_HAS_NOT_CLICKED", "no reply and no link clicked"),
  { delay: "IF_BOUNCED", condition: EMAIL_BOUNCED_CONDITION, meaning: "the email bounced" },
];
const HAS_ATTRIBUTE_EXITS: ArrowExit[] = [
  { delay: "LGM_HAS_ATTRIBUTE", condition: "LGM_HAS_ATTRIBUTE", meaning: "yes, the lead has the attribute" },
  { delay: "LGM_HAS_NOT_ATTRIBUTE", condition: "LGM_HAS_NOT_ATTRIBUTE", meaning: "no, the lead lacks the attribute" },
];
const IS_CONTACT_EXITS: ArrowExit[] = [
  { delay: "PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST", condition: "PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST", meaning: "yes, the lead is already a professional social network connection" },
  { delay: "PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST", condition: "PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST", meaning: "no, the lead is not a connection yet" },
];
const IS_ACTIVE_EXITS: ArrowExit[] = [
  { delay: "PROFESSIONAL_SOCIAL_NETWORK_IS_ACTIVE", condition: "PROFESSIONAL_SOCIAL_NETWORK_IS_ACTIVE", meaning: "yes, the lead has more than relationThreshold professional social network connections" },
  { delay: "PROFESSIONAL_SOCIAL_NETWORK_IS_NOT_ACTIVE", condition: "PROFESSIONAL_SOCIAL_NETWORK_IS_NOT_ACTIVE", meaning: "no, the lead has fewer connections" },
];

export interface BrickSetting {
  key: NodeDataKey;
  required: boolean;
  meaning: string;
}

export interface CreatableBrick {
  type: NodeType;
  label: string;
  does: string;
  settings: BrickSetting[];
  exits: ArrowExit[];
}

const CONTENT_LATER = "left empty in the graph, the content is written after creation with add_campaign_step_message (see Contents)";

// The bricks the API creates, with their exits: CREATABLE_NODE_TYPES and CREATABLE_EXITS_BY_NODE_TYPE in lgm-apis.
export const CREATABLE_BRICKS: CreatableBrick[] = [
  { type: "START", label: "Start", does: "entry point of the sequence, exactly one, id START", settings: [], exits: ONLY_AND_THEN },
  {
    type: "PROFESSIONAL_SOCIAL_NETWORK_VISIT_PROFILE",
    label: "Visit profile",
    does: "visits the lead's professional social network profile (a warm-up the lead can notice)",
    settings: [],
    exits: PROFESSIONAL_SOCIAL_NETWORK_VISIT_EXITS,
  },
  {
    type: "MANUAL_TASK_CALL",
    label: "Call",
    does: "creates a call task for the user (list_manual_tasks / complete_call_task), with the call script shown in the task; refused on accounts without call steps",
    settings: [{ key: "callId", required: false, meaning: `the call script (plain text, 1500 characters at most, the script field of add_campaign_step_message), ${CONTENT_LATER}` }],
    exits: ONLY_AND_THEN,
  },
  {
    type: "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT",
    label: "Connection request",
    does: "sends a professional social network connection request, optionally with a note",
    settings: [
      {
        key: "invite",
        required: false,
        meaning: "true when the request will carry a note (checked against the identity's professional social network account: Premium or Sales Navigator needed); the note itself is written after creation with add_campaign_step_message, which turns the step into PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE",
      },
      { key: "addNoteTemplateId", required: false, meaning: `the note, ${CONTENT_LATER}` },
      { key: "addNoteIsCustomMessage", required: false, meaning: "true when the note is written by hand for each lead (a custom-message task)" },
    ],
    exits: PROFESSIONAL_SOCIAL_NETWORK_INVITE_EXITS,
  },
  {
    type: "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE",
    label: "Connection request with note",
    does: "sends a professional social network connection request with a note (needs a Premium or Sales Navigator account)",
    settings: [
      { key: "templateId", required: false, meaning: `the note, ${CONTENT_LATER}` },
      { key: "isCustomMessage", required: false, meaning: "true when the note is written by hand for each lead (a custom-message task)" },
    ],
    exits: PROFESSIONAL_SOCIAL_NETWORK_INVITE_EXITS,
  },
  {
    type: "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE",
    label: "Professional social network message",
    does: "sends a professional social network message (the lead must be a connection)",
    settings: [
      { key: "templateId", required: false, meaning: `the message, ${CONTENT_LATER}` },
      { key: "isCustomMessage", required: false, meaning: "true when the message is written by hand for each lead (a custom-message task)" },
    ],
    exits: PROFESSIONAL_SOCIAL_NETWORK_MESSAGE_EXITS,
  },
  { type: "PROFESSIONAL_SOCIAL_NETWORK_FOLLOW", label: "Follow", does: "follows the lead on the professional social network", settings: [], exits: ONLY_AND_THEN },
  {
    type: "PROFESSIONAL_SOCIAL_NETWORK_LIKE_POST",
    label: "Like post",
    does: "likes the lead's latest professional social network post",
    settings: [
      { key: "lastpostdateId", required: true, meaning: `how recent the post to like must be: one of ${LIKE_POST_PERIODS.join(", ")}` },
      { key: "lookupMaxDate", required: false, meaning: "upper bound of the lookup, in ms" },
    ],
    exits: ONLY_AND_THEN,
  },
  {
    type: "GOOGLE_SEND_EMAIL",
    label: "Email",
    does: "sends an email from a sender address of the identity",
    settings: [
      { key: "templateId", required: false, meaning: `the email (subject and body), ${CONTENT_LATER}` },
      { key: "isCustomMessage", required: false, meaning: "true when the email is written by hand for each lead (a custom-message task)" },
    ],
    exits: EMAIL_EXITS,
  },
  {
    type: "LGM_ADD_TO_CAMPAIGN",
    label: "Add to audience",
    does: "adds the lead to another audience, so the campaigns using it pick the lead up",
    settings: [{ key: "audienceId", required: true, meaning: "the audience (id from list_audiences)" }],
    exits: ONLY_AND_THEN,
  },
  {
    type: "LGM_ADD_DELAY",
    label: "Delay",
    does: "waits before the next step",
    settings: [{ key: "delay", required: true, meaning: `the wait in ms, at least ${ONE_DAY_MS} (1 day)` }],
    exits: ONLY_AND_THEN,
  },
  { type: "LGM_END_CAMPAIGN", label: "End", does: "ends the sequence for the lead; no outgoing link needed", settings: [], exits: ONLY_AND_THEN },
  {
    type: "LGM_CONVERTED",
    label: "Converted",
    does: "marks the lead as converted and ends its sequence; no outgoing link needed",
    settings: [],
    exits: ONLY_AND_THEN,
  },
  {
    type: "LGM_HAS_ATTRIBUTE",
    label: "Has attribute?",
    does: "splits on a lead attribute (yes / no branches)",
    settings: [{ key: "attributeId", required: true, meaning: `the lead attribute checked: one of ${LEAD_ATTRIBUTES_TO_CHECK.join(", ")}, or customAttribute1…customAttribute20` }],
    exits: HAS_ATTRIBUTE_EXITS,
  },
  {
    type: "PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST",
    label: "Is a contact?",
    does: "splits on whether the lead is already a professional social network connection (yes / no branches)",
    settings: [],
    exits: IS_CONTACT_EXITS,
  },
  {
    type: "PROFESSIONAL_SOCIAL_NETWORK_IS_ACTIVE",
    label: "Is active?",
    does: "splits on the lead's activity on the professional social network, judged by its number of connections (yes / no branches)",
    settings: [
      {
        key: "relationThreshold",
        required: true,
        meaning: `the number of connections the lead must exceed: one of ${ACTIVITY_THRESHOLDS.join(", ")}`,
      },
    ],
    exits: IS_ACTIVE_EXITS,
  },
];

export const CREATABLE_NODE_TYPES: readonly NodeType[] = CREATABLE_BRICKS.map((brick) => brick.type);

// The bricks the API only sends back unchanged (A/B tests, voice, Twitter, webhooks, legacy conditions): read with
// get_campaign_sequence, they are listed under readOnly and must be returned identical.
export const READ_ONLY_NODE_TYPES: readonly NodeType[] = NODE_TYPES.filter((type) => !CREATABLE_NODE_TYPES.includes(type));

export const describeExit = (exit: { delay: string; condition?: string }): string => `${exit.delay}/${exit.condition ?? exit.delay}`;

export const CREATABLE_ARROW_EXITS: ArrowExit[] = CREATABLE_BRICKS.flatMap((brick) => brick.exits).filter(
  (exit, index, exits) => exits.findIndex((candidate) => describeExit(candidate) === describeExit(exit)) === index,
);

export interface SequenceGraphErrorRule {
  code: string;
  rule: string;
  fix: string;
}

// SequenceGraphErrorCode of lgm-apis, each with the rule it enforces and the fix. The fixes are also the hints the
// write tools append to a refusal, so the host recovers without parsing the message.
export const SEQUENCE_GRAPH_ERROR_RULES: SequenceGraphErrorRule[] = [
  {
    code: "INVALID_SHAPE",
    rule: "the graph matches the format: each node and arrow sits under a key equal to its id, with known types, delays, conditions and data keys",
    fix: "fix the field named in the message",
  },
  { code: "TOO_MANY_NODES", rule: `at most ${MAX_SEQUENCE_GRAPH_NODES} nodes`, fix: "shorten the sequence" },
  { code: "START_MISSING", rule: "a START node exists", fix: `add { id: "${START_NODE_ID}", type: "START", data: {} }` },
  { code: "START_DUPLICATED", rule: "a single START node", fix: "keep one START node" },
  { code: "START_ID_INVALID", rule: `the START node's id and key are ${START_NODE_ID}`, fix: `rename it ${START_NODE_ID}` },
  { code: "START_NOT_CONNECTED", rule: "an arrow leaves START", fix: "add an AND_THEN arrow from START to the first step" },
  { code: "LINK_TO_START", rule: "no arrow points to START", fix: "remove the arrows whose to is START" },
  { code: "LINK_TO_UNKNOWN_NODE", rule: "from and to are ids of nodes of the graph", fix: "fix the ids or add the missing node" },
  { code: "SELF_LINK", rule: "an arrow joins two different nodes", fix: "remove the arrow" },
  { code: "DUPLICATE_LINK", rule: "one arrow per direction between two nodes", fix: "keep one of them" },
  { code: "BACK_AND_FORTH_LINK", rule: "two nodes are not linked in both directions", fix: "remove one direction" },
  { code: "UNREACHABLE_NODE", rule: "every node is reachable from START", fix: "link the node from the sequence or remove it" },
  {
    code: "NODE_ID_REUSED",
    rule: "an id read from the campaign keeps its node type",
    fix: "give the new step a fresh uuid v4 instead of reusing the id",
  },
  { code: "NODE_TYPE_NOT_CREATABLE", rule: "a new node has a creatable type", fix: "use one of the creatable bricks" },
  {
    code: "LINK_TYPE_NOT_CREATABLE",
    rule: "a new arrow has a creatable delay/condition",
    fix: "use one of the exits listed for the source brick",
  },
  {
    code: "READ_ONLY_BRICK_CHANGED",
    rule: "a read-only node or arrow is sent back as read",
    fix: "copy it from get_campaign_sequence unchanged (type, data, from, to, conditions)",
  },
  { code: "READ_ONLY_BRICK_REMOVED", rule: "a read-only node or arrow is still there", fix: "put it back as read" },
  {
    code: "MISSING_SETTING",
    rule: "the required settings of a node and the delayValue of a waiting arrow are set",
    fix: "set the setting named in the message",
  },
  {
    code: "UNKNOWN_SETTING_VALUE",
    rule:
      "the attributeId of a Has attribute? node, the lastpostdateId of a Like post node and the relationThreshold of an Is active? node " +
      "are among the values the guide lists",
    fix: "use one of the values named in the message",
  },
  { code: "DELAY_TOO_SHORT", rule: `a delay or delayValue is at least ${ONE_DAY_MS} ms (1 day)`, fix: "lengthen it" },
  {
    code: "UNFINISHED_LINK",
    rule: "every new or edited arrow has a delay and a condition",
    fix: "set conditions.delay and conditions.condition, or remove the arrow",
  },
  {
    code: "CONDITION_NOT_ALLOWED",
    rule: "an arrow uses an exit its source brick allows",
    fix: "pick an exit from the source brick's list",
  },
  {
    code: "NOTE_NOT_AVAILABLE",
    rule: "connection requests with a note need a Premium or Sales Navigator account on the identity",
    fix: "send the request without a note, or use another identity (list_identities)",
  },
  { code: "CALL_NOT_AVAILABLE", rule: "call steps are included in the account", fix: "remove the MANUAL_TASK_CALL node" },
  {
    code: "STEP_AUDIENCE_NOT_FOUND",
    rule: "the audienceId of a new or changed Add to audience step is an audience of the workspace",
    fix: "use an audienceId from list_audiences",
  },
  {
    code: "ENDING_NOT_ALLOWED",
    rule: "a created sequence ends automatically",
    fix: "omit ending and customEnding (ending auto, customEnding empty)",
  },
  {
    code: "ENDING_CHANGED",
    rule: "the ending of an existing sequence is kept",
    fix: "omit ending and customEnding on replacement, or send the values read",
  },
];

export const SEQUENCE_GRAPH_ERROR_HINTS: Record<string, string> = Object.fromEntries(
  SEQUENCE_GRAPH_ERROR_RULES.map((rule) => [rule.code, rule.fix]),
);

const nullableId = z.string().nullable().optional();

// The closed list of data keys of SequenceGraphInputNodeSchema (lgm-apis): any key outside it is refused.
export const nodeDataSchema = z
  .strictObject({
    templateId: nullableId,
    templateAId: nullableId,
    templateBId: nullableId,
    audienceId: nullableId,
    webhookId: nullableId,
    audioId: nullableId,
    relationThreshold: z.number().optional(),
    callId: nullableId,
    attributeId: nullableId,
    lastpostdateId: nullableId,
    trigger: z.string().optional(),
    status: z.string().optional(),
    isCustomMessage: z.boolean().optional(),
    delay: z.number().optional(),
    kpi: z.string().optional(),
    invite: z.boolean().optional(),
    addNoteTemplateId: nullableId,
    addNoteTemplateAId: nullableId,
    addNoteTemplateBId: nullableId,
    addNoteIsCustomMessage: z.boolean().optional(),
    lookupMaxDate: z.number().optional(),
  })
  .describe(
    "Settings of the step; {} when it has none. On a new step the content links (templateId, addNoteTemplateId, callId) are left out, " +
      "the contents are written after creation; a kept step sends its data back as read, the content link lives in it.",
  );

export type NodeDataKey = keyof z.infer<typeof nodeDataSchema>;
export const NODE_DATA_KEYS = Object.keys(nodeDataSchema.shape) as NodeDataKey[];

export const nodeSchema = z.strictObject({
  id: z.string().min(1).describe("Stable id, equal to the node's key in `nodes`: START for the Start node, a uuid v4 for a new step, the id read for a kept step"),
  type: z.enum(NODE_TYPES).describe("Brick type; only the creatable types can be new"),
  data: nodeDataSchema,
  position: z
    .object({ x: z.number(), y: z.number() })
    .optional()
    .describe("Optional: LGM places new steps by depth from START; keep the positions read for kept steps"),
  // Storage-only keys of a graph read from a campaign, tolerated so that it can be sent back as is.
  valid: z.boolean().optional().describe("Never needed, LGM computes it; tolerated on a node read from a campaign"),
  createdAt: z.number().optional().describe("Tolerated on a node read from a campaign"),
  displayData: z.record(z.string(), z.unknown()).optional().describe("Tolerated on a node read from a campaign"),
});

export const arrowConditionsSchema = z
  .strictObject({
    delay: z
      .enum([...ARROW_DELAYS, UNFINISHED_ARROW_VALUE])
      .describe("How the arrow is followed: AND_THEN, DURING_DELAY, IF_AFTER_DELAY, IF_BOUNCED, or the branch of a split brick"),
    condition: z
      .enum([...ARROW_CONDITIONS, UNFINISHED_ARROW_VALUE])
      .optional()
      .describe("The event or state checked; equals the delay for AND_THEN and the split branches"),
    delayValue: z
      .number()
      .nullable()
      .optional()
      .describe(`Wait in ms, required on DURING_DELAY and IF_AFTER_DELAY arrows, at least ${ONE_DAY_MS} (1 day)`),
  })
  .superRefine((conditions, context) => {
    const allowed = ARROW_CONDITIONS_BY_DELAY[conditions.delay as ArrowDelay];
    if (allowed && !allowed.includes(conditions.condition ?? "")) {
      context.addIssue({
        code: "custom",
        path: ["condition"],
        message: `a ${conditions.delay} arrow needs a condition among ${allowed.join(", ")}`,
      });
    }
  });

export const arrowSchema = z.strictObject({
  id: z.string().min(1).describe("Stable id, equal to the arrow's key in `arrows`: a uuid v4 for a new arrow, the id read for a kept one"),
  from: z.string().min(1).describe("Id of the source node"),
  to: z.string().min(1).describe("Id of the target node (never START)"),
  conditions: arrowConditionsSchema,
  valid: z.boolean().optional().describe("Never needed, LGM computes it; tolerated on an arrow read from a campaign"),
});

export const sequenceGraphSchema = z
  .strictObject({
    nodes: z.record(z.string(), nodeSchema).describe("The steps, keyed by id"),
    arrows: z.record(z.string(), arrowSchema).describe("The links between steps, keyed by id"),
  })
  .describe("The sequence graph, in the format described by get_sequence_graph_guide");

export type SequenceGraphInput = z.infer<typeof sequenceGraphSchema>;

export const customEndingSchema = z
  .array(z.strictObject({ id: z.string().optional(), type: z.string() }))
  .describe("The custom ending steps read from the campaign; only ever sent back unchanged");

const codeList = (values: readonly string[]): string => values.map((value) => `\`${value}\``).join(", ");

const formatDays = (days: number): string => `${days} day${days > 1 ? "s" : ""} = ${days * ONE_DAY_MS}`;

const brickSection = (brick: CreatableBrick): string => {
  const settings =
    brick.settings.length === 0
      ? "- Settings: none (`data: {}`)"
      : `- Settings:\n${brick.settings.map((setting) => `  - \`${setting.key}\`${setting.required ? " (required)" : ""}: ${setting.meaning}`).join("\n")}`;
  const exits = brick.exits.map((exit) => `  - \`${describeExit(exit)}\`: ${exit.meaning}`).join("\n");
  return `### \`${brick.type}\` — ${brick.label}\n${brick.does}.\n${settings}\n- Allowed exits (\`delay/condition\` of the arrows leaving it):\n${exits}`;
};

export const SEQUENCE_GRAPH_EXAMPLE = {
  nodes: {
    START: { id: "START", type: "START", data: {} },
    "1a9f6c2e-3b7d-4e8f-9a0b-1c2d3e4f5a6b": { id: "1a9f6c2e-3b7d-4e8f-9a0b-1c2d3e4f5a6b", type: "PROFESSIONAL_SOCIAL_NETWORK_VISIT_PROFILE", data: {} },
    "2b8e5d1f-4c6a-4f9e-8b1c-2d3e4f5a6b7c": { id: "2b8e5d1f-4c6a-4f9e-8b1c-2d3e4f5a6b7c", type: "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT", data: {} },
    "3c7d4e0a-5b5f-4a1d-9c2d-3e4f5a6b7c8d": { id: "3c7d4e0a-5b5f-4a1d-9c2d-3e4f5a6b7c8d", type: "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE", data: {} },
    "4d6c3f1b-6a4e-4b2c-8d3e-4f5a6b7c8d9e": { id: "4d6c3f1b-6a4e-4b2c-8d3e-4f5a6b7c8d9e", type: "GOOGLE_SEND_EMAIL", data: {} },
  },
  arrows: {
    "5e5b2a0c-7b3d-4c3b-9e4f-5a6b7c8d9e0f": {
      id: "5e5b2a0c-7b3d-4c3b-9e4f-5a6b7c8d9e0f",
      from: "START",
      to: "1a9f6c2e-3b7d-4e8f-9a0b-1c2d3e4f5a6b",
      conditions: { delay: "AND_THEN", condition: "AND_THEN" },
    },
    "6f4a192d-8c2e-4d4a-8f5a-6b7c8d9e0f1a": {
      id: "6f4a192d-8c2e-4d4a-8f5a-6b7c8d9e0f1a",
      from: "1a9f6c2e-3b7d-4e8f-9a0b-1c2d3e4f5a6b",
      to: "2b8e5d1f-4c6a-4f9e-8b1c-2d3e4f5a6b7c",
      conditions: { delay: "AND_THEN", condition: "AND_THEN" },
    },
    "7a3908e1-9d1f-4e5b-9a6b-7c8d9e0f1a2b": {
      id: "7a3908e1-9d1f-4e5b-9a6b-7c8d9e0f1a2b",
      from: "2b8e5d1f-4c6a-4f9e-8b1c-2d3e4f5a6b7c",
      to: "3c7d4e0a-5b5f-4a1d-9c2d-3e4f5a6b7c8d",
      conditions: { delay: "DURING_DELAY", condition: "PROFESSIONAL_SOCIAL_NETWORK_ON_ACCEPT_REQUEST", delayValue: 7 * ONE_DAY_MS },
    },
    "8b28f7f0-0e0a-4f6c-8b7c-8d9e0f1a2b3c": {
      id: "8b28f7f0-0e0a-4f6c-8b7c-8d9e0f1a2b3c",
      from: "2b8e5d1f-4c6a-4f9e-8b1c-2d3e4f5a6b7c",
      to: "4d6c3f1b-6a4e-4b2c-8d3e-4f5a6b7c8d9e",
      conditions: { delay: "IF_AFTER_DELAY", condition: "PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST", delayValue: 7 * ONE_DAY_MS },
    },
  },
};

export const buildSequenceGraphGuide = (): string => `# Campaign sequence graph — guide for the sequence tools

Read this before calling validate_campaign_sequence, create_campaign_with_sequence or replace_campaign_sequence. A
sequence is a graph of steps (nodes) linked by arrows, in the format of the LGM editor. LGM validates every graph
against the rules below and refuses it with the error codes listed at the end; nothing is written on a refusal.

## Recommended flows

**Create a campaign from scratch**
1. Call list_workspaces (with the workspaceId the campaign goes in on a multi-workspace account) and read its
   capabilities: ${NO_CUSTOM_CAMPAIGN_RULE}.
2. Pick a starting point: a public model read with get_public_campaign_sequence (ids from list_public_campaigns) or
   one of the user's campaigns read with get_campaign_sequence, or build the graph from the creatable bricks below.
3. Build the graph: every new node and arrow gets a fresh uuid v4 as id (and key), the Start node is \`${START_NODE_ID}\`.
4. Check it with validate_campaign_sequence (identityId when known: the note and call rules depend on it).
5. Draft every content with the user, then show the whole sequence with preview_campaign_sequence (graph, contents, a
   one-sentence explanation for each step without a message, and the language of the conversation) and wait for the
   user's go in the conversation: once per save, right before it. A change
   asked by the user is applied and the updated sequence shown again; never show it after the save.
6. Create the campaign with create_campaign_with_sequence: it is a draft (READY), nothing is sent.
7. Write the contents with add_campaign_step_message: the message of each message step and the note of each connection
   request (\`newHtml\`), the script of each call step (\`script\`); a voice recording is added in the LGM app.
8. Audience and identity if not given at creation (set_campaign_audience, set_campaign_identity), then launch_campaign.

**Change the workflow of a draft campaign**
1. get_campaign_sequence: keep its \`sequence.modifiedAt\` and the \`readOnly\` ids.
   An arrow left unfinished in the editor (empty delay) can be sent back as read; once edited it needs a delay and a condition.
2. Edit the graph: keep the ids of the steps and arrows you keep (their messages, tasks and stats hang on them) and send
   their \`data\` back as read (the content link lives in it), give new ones a uuid v4, send every read-only brick back
   exactly as read, remove nothing read-only.
3. validate_campaign_sequence with \`campaignId\` (the rules compare with the stored sequence).
4. replace_campaign_sequence with \`expectedSequenceModifiedAt\` = the \`modifiedAt\` read (0 for a sequence never saved
   since its creation). A refusal "modified since it was read" means someone saved in between: read again and redo the
   change on the fresh graph. Only a draft (never launched) campaign can be replaced: the sequence of a launched
   campaign is changed in the LGM app.

## Format

\`\`\`json
{
  "nodes": { "<nodeId>": { "id": "<nodeId>", "type": "<brick type>", "data": { ...settings }, "position": { "x": 0, "y": 0 } } },
  "arrows": { "<arrowId>": { "id": "<arrowId>", "from": "<nodeId>", "to": "<nodeId>", "conditions": { "delay": "...", "condition": "...", "delayValue": 86400000 } } }
}
\`\`\`

- \`nodes\` and \`arrows\` are objects keyed by id; each item's \`id\` equals its key.
- Ids are stable: \`${START_NODE_ID}\` for the Start node, a uuid v4 for anything new, the id read for anything kept. Never renumber.
- \`data\` is always present (\`{}\` when the brick has no setting). The only keys accepted are ${codeList(NODE_DATA_KEYS)}.
- \`position\` is optional: LGM places new steps one column per depth from START; kept steps keep the positions read.
- \`valid\`, \`createdAt\` and \`displayData\` are never needed; a node read from a campaign may be sent back with them.
- At most ${MAX_SEQUENCE_GRAPH_NODES} nodes.

### Arrows
- \`conditions.delay\` is the kind of arrow, \`conditions.condition\` the event or state it waits for; the exits listed per brick give the valid pairs as \`delay/condition\`.
- \`AND_THEN/AND_THEN\`: unconditional, right after the step, no delayValue. To wait between two steps, insert an \`LGM_ADD_DELAY\` node.
- \`DURING_DELAY/<event>\`: followed as soon as the event happens, watched for \`delayValue\` ms; \`IF_AFTER_DELAY/<state>\`: followed once \`delayValue\` ms have passed and the state holds. Both need \`delayValue\`.
- Delays are in milliseconds and last at least 1 day: ${formatDays(1)}, ${formatDays(2)}, ${formatDays(3)}, ${formatDays(7)}, ${formatDays(14)}.
- A brick can have several outgoing arrows with different exits (for example an invitation: one \`DURING_DELAY/PROFESSIONAL_SOCIAL_NETWORK_ON_ACCEPT_REQUEST\` arrow, one \`IF_AFTER_DELAY/PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST\` arrow). One arrow per direction between two nodes, never both directions, never to START, never to itself, every node reachable from START.

## Creatable bricks

${CREATABLE_BRICKS.map(brickSection).join("\n\n")}

## Read-only bricks

These types exist in campaigns but cannot be created or edited through the tools: ${codeList(READ_ONLY_NODE_TYPES)}.
Likewise the "on reply" exits (\`DURING_DELAY/PROFESSIONAL_SOCIAL_NETWORK_ON_REPLY\`, \`DURING_DELAY/GOOGLE_ON_REPLY\`) and the Twitter
branches cannot be created. When a campaign read contains them, get_campaign_sequence lists their ids under
\`readOnly.nodeIds\` and \`readOnly.arrowIds\`: send them back exactly as read (same id, type, data, from, to, conditions)
and remove none of them; the rest of the graph can change around them.

## Ending

The sequence of a created campaign ends automatically: omit \`ending\` and \`customEnding\` (ending \`auto\`, empty
customEnding). On replacement, omit them as well to keep the stored ending, or send back the values read; they cannot be changed.

## Contents

Contents are not part of the graph: on a new step or at creation, leave \`templateId\`, \`addNoteTemplateId\` and \`callId\`
out of \`data\`; a kept step sends its \`data\` back as read, the content link lives in it (LGM keeps it when the input
leaves it out). Once the campaign exists, add_campaign_step_message writes one content per step, with the step's node id
as \`stepId\`:
- a professional social network message or an email: \`newHtml\` (and \`subjectNewHtml\` for an email), with allowed variables only;
- the note of a \`PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT\` request: \`newHtml\` too; the step becomes \`PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE\`, the identity
  needs a Premium or Sales Navigator account and the note is limited to what that account allows;
- a call step: \`script\`, plain text of 1500 characters at most, shown to the user in each call task.
get_campaign_steps lists the message steps and the invitations already noted (\`hasMessage\`); the call steps and the
invitations without a note are not listed: their \`stepId\` is their node id in the graph (get_campaign_sequence). A content
already written is replaced only with \`overwrite: true\`. A voice recording is added in the LGM app. launch_campaign refuses a campaign while a
step has no content.

## Example: visit, invitation, then a professional social network message if accepted or an email after 7 days

\`\`\`json
${JSON.stringify(SEQUENCE_GRAPH_EXAMPLE, null, 2)}
\`\`\`

## Rules and error codes

A refusal lists every broken rule as \`{ code, message, stepIds }\`, stepIds being the node or arrow ids concerned.

| Code | Rule | Fix |
|---|---|---|
${SEQUENCE_GRAPH_ERROR_RULES.map((rule) => `| \`${rule.code}\` | ${rule.rule} | ${rule.fix} |`).join("\n")}

Other refusals of the write tools: \`CAMPAIGN_NAME_TAKEN\` (campaign names are unique in the workspace),
the 403 sentence saying custom campaigns are not included in the current plan (relay it as is; duplicate_campaign of a public
model stays possible), \`CAMPAIGN_ALREADY_LAUNCHED\` (only a draft can be replaced), and the conflict described in the replacement flow.
`;

export const SEQUENCE_GRAPH_GUIDE = buildSequenceGraphGuide();
