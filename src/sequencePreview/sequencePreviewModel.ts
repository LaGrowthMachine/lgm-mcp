/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import { describeExit, ONE_DAY_MS, SequenceGraphInput, START_NODE_ID } from "../sequenceGraphContract";
import { DEFAULT_PREVIEW_LANGUAGE, PREVIEW_LABELS, PreviewLanguage } from "./previewLabels";
import { PREVIEW_PHRASES, PreviewPhrases } from "./previewPhrases";

export interface SequencePreviewStepContent {
  subject?: string;
  body?: string;
  script?: string;
  // A line shown with the settings, for what the graph only holds as an id (the name of an audience, for example).
  detail?: string;
  // What the step is for in this sequence, in one sentence: shown when the step is opened and shows no message.
  explanation?: string;
}

export interface SequencePreviewInput {
  name: string;
  graph: SequenceGraphInput;
  contents?: Record<string, SequencePreviewStepContent>;
  language?: PreviewLanguage;
}

export interface UnshowableContent {
  stepId: string;
  problem: string;
}

type GraphNode = SequenceGraphInput["nodes"][string];
type GraphArrow = SequenceGraphInput["arrows"][string];
type Placement = { column: number; row: number };

const CONTENT_PREVIEW_LENGTH = 120;

// The names the LGM editor shows on its bricks (lgm-web-app actionsList), never translated.
const EDITOR_STEP_NAMES: Record<string, string> = {
  START: "Start",
  PROFESSIONAL_SOCIAL_NETWORK_VISIT_PROFILE: "Visit profile",
  PROFESSIONAL_SOCIAL_NETWORK_VISIT_ENRICH: "Visit and enrich",
  MANUAL_TASK_CALL: "Call",
  PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT: "Add relation",
  PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE: "Add relation",
  PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE_AB: "Add relation (A/B)",
  PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE_A: "Add relation (A)",
  PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE_B: "Add relation (B)",
  PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE: "Send Message",
  PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE_AB: "Send Message (A/B)",
  PROFESSIONAL_SOCIAL_NETWORK_DIRECT_VOICE: "Send Voice",
  PROFESSIONAL_SOCIAL_NETWORK_FOLLOW: "Follow",
  PROFESSIONAL_SOCIAL_NETWORK_LIKE_POST: "Like Post",
  GOOGLE_SEND_EMAIL: "Send email",
  GOOGLE_SEND_EMAIL_AB: "Send email (A/B)",
  TWITTER_TWEET: "Tweet",
  TWITTER_FAVOURITE: "Favorite",
  TWITTER_RETWEET: "Retweet",
  TWITTER_FOLLOW: "Follow",
  TWITTER_UNFOLLOW: "Unfollow",
  TWITTER_SEND_MESSAGE: "Send DM",
  LGM_ADD_TO_CAMPAIGN: "Add to audience",
  LGM_ADD_DELAY: "Wait",
  LGM_WEBHOOK: "Webhook",
  LGM_END_CAMPAIGN: "End sequence",
  LGM_CONVERTED: "Reach goal",
  LGM_HAS_ATTRIBUTE: "Has Attribute?",
  PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST: "Is a contact?",
  TWITTER_FOLLOW_BACK: "Follow me?",
  PROFESSIONAL_SOCIAL_NETWORK_IS_ACTIVE: "Is active?",
};
const STEP_KINDS: Record<string, SequencePreview.StepKind> = {
  START: "start",
  LGM_END_CAMPAIGN: "end",
  LGM_CONVERTED: "end",
  LGM_ADD_DELAY: "wait",
  LGM_HAS_ATTRIBUTE: "split",
  PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST: "split",
  PROFESSIONAL_SOCIAL_NETWORK_IS_ACTIVE: "split",
  TWITTER_FOLLOW_BACK: "split",
};
const CONTENT_KINDS: Record<string, SequencePreview.ContentKind> = {
  GOOGLE_SEND_EMAIL: "email",
  GOOGLE_SEND_EMAIL_AB: "email",
  PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE: "message",
  PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE_AB: "message",
  PROFESSIONAL_SOCIAL_NETWORK_DIRECT_VOICE: "message",
  TWITTER_SEND_MESSAGE: "message",
  PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE: "note",
  PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE_AB: "note",
  PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE_A: "note",
  PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE_B: "note",
  MANUAL_TASK_CALL: "script",
};
// The conditions in two or three words, for the graph: the full sentence (previewPhrases.ts) would not fit between two
// bricks. Like the names of the bricks, they stay in English whatever the language of the conversation.
const CONDITION_SHORT_LABELS: Record<keyof PreviewPhrases["conditions"], string> = {
  "DURING_DELAY/PROFESSIONAL_SOCIAL_NETWORK_ON_ACCEPT_REQUEST": "Accepted",
  "DURING_DELAY/PROFESSIONAL_SOCIAL_NETWORK_ON_VISIT_BACK": "Visited back",
  "DURING_DELAY/GOOGLE_ON_OPEN": "Opened",
  "DURING_DELAY/GOOGLE_ON_CLICKED": "Clicked",
  "DURING_DELAY/PROFESSIONAL_SOCIAL_NETWORK_ON_REPLY": "Replied",
  "DURING_DELAY/GOOGLE_ON_REPLY": "Replied",
  "DURING_DELAY/TWITTER_FOLLOW_BACK": "Followed back",
  "IF_AFTER_DELAY/PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST": "Not accepted",
  "IF_AFTER_DELAY/PROFESSIONAL_SOCIAL_NETWORK_NO_VISIT_BACK": "No visit back",
  "IF_AFTER_DELAY/PROFESSIONAL_SOCIAL_NETWORK_HAS_NOT_REPLY": "No reply",
  "IF_AFTER_DELAY/GOOGLE_NO_REPLY": "No reply",
  "IF_AFTER_DELAY/GOOGLE_NO_REPLY-AND-GOOGLE_OPENED": "Opened, no reply",
  "IF_AFTER_DELAY/GOOGLE_NO_REPLY-AND-GOOGLE_NOT_OPENED": "Not opened",
  "IF_AFTER_DELAY/GOOGLE_NO_REPLY-AND-GOOGLE_HAS_CLICKED": "Clicked, no reply",
  "IF_AFTER_DELAY/GOOGLE_NO_REPLY-AND-GOOGLE_HAS_NOT_CLICKED": "No click",
  "IF_AFTER_DELAY/TWITTER_DONT_FOLLOW_BACK": "No follow back",
  "IF_AFTER_DELAY/AND_THEN": "",
  "IF_BOUNCED/GOOGLE_ON_BOUNCED": "Bounced",
  "LGM_HAS_ATTRIBUTE/LGM_HAS_ATTRIBUTE": "Yes",
  "LGM_HAS_NOT_ATTRIBUTE/LGM_HAS_NOT_ATTRIBUTE": "No",
  "PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST/PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST": "Yes",
  "PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST/PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST": "No",
  "PROFESSIONAL_SOCIAL_NETWORK_IS_ACTIVE/PROFESSIONAL_SOCIAL_NETWORK_IS_ACTIVE": "Yes",
  "PROFESSIONAL_SOCIAL_NETWORK_IS_NOT_ACTIVE/PROFESSIONAL_SOCIAL_NETWORK_IS_NOT_ACTIVE": "No",
  "TWITTER_FOLLOW_BACK/TWITTER_FOLLOW_BACK": "Yes",
  "TWITTER_DONT_FOLLOW_BACK/TWITTER_DONT_FOLLOW_BACK": "No",
};
const TIMED_DELAYS = new Set(["DURING_DELAY", "IF_AFTER_DELAY"]);
// The colour of a brick follows its channel (the prefix of its type); the others are named here.
const STEP_FAMILIES: Record<string, SequencePreview.StepFamily> = {
  START: "start",
  MANUAL_TASK_CALL: "call",
  LGM_ADD_DELAY: "wait",
};
const CHANNEL_FAMILIES: Array<[string, SequencePreview.StepFamily]> = [
  ["PROFESSIONAL_SOCIAL_NETWORK_", "professional_social_network"],
  ["GOOGLE_", "email"],
  ["TWITTER_", "x"],
];
const FAMILY_ICONS: Record<SequencePreview.StepFamily, SequencePreview.StepIcon> = {
  start: "play",
  professional_social_network: "professional_social_network",
  email: "mail",
  x: "x",
  call: "phone",
  wait: "clock",
  condition: "condition",
  tool: "tool",
};
const STEP_ICONS: Record<string, SequencePreview.StepIcon> = {
  LGM_ADD_TO_CAMPAIGN: "audience",
  LGM_CONVERTED: "goal",
  LGM_END_CAMPAIGN: "stop",
};
// The channels a sequence is summed up with. The network's own name cannot be shown, so a description stands for it,
// in the preview's language like every other label; Email, X and Call are the names LGM itself shows.
const channelNames = (labels: SequencePreview.Labels): Partial<Record<SequencePreview.StepFamily, string>> => ({
  professional_social_network: labels.professionalSocialNetwork,
  email: "Email",
  x: "X",
  call: "Call",
});
const MESSAGE_KINDS = new Set<SequencePreview.ContentKind>(["message", "email"]);
// The "no" side of a split, and the exits that wait for something not to happen: drawn below the others.
const NEGATIVE_DELAYS = new Set([
  "IF_AFTER_DELAY",
  "IF_BOUNCED",
  "LGM_HAS_NOT_ATTRIBUTE",
  "PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST",
  "PROFESSIONAL_SOCIAL_NETWORK_IS_NOT_ACTIVE",
  "TWITTER_DONT_FOLLOW_BACK",
]);
const LAST_CODE_POINT = 0x10ffff;
const HTML_ENTITIES: Record<string, string> = { "&nbsp;": " ", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&#x27;": "'", "&apos;": "'" };

const humanize = (type: string): string => {
  const words = type.toLowerCase().split("_").join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export const stepLabel = (type: string): string => EDITOR_STEP_NAMES[type] ?? humanize(type);

const stepKind = (type: string): SequencePreview.StepKind => STEP_KINDS[type] ?? "action";

// A question asked about the lead is drawn as a condition, whatever its channel.
const stepFamily = (type: string): SequencePreview.StepFamily => {
  if (stepKind(type) === "split") {
    return "condition";
  }
  const channel = CHANNEL_FAMILIES.find(([prefix]) => type.startsWith(prefix));
  return STEP_FAMILIES[type] ?? channel?.[1] ?? "tool";
};

const stepIcon = (type: string): SequencePreview.StepIcon => STEP_ICONS[type] ?? FAMILY_ICONS[stepFamily(type)];

const carriesNote = (node: GraphNode): boolean =>
  node.data.invite === true || Boolean(node.data.addNoteTemplateId) || node.data.addNoteIsCustomMessage === true;

const contentKind = (node: GraphNode): SequencePreview.ContentKind | null => {
  if (node.type === "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT") {
    return carriesNote(node) ? "note" : null;
  }
  return CONTENT_KINDS[node.type] ?? null;
};

const isPhraseOf = <Key extends string>(phrases: Record<Key, string>, key: string): key is Key =>
  Object.prototype.hasOwnProperty.call(phrases, key);

// Each placeholder is replaced once: a value that holds braces or a "$" (an id read from the graph) is written as given.
const fill = (phrase: string, values: Record<string, string>): string =>
  phrase.replace(/\{(\w+)\}/g, (placeholder, name: string) => (isPhraseOf(values, name) ? values[name] : placeholder));

// A delay in days, to one decimal, written as the language writes it: "1.5 days", "1,5 jour", "1,5 Tage".
const days = (milliseconds: number, phrases: PreviewPhrases): string => {
  const count = Math.round((milliseconds / ONE_DAY_MS) * 10) / 10;
  const written = new Intl.NumberFormat(phrases.locale, { maximumFractionDigits: 1, useGrouping: false }).format(count);
  const isSingular = new Intl.PluralRules(phrases.locale).select(count) === "one";
  return fill(isSingular ? phrases.dayOne : phrases.dayMany, { count: written });
};

// An arrow that goes on without a condition (AND_THEN, or the obsolete IF_AFTER_DELAY/AND_THEN) is neither a yes nor a no.
const branchOf = (conditions: GraphArrow["conditions"]): SequencePreview.Link["branch"] => {
  if (conditions.delay === "AND_THEN" || conditions.delay === "" || conditions.condition === "AND_THEN") {
    return null;
  }
  return NEGATIVE_DELAYS.has(conditions.delay) ? "no" : "yes";
};

// The exit of a step told in full, in the language of the conversation. An exit the recap has no sentence for is told by
// its raw name rather than left out.
export const linkLabel = (conditions: GraphArrow["conditions"], language: PreviewLanguage = DEFAULT_PREVIEW_LANGUAGE): string => {
  const phrases = PREVIEW_PHRASES[language];
  if (conditions.delay === "AND_THEN") {
    return "";
  }
  if (conditions.delay === "") {
    return phrases.unfinishedLink;
  }
  const key = describeExit(conditions);
  const condition = isPhraseOf(phrases.conditions, key) ? phrases.conditions[key] : key;
  const delay = typeof conditions.delayValue === "number" ? days(conditions.delayValue, phrases) : null;
  if (delay && conditions.delay === "DURING_DELAY") {
    return fill(phrases.within, { condition, delay });
  }
  if (delay && conditions.delay === "IF_AFTER_DELAY") {
    return fill(phrases.after, { condition, delay });
  }
  return condition;
};

export const linkShortLabel = (conditions: GraphArrow["conditions"]): string => {
  if (conditions.delay === "AND_THEN") {
    return "";
  }
  if (conditions.delay === "") {
    return "(unfinished)";
  }
  const key = describeExit(conditions);
  return isPhraseOf(CONDITION_SHORT_LABELS, key) ? CONDITION_SHORT_LABELS[key] : key;
};

const linkDelayDays = (conditions: GraphArrow["conditions"]): number | null =>
  TIMED_DELAYS.has(conditions.delay) && typeof conditions.delayValue === "number" ? conditions.delayValue / ONE_DAY_MS : null;

// "Professional social network + Email · 5 messages": the channels in the order the sequence reaches them, then the messages it sends.
const summarize = (steps: SequencePreview.Step[], labels: SequencePreview.Labels): string => {
  const names = channelNames(labels);
  const channels = steps.flatMap((step) => names[step.family] ?? []).filter((name, index, all) => all.indexOf(name) === index);
  const messageCount = steps.filter((step) => step.contentKind !== null && MESSAGE_KINDS.has(step.contentKind)).length;
  const messages = messageCount === 1 ? labels.messagesOne : labels.messagesMany.replace("{count}", String(messageCount));
  return [channels.join(" + "), ...(messageCount > 0 ? [messages] : [])].filter((part) => part.length > 0).join(" · ");
};

// The settings as the user reads them, in the language of the conversation; a detail given with the contents replaces the
// raw id of an audience or an attribute.
const settingLines = ({ node, detail, phrases }: { node: GraphNode; detail?: string; phrases: PreviewPhrases }): string[] => {
  const { data } = node;
  const lines: string[] = [];
  if (typeof data.delay === "number") {
    lines.push(fill(phrases.wait, { delay: days(data.delay, phrases) }));
  }
  if (data.attributeId && !detail) {
    lines.push(fill(phrases.attribute, { value: data.attributeId }));
  }
  if (data.lastpostdateId) {
    const period = isPhraseOf(phrases.postPeriods, data.lastpostdateId) ? phrases.postPeriods[data.lastpostdateId] : data.lastpostdateId;
    lines.push(fill(phrases.postPeriod, { period }));
  }
  if (typeof data.relationThreshold === "number") {
    lines.push(fill(phrases.connections, { count: String(data.relationThreshold) }));
  }
  if (data.audienceId && !detail) {
    lines.push(fill(phrases.audience, { value: data.audienceId }));
  }
  if (node.type === "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT" && carriesNote(node)) {
    lines.push(phrases.withNote);
  }
  if (data.isCustomMessage || data.addNoteIsCustomMessage) {
    lines.push(phrases.handwritten);
  }
  if (detail) {
    lines.push(detail);
  }
  return lines;
};

const numericEntity = (entity: string, code: string): string => {
  const codePoint = Number(code);
  return codePoint > 0 && codePoint <= LAST_CODE_POINT ? String.fromCodePoint(codePoint) : entity;
};

// A drafted content arrives in the format of the editor: the recap shows it as text, with what the user must be able to
// check before saving. A variable and the signature read {{name}}, a spin {a|b}, a link its text followed by its address,
// an empty paragraph a blank line. `&amp;` is decoded last so that an escaped entity written by the user stays escaped.
export const contentToText = (html: string): string =>
  html
    .replace(/<var\b[^>]*?(?:name|data-name)="([^"]+)"[^>]*>(?:<\/var>)?/gi, "{{$1}}")
    .replace(/<signature\b[^>]*>(?:<\/signature>)?/gi, "{{signature}}")
    .replace(/<spin\b[^>]*>([\s\S]*?)<\/spin>/gi, "{$1}")
    .replace(/<a\b[^>]*?href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_link, address: string, text: string) =>
      text.trim() === address ? address : `${text} (${address})`,
    )
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<p\s*\/>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(nbsp|lt|gt|quot|#39|#x27|apos);/gi, (entity) => HTML_ENTITIES[entity.toLowerCase()] ?? entity)
    .replace(/&#(\d+);/g, numericEntity)
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const stepContent = (kind: SequencePreview.ContentKind | null, content?: SequencePreviewStepContent): SequencePreview.StepContent | null => {
  if (!kind || !content) {
    return null;
  }
  const subject = kind === "email" && content.subject ? contentToText(content.subject) : undefined;
  const body = kind !== "script" && content.body ? contentToText(content.body) : undefined;
  const script = kind === "script" ? content.script?.trim() : undefined;
  if (!subject && !body && !script) {
    return null;
  }
  return { ...(subject && { subject }), ...(body && { body }), ...(script && { script }) };
};

// The contents the recap could not show: the user would validate something other than what will be saved.
export const findUnshowableContents = (graph: SequenceGraphInput, contents: Record<string, SequencePreviewStepContent> = {}): UnshowableContent[] =>
  Object.entries(contents).flatMap(([stepId, content]) => {
    const node = graph.nodes[stepId];
    if (!node) {
      return [{ stepId, problem: "is not the id of a step of the graph (contents are keyed by node id)" }];
    }
    const kind = contentKind(node);
    const label = stepLabel(node.type);
    const problems: string[] = [];
    if (content.script && kind !== "script") {
      problems.push(`is a ${label} step, only a Call step takes a script`);
    }
    if (content.body && node.type === "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT" && !kind) {
      problems.push("is an invitation sent without a note: set data.invite to true to carry the note, or drop the body");
    } else if (content.body && (kind === null || kind === "script")) {
      problems.push(`is a ${label} step, which carries no message`);
    }
    if (content.subject && kind !== "email") {
      problems.push(`is a ${label} step, only an email has a subject`);
    }
    return problems.map((problem) => ({ stepId, problem }));
  });

const sortedIds = (bricks: Record<string, unknown>): string[] => Object.keys(bricks).sort();

// One column per depth from START, the "yes" exits above the "no" exits: the layout of the LGM editor, simplified.
const placeSteps = (graph: SequenceGraphInput): Map<string, Placement> => {
  const arrowsFrom = new Map<string, GraphArrow[]>();
  for (const arrowId of sortedIds(graph.arrows)) {
    const arrow = graph.arrows[arrowId];
    arrowsFrom.set(arrow.from, [...(arrowsFrom.get(arrow.from) ?? []), arrow]);
  }
  const branchOrder = (arrow: GraphArrow): number => (branchOf(arrow.conditions) === "no" ? 1 : 0);
  const exitsOf = (nodeId: string): GraphArrow[] =>
    [...(arrowsFrom.get(nodeId) ?? [])].sort((a, b) => branchOrder(a) - branchOrder(b) || a.id.localeCompare(b.id));
  const childrenOf = (nodeId: string): string[] =>
    exitsOf(nodeId)
      .map((arrow) => arrow.to)
      .filter((childId, index, children) => children.indexOf(childId) === index && graph.nodes[childId] !== undefined);

  // The arrows that close a loop: those that lead back to a step the walk from START has not left yet.
  const closingArrows = new Set<GraphArrow>();
  const walked = new Set<string>();
  const underWay = new Set<string>();
  const walk = (nodeId: string): void => {
    walked.add(nodeId);
    underWay.add(nodeId);
    for (const arrow of exitsOf(nodeId)) {
      if (underWay.has(arrow.to)) {
        closingArrows.add(arrow);
      } else if (!walked.has(arrow.to) && graph.nodes[arrow.to] !== undefined) {
        walk(arrow.to);
      }
    }
    underWay.delete(nodeId);
  };
  if (graph.nodes[START_NODE_ID]) {
    walk(START_NODE_ID);
  }

  const columns = new Map<string, number>();
  const queue: string[] = graph.nodes[START_NODE_ID] ? [START_NODE_ID] : [];
  columns.set(START_NODE_ID, 0);
  while (queue.length > 0) {
    const nodeId = queue.shift() as string;
    for (const childId of childrenOf(nodeId)) {
      if (!columns.has(childId)) {
        columns.set(childId, (columns.get(nodeId) ?? 0) + 1);
        queue.push(childId);
      }
    }
  }
  // A step reached by several paths sits after the longest one, so that no link is drawn backwards but the one that
  // closes a loop: followed here, it would push the steps of its loop one column further at each pass.
  const arrows = sortedIds(graph.arrows)
    .map((arrowId) => graph.arrows[arrowId])
    .filter((arrow) => !closingArrows.has(arrow));
  for (const _pass of columns.keys()) {
    const pushed = arrows.filter((arrow) => {
      const from = columns.get(arrow.from);
      const to = columns.get(arrow.to);
      if (from === undefined || to === undefined || to > from) {
        return false;
      }
      columns.set(arrow.to, from + 1);
      return true;
    });
    if (pushed.length === 0) {
      break;
    }
  }

  const placements = new Map<string, Placement>();
  const nextRowByColumn: number[] = [];
  const place = (nodeId: string, preferredRow: number): void => {
    const column = columns.get(nodeId) ?? 0;
    const row = Math.max(preferredRow, nextRowByColumn[column] ?? 0);
    placements.set(nodeId, { column, row });
    nextRowByColumn[column] = row + 1;
    childrenOf(nodeId).forEach((childId, index) => {
      if (!placements.has(childId)) {
        place(childId, row + index);
      }
    });
  };
  if (graph.nodes[START_NODE_ID]) {
    place(START_NODE_ID, 0);
  }
  for (const nodeId of sortedIds(graph.nodes)) {
    if (!placements.has(nodeId)) {
      place(nodeId, nextRowByColumn[0] ?? 0);
    }
  }
  return placements;
};

export const buildSequencePreviewModel = (input: SequencePreviewInput): SequencePreview.Model => {
  const language = input.language ?? DEFAULT_PREVIEW_LANGUAGE;
  const phrases = PREVIEW_PHRASES[language];
  const placements = placeSteps(input.graph);
  const steps: SequencePreview.Step[] = sortedIds(input.graph.nodes).map((nodeId) => {
    const node = input.graph.nodes[nodeId];
    const kind = contentKind(node);
    const content = input.contents?.[nodeId];
    const shown = stepContent(kind, content);
    const placement = placements.get(nodeId) ?? { column: 0, row: 0 };
    return {
      id: nodeId,
      type: node.type,
      label: stepLabel(node.type),
      number: null,
      waitDays: node.type === "LGM_ADD_DELAY" && typeof node.data.delay === "number" ? node.data.delay / ONE_DAY_MS : null,
      kind: stepKind(node.type),
      family: stepFamily(node.type),
      icon: stepIcon(node.type),
      contentKind: kind,
      content: shown,
      // Next to a message, an explanation could be read as part of what is sent.
      explanation: shown ? null : content?.explanation?.trim() || null,
      settings: settingLines({ node, detail: content?.detail, phrases }),
      column: placement.column,
      row: placement.row,
    };
  });
  steps.sort((a, b) => a.column - b.column || a.row - b.row || a.id.localeCompare(b.id));
  steps
    .filter((step) => step.kind !== "start")
    .forEach((step, index) => {
      step.number = index + 1;
    });
  const links: SequencePreview.Link[] = sortedIds(input.graph.arrows).map((arrowId) => {
    const arrow = input.graph.arrows[arrowId];
    return {
      id: arrowId,
      from: arrow.from,
      to: arrow.to,
      label: linkLabel(arrow.conditions, language),
      short: linkShortLabel(arrow.conditions),
      delayDays: linkDelayDays(arrow.conditions),
      branch: branchOf(arrow.conditions),
    };
  });
  const labels = PREVIEW_LABELS[language];
  return { name: input.name, language, labels, summary: summarize(steps, labels), steps, links };
};

const preview = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > CONTENT_PREVIEW_LENGTH ? `${flat.slice(0, CONTENT_PREVIEW_LENGTH - 1)}…` : flat;
};

// The recap as text: what the model reads, and what a host without MCP Apps shows. Start is told but not numbered: the
// numbers are those of the steps counted on the first line.
export const describeSequencePreview = (model: SequencePreview.Model): string => {
  const labelOf = new Map(model.steps.map((step) => [step.id, step.label]));
  const actions = model.steps.filter((step) => step.kind !== "start");
  const withContent = actions.filter((step) => step.content !== null).length;
  const count = `${actions.length} step${actions.length === 1 ? "" : "s"}`;
  const lines = [`Campaign "${model.name}" — ${count}, ${withContent} with a content written.`];
  for (const step of model.steps) {
    const number = step.kind === "start" ? "" : `${actions.indexOf(step) + 1}. `;
    const settings = step.settings.length > 0 ? ` (${step.settings.join(", ")})` : "";
    const exits = model.links
      .filter((link) => link.from === step.id)
      .map((link) => `${link.label || "then"}: ${labelOf.get(link.to) ?? link.to}`)
      .join(" · ");
    lines.push(`${number}${step.label}${settings}${exits ? ` → ${exits}` : ""}`);
    if (step.content?.subject) {
      lines.push(`   subject: "${preview(step.content.subject)}"`);
    }
    if (step.content?.body) {
      lines.push(`   ${step.contentKind === "note" ? "note" : "message"}: "${preview(step.content.body)}"`);
    }
    if (step.content?.script) {
      lines.push(`   script: "${preview(step.content.script)}"`);
    }
    if (step.explanation) {
      lines.push(`   explanation: "${preview(step.explanation)}"`);
    }
    if (step.contentKind && !step.content) {
      lines.push("   (no content written yet)");
    }
  }
  return lines.join("\n");
};
