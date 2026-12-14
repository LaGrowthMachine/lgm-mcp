/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */

// lgm-apis names the professional social network after the vendor (`linkedinUrl`, `LINKEDIN_ADD_CONTACT`,
// `linkedin_visit`); the MCP's tools, schemas and answers do not. callFlow translates every call with this file: it
// sends `toApi(params)` and returns `fromApi(data)`. A tool calls this file itself only for what callFlow cannot see:
// an argument still under its old name (`keyFromApi`), a list joined into one string before the call (`toApi` under
// its key, before the join), the SQL of ask_your_outbound (`identifiersToApi`) and the cells of its answer that list
// values, in any column (`rowsFromApi`). The API's error messages pass through unchanged, in its own words.
//
// Object keys are translated token by token, except the ids under which a graph keeps its `nodes` and `arrows`. A
// string value is translated only under a key that carries the API's values: one listed in API_VALUES (or several
// joined by the `-AND-` condition combinator) under a key of VALUE_KEYS, a channel of CHANNEL_VALUES under a key of
// CHANNEL_KEYS; on those lists alone the translation is a bijection. Any other value — a campaign or an audience
// named `LINKEDIN_FOLLOW`, a URL, a message, an id — is the user's data and stays as is, both ways. The variables
// of a message template are translated in any string, inside their own syntax only.

type Rules = ReadonlyArray<readonly [RegExp, string]>;

const API_TO_MCP: Rules = [
  [/(?<=^|_)LINKEDIN(?=_|$)/g, "PROFESSIONAL_SOCIAL_NETWORK"],
  [/(?<=^|_)linkedin(?=_|$)/g, "professional_social_network"],
  // camelCase only: a lone `Linkedin`/`LinkedIn` is a name, data.
  [/^linkedin(?=[A-Z0-9])/g, "professionalSocialNetwork"],
];

const MCP_TO_API: Rules = [
  [/(?<=^|_)PROFESSIONAL_SOCIAL_NETWORK(?=_|$)/g, "LINKEDIN"],
  [/(?<=^|_)professional_social_network(?=_|$)/g, "linkedin"],
  [/^professionalSocialNetwork(?=[A-Z0-9])/g, "linkedin"],
];

// The channel alone: ACTION_CHANNELS, MessageChannel, AudienceTypes (`LINKEDIN`); CHANNELS keys, the /inbox/linkedin
// route and the channel of an identity preference (`linkedin`). Translated only in a route segment, under a key
// that carries a channel (an audience's `type` included) and in a cell of ask_your_outbound; anywhere else it is
// data, a campaign named `LINKEDIN`.
export const CHANNEL_VALUES = ["LINKEDIN", "linkedin"] as const;
const CHANNEL_KEYS = new Set(["channel", "channels", "lastMessageType", "type"]);

// The keys that carry a value of API_VALUES, from the /flow presenters, the sequence graph and the refusals: the
// `type` of a log, brick, step, message, task or BigQuery row; the `stepType` of a lead's message; the bricks
// between two steps (`via`, get_campaign_steps); the `delay` and `condition` of an arrow or a step link; a refusal's
// `code` or `reason`; the `attributeId` of a "Has attribute?" brick; an `enrichType`. An array's items count as its key's.
const VALUE_KEYS = new Set(["type", "stepType", "via", "delay", "condition", "code", "attributeId", "enrichType", "reason"]);

// The values of lgm-apis that name the network, in its words. A value missing here reaches the host as the API
// wrote it, and its MCP spelling reaches the API untranslated: extend the list with the API's enums, and VALUE_KEYS
// with a new key that carries one.
export const API_VALUES = [
  // The lead attribute checked by a "Has attribute?" brick (sequenceGraph/editableBricks.ts, LEAD_ATTRIBUTES_TO_CHECK).
  "linkedinUrl",
  // CRM engagement type (CrmEngagementType, Types/user.ts).
  "LINKEDIN_MESSAGE",
  // Why a line of unsubscribe_leads is refused (LeadUnsubscribeLineRefusal, Types/leads.ts).
  "invalid_linkedin_url",
  // Enrichment type (Types/enrichJob.ts).
  "LINKEDIN_ENRICH",
  // Launch and content refusal codes (Campaign/interface.ts).
  "IDENTITY_NOT_CONNECTED_TO_LINKEDIN",
  "LINKEDIN_INVITE_NOTE_NOT_AVAILABLE",
  // Sequence bricks that are not log types (seqV2ToSeqV1/actionsList.ts).
  "LINKEDIN_ADD_CONTACT_WITH_NOTE_A",
  "LINKEDIN_ADD_CONTACT_WITH_NOTE_B",
  "LINKEDIN_DIRECT_MESSAGE_AB",
  // Log and action types (ActionsType, Types/actions.ts): lead logs, BigQuery `type`, sequence bricks and conditions.
  "CREATE_AUDIENCE_FROM_LINKEDIN",
  "LINKEDIN_ACCEPT_REQUEST",
  "LINKEDIN_ADD_CONTACT",
  "LINKEDIN_ADD_CONTACT_BATCH",
  "LINKEDIN_ADD_CONTACT_SKIPPED",
  "LINKEDIN_ADD_CONTACT_WITH_NOTE",
  "LINKEDIN_ADD_CONTACT_WITH_NOTE_AB",
  "LINKEDIN_ADD_CONTACT_WITHOUT_NOTE",
  "LINKEDIN_AUTO_WITHDRAW_INVITATIONS",
  "LINKEDIN_CHECK_FOR_REPLY",
  "LINKEDIN_CHECK_REQUEST_ACCEPTED",
  "LINKEDIN_CONNECTION_REQUEST_WITHDREW",
  "LINKEDIN_DENY_REQUEST",
  "LINKEDIN_DIRECT_MESSAGE",
  "LINKEDIN_DIRECT_VOICE",
  "LINKEDIN_ENRICH_CONTACT",
  "LINKEDIN_ENRICH_CONTACT_PENDING",
  "LINKEDIN_EXPORT_CONTACT",
  "LINKEDIN_FOLLOW",
  "LINKEDIN_GET_LAST_MESSAGES",
  "LINKEDIN_HAS_NOT_REPLY",
  "LINKEDIN_HAS_REPLY",
  "LINKEDIN_IDENTITY_DISCONNECTED",
  "LINKEDIN_IS_ACTIVE",
  "LINKEDIN_IS_NOT_ACTIVE",
  "LINKEDIN_LEAD_HAS_VISIT",
  "LINKEDIN_LIKE_POST",
  "LINKEDIN_NEW_RELATION",
  "LINKEDIN_NEW_RELATION_ADDED",
  "LINKEDIN_NO_VISIT_BACK",
  "LINKEDIN_ON_ACCEPT_REQUEST",
  "LINKEDIN_ON_OPEN",
  "LINKEDIN_ON_REPLY",
  "LINKEDIN_ON_VISIT_BACK",
  "LINKEDIN_RESYNC_ACCEPTED_INVITATIONS",
  "LINKEDIN_SET_CONV_READ",
  "LINKEDIN_SET_CONV_UNREAD",
  "LINKEDIN_SSI",
  "LINKEDIN_STATS",
  "LINKEDIN_STATS_SSI",
  "LINKEDIN_STOP_ADD_CONTACT",
  "LINKEDIN_SYNC_CONVERSATIONS",
  "LINKEDIN_VISIT_BACK",
  "LINKEDIN_VISIT_ENRICH",
  "LINKEDIN_VISIT_LIMIT_DECREASE",
  "LINKEDIN_VISIT_PROFILE",
  "LINKEDIN_WHEN_ACCEPT_REQUEST",
  "LINKEDIN_WITHDRAW_INVITATIONS",
] as const;

const translateToken = (token: string, rules: Rules): string =>
  rules.reduce((translated, [pattern, replacement]) => translated.replace(pattern, replacement), token);

type Direction = { rules: Rules; values: ReadonlySet<string>; channels: ReadonlySet<string> };
const inMcpWords = (values: readonly string[]) => new Set(values.map((value) => translateToken(value, API_TO_MCP)));
const FROM_API: Direction = { rules: API_TO_MCP, values: new Set(API_VALUES), channels: new Set(CHANNEL_VALUES) };
const TO_API: Direction = { rules: MCP_TO_API, values: inMcpWords(API_VALUES), channels: inMcpWords(CHANNEL_VALUES) };

// A channel under a key that carries one, a listed value (or listed values joined by `-AND-`) under a key that
// carries one; undefined for anything else.
const translateValue = (value: string, { rules, values, channels }: Direction, key?: string): string | undefined => {
  if (key === undefined) return undefined;
  if (CHANNEL_KEYS.has(key) && channels.has(value)) return translateToken(value, rules);
  const parts = value.split("-AND-");
  return VALUE_KEYS.has(key) && parts.every((part) => values.has(part))
    ? parts.map((part) => translateToken(part, rules)).join("-AND-")
    : undefined;
};

const IDENTIFIERS_IN_TEXT = /[A-Za-z0-9_]+/g;
const translateIdentifiers = (text: string, rules: Rules): string =>
  text.replace(IDENTIFIERS_IN_TEXT, (token) => translateToken(token, rules));

// `<var name="linkedinUrl"/>` in newHtml, in every form HtmlTemplateLib parses (`default` first, even holding a `>`,
// single quotes, spaces around `=`), `{{linkedinUrl}}` in the rendered contentHtml; `lead.` / `identity.` prefixes included.
const TEMPLATE_VARIABLES = [/(<var\b(?:[^>"']|"[^"]*"|'[^']*')*?\bname\s*=\s*["']?)([\w.]+)/g, /(\{\{\s*)([\w.]+)/g];
const translateTemplateVariables = (text: string, rules: Rules): string =>
  TEMPLATE_VARIABLES.reduce(
    (translated, pattern) => translated.replace(pattern, (_match, opening: string, name: string) => opening + translateIdentifiers(name, rules)),
    text,
  );

const IDENTIFIER_KEY = /^[A-Za-z0-9_]+(?:-AND-[A-Za-z0-9_]+)*$/;
const translateKey = (key: string, { rules }: Direction): string => (IDENTIFIER_KEY.test(key) ? translateIdentifiers(key, rules) : key);
const translateString = (value: string, direction: Direction, key?: string): string =>
  translateValue(value, direction, key) ?? translateTemplateVariables(value, direction.rules);

// The entries of a graph's `nodes` and `arrows` sit under their id, written by the host or the API: kept as is.
const ENTRIES_BY_ID = new Set(["nodes", "arrows"]);

// `key`: the one the value sits under, an array's items included.
const translateDeep = (value: unknown, direction: Direction, key?: string): unknown => {
  if (typeof value === "string") return translateString(value, direction, key);
  if (Array.isArray(value)) return value.map((item) => translateDeep(item, direction, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([itemKey, item]) => [
        translateKey(itemKey, direction),
        ENTRIES_BY_ID.has(itemKey) && item && typeof item === "object" && !Array.isArray(item)
          ? Object.fromEntries(Object.entries(item).map(([id, entry]) => [id, translateDeep(entry, direction)]))
          : translateDeep(item, direction, itemKey),
      ]),
    );
  }
  return value;
};

export const toApi = <T>(value: T): T => translateDeep(value, TO_API) as T;
export const fromApi = <T>(value: T): T => translateDeep(value, FROM_API) as T;
export const keyFromApi = (key: string): string => translateKey(key, FROM_API);

// An API route segment (`/inbox/professional_social_network` → `/inbox/linkedin`).
export const pathToApi = (path: string): string =>
  path
    .split("/")
    .map((segment) => translateValue(segment, TO_API, "channel") ?? segment)
    .join("/");

// Free text whose identifiers are meant as API identifiers: the SQL of ask_your_outbound, whose values
// (`'PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT'`, the `'PROFESSIONAL_SOCIAL_NETWORK_'` prefix) and aliases are stored
// or read by BigQuery in the API's words.
export const identifiersToApi = (text: string): string => translateIdentifiers(text, MCP_TO_API);

// A string cell of ask_your_outbound made only of identifiers of one case, alone or listed (`STRING_AGG(type, ', ')`,
// `' > '`, spaces, new lines, `TO_JSON_STRING(ARRAY_AGG(type))`): each listed value or channel is translated, a
// lowercase one (`LOWER(channel)`) through its uppercase form. The logs table has no column a user names, so such a
// cell holds a `type` or a channel, whatever the alias of its column.
const SEPARATOR = String.raw`[\s,;|>\[\]"]`;
const listOf = (token: string) => new RegExp(`^${SEPARATOR}*${token}(?:${SEPARATOR}+${token})*${SEPARATOR}*$`);
const UPPERCASE_LIST = listOf("[A-Z0-9_]+");
const LOWERCASE_LIST = listOf("[a-z0-9_]+");
const valueFromApi = (token: string): string => translateValue(token, FROM_API, "type") ?? token;
const valueListFromApi = (cell: string): string => {
  if (UPPERCASE_LIST.test(cell)) return cell.replace(/[A-Z0-9_]+/g, valueFromApi);
  if (LOWERCASE_LIST.test(cell)) return cell.replace(/[a-z0-9_]+/g, (token) => valueFromApi(token.toUpperCase()).toLowerCase());
  return cell;
};

export const rowsFromApi = (rows: unknown): unknown => {
  if (typeof rows === "string") return valueListFromApi(rows);
  if (Array.isArray(rows)) return rows.map(rowsFromApi);
  if (rows && typeof rows === "object") return Object.fromEntries(Object.entries(rows).map(([key, cell]) => [key, rowsFromApi(cell)]));
  return rows;
};
