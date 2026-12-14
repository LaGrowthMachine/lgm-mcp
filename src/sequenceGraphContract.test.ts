/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import {
  ARROW_CONDITIONS,
  ARROW_CONDITIONS_BY_DELAY,
  ARROW_DELAYS,
  ARROW_DELAYS_WITH_VALUE,
  CREATABLE_ARROW_EXITS,
  CREATABLE_BRICKS,
  CREATABLE_NODE_TYPES,
  describeExit,
  MAX_SEQUENCE_GRAPH_NODES,
  NODE_DATA_KEYS,
  NODE_TYPES,
  NodeType,
  ONE_DAY_MS,
  READ_ONLY_NODE_TYPES,
  SEQUENCE_GRAPH_ERROR_HINTS,
  SEQUENCE_GRAPH_ERROR_RULES,
  SEQUENCE_GRAPH_EXAMPLE,
  SEQUENCE_GRAPH_GUIDE,
  sequenceGraphSchema,
  START_NODE_ID,
} from "./sequenceGraphContract";

// Pinned copies of the lgm-apis tables (editableBricks.ts, validateSequenceGraph.ts, errors.ts), their values in the
// MCP vocabulary (LINKEDIN_* → PROFESSIONAL_SOCIAL_NETWORK_*): a drift on either side shows up here before it reaches
// the guide the host reads.
const LGM_APIS_CREATABLE_NODE_TYPES = [
  "START",
  "PROFESSIONAL_SOCIAL_NETWORK_VISIT_PROFILE",
  "MANUAL_TASK_CALL",
  "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT",
  "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE",
  "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE",
  "PROFESSIONAL_SOCIAL_NETWORK_FOLLOW",
  "PROFESSIONAL_SOCIAL_NETWORK_LIKE_POST",
  "GOOGLE_SEND_EMAIL",
  "LGM_ADD_TO_CAMPAIGN",
  "LGM_ADD_DELAY",
  "LGM_END_CAMPAIGN",
  "LGM_CONVERTED",
  "LGM_HAS_ATTRIBUTE",
  "PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST",
  "PROFESSIONAL_SOCIAL_NETWORK_IS_ACTIVE",
];
const LGM_APIS_REQUIRED_SETTINGS = {
  LGM_ADD_TO_CAMPAIGN: ["audienceId"],
  PROFESSIONAL_SOCIAL_NETWORK_IS_ACTIVE: ["relationThreshold"],
  LGM_ADD_DELAY: ["delay"],
  LGM_HAS_ATTRIBUTE: ["attributeId"],
  PROFESSIONAL_SOCIAL_NETWORK_LIKE_POST: ["lastpostdateId"],
};
const LGM_APIS_ERROR_CODES = [
  "INVALID_SHAPE",
  "UNKNOWN_SETTING_VALUE",
  "TOO_MANY_NODES",
  "START_MISSING",
  "START_DUPLICATED",
  "START_ID_INVALID",
  "START_NOT_CONNECTED",
  "LINK_TO_START",
  "LINK_TO_UNKNOWN_NODE",
  "SELF_LINK",
  "DUPLICATE_LINK",
  "BACK_AND_FORTH_LINK",
  "UNREACHABLE_NODE",
  "NODE_ID_REUSED",
  "NODE_TYPE_NOT_CREATABLE",
  "LINK_TYPE_NOT_CREATABLE",
  "READ_ONLY_BRICK_CHANGED",
  "READ_ONLY_BRICK_REMOVED",
  "MISSING_SETTING",
  "DELAY_TOO_SHORT",
  "UNFINISHED_LINK",
  "CONDITION_NOT_ALLOWED",
  "NOTE_NOT_AVAILABLE",
  "CALL_NOT_AVAILABLE",
  "STEP_AUDIENCE_NOT_FOUND",
  "ENDING_NOT_ALLOWED",
  "ENDING_CHANGED",
];

const brickOf = (type: NodeType) => CREATABLE_BRICKS.find((brick) => brick.type === type)!;
const exitsOf = (type: NodeType): string[] => brickOf(type).exits.map(describeExit);

describe("sequence graph contract — bricks", () => {
  it("lists exactly the creatable bricks of lgm-apis, every other type being read-only", () => {
    expect([...CREATABLE_NODE_TYPES]).toEqual(LGM_APIS_CREATABLE_NODE_TYPES);
    expect([...CREATABLE_NODE_TYPES, ...READ_ONLY_NODE_TYPES].sort()).toEqual([...NODE_TYPES].sort());
    expect(CREATABLE_NODE_TYPES.filter((type) => READ_ONLY_NODE_TYPES.includes(type))).toEqual([]);
  });

  it("describes each brick once, with settings taken from the data keys and no duplicate", () => {
    expect(new Set(CREATABLE_BRICKS.map((brick) => brick.type)).size).toBe(CREATABLE_BRICKS.length);
    for (const brick of CREATABLE_BRICKS) {
      expect(brick.label).not.toBe("");
      expect(brick.does).not.toBe("");
      const keys = brick.settings.map((setting) => setting.key);
      expect(new Set(keys).size).toBe(keys.length);
      for (const setting of brick.settings) {
        expect(NODE_DATA_KEYS).toContain(setting.key);
        expect(setting.meaning).not.toBe("");
      }
    }
  });

  it("requires the settings lgm-apis requires and no other", () => {
    const required = Object.fromEntries(
      CREATABLE_BRICKS.map((brick) => [brick.type, brick.settings.filter((setting) => setting.required).map((setting) => setting.key)]).filter(
        ([, keys]) => keys.length > 0,
      ),
    );
    expect(required).toEqual(LGM_APIS_REQUIRED_SETTINGS);
  });
});

describe("sequence graph contract — exits", () => {
  it("only uses known delays and conditions, paired as the input schema of lgm-apis demands", () => {
    for (const brick of CREATABLE_BRICKS) {
      for (const exit of brick.exits) {
        expect(ARROW_DELAYS).toContain(exit.delay);
        expect(ARROW_CONDITIONS).toContain(exit.condition);
        const allowed = ARROW_CONDITIONS_BY_DELAY[exit.delay];
        if (allowed) {
          expect(allowed).toContain(exit.condition);
        } else {
          // AND_THEN and the split branches repeat the delay as condition.
          expect(exit.condition).toBe(exit.delay);
        }
        expect(exit.meaning).not.toBe("");
      }
      expect(new Set(brick.exits.map(describeExit)).size).toBe(brick.exits.length);
    }
  });

  it("gives START a single then exit and the split bricks their two branches", () => {
    expect(exitsOf("START")).toEqual(["AND_THEN/AND_THEN"]);
    expect(exitsOf("LGM_HAS_ATTRIBUTE")).toEqual(["LGM_HAS_ATTRIBUTE/LGM_HAS_ATTRIBUTE", "LGM_HAS_NOT_ATTRIBUTE/LGM_HAS_NOT_ATTRIBUTE"]);
    expect(exitsOf("PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST")).toEqual([
      "PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST/PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST",
      "PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST/PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST",
    ]);
    expect(exitsOf("PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT")).toEqual(exitsOf("PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT_WITH_NOTE"));
    expect(exitsOf("GOOGLE_SEND_EMAIL")).toContain("IF_BOUNCED/GOOGLE_ON_BOUNCED");
  });

  it("never creates an on-reply exit nor the Twitter branches, creates the Is active? branches, and lists each exit once", () => {
    const keys = CREATABLE_ARROW_EXITS.map(describeExit);
    expect(keys).not.toContain("DURING_DELAY/PROFESSIONAL_SOCIAL_NETWORK_ON_REPLY");
    expect(keys).not.toContain("DURING_DELAY/GOOGLE_ON_REPLY");
    expect(keys).not.toContain("TWITTER_FOLLOW_BACK/TWITTER_FOLLOW_BACK");
    expect(keys).toContain("PROFESSIONAL_SOCIAL_NETWORK_IS_ACTIVE/PROFESSIONAL_SOCIAL_NETWORK_IS_ACTIVE");
    expect(keys).toContain("PROFESSIONAL_SOCIAL_NETWORK_IS_NOT_ACTIVE/PROFESSIONAL_SOCIAL_NETWORK_IS_NOT_ACTIVE");
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("sequence graph contract — rules", () => {
  it("knows every error code of lgm-apis once, each with a rule and a fix", () => {
    const codes = SEQUENCE_GRAPH_ERROR_RULES.map((rule) => rule.code);
    expect([...codes].sort()).toEqual([...LGM_APIS_ERROR_CODES].sort());
    expect(new Set(codes).size).toBe(codes.length);
    for (const rule of SEQUENCE_GRAPH_ERROR_RULES) {
      expect(rule.rule).not.toBe("");
      expect(rule.fix).not.toBe("");
      expect(SEQUENCE_GRAPH_ERROR_HINTS[rule.code]).toBe(rule.fix);
    }
  });
});

describe("sequence graph contract — schema", () => {
  const nodeIdsOf = (graph: typeof SEQUENCE_GRAPH_EXAMPLE) => Object.keys(graph.nodes);

  it("accepts the example of the guide, built from creatable bricks, allowed exits and delays of at least a day", () => {
    expect(sequenceGraphSchema.safeParse(SEQUENCE_GRAPH_EXAMPLE).success).toBe(true);
    expect(nodeIdsOf(SEQUENCE_GRAPH_EXAMPLE)).toContain(START_NODE_ID);
    for (const [key, node] of Object.entries(SEQUENCE_GRAPH_EXAMPLE.nodes)) {
      expect(node.id).toBe(key);
      expect(CREATABLE_NODE_TYPES).toContain(node.type);
    }
    for (const [key, arrow] of Object.entries(SEQUENCE_GRAPH_EXAMPLE.arrows)) {
      expect(arrow.id).toBe(key);
      expect(arrow.to).not.toBe(START_NODE_ID);
      const source = SEQUENCE_GRAPH_EXAMPLE.nodes[arrow.from as keyof typeof SEQUENCE_GRAPH_EXAMPLE.nodes];
      expect(exitsOf(source.type as NodeType)).toContain(describeExit(arrow.conditions));
      if (ARROW_DELAYS_WITH_VALUE.includes(arrow.conditions.delay as (typeof ARROW_DELAYS_WITH_VALUE)[number])) {
        expect((arrow.conditions as { delayValue?: number }).delayValue).toBeGreaterThanOrEqual(ONE_DAY_MS);
      }
    }
  });

  it("accepts a graph read from a campaign as is: storage keys, positions and a legacy AND_THEN condition", () => {
    const graph = {
      nodes: {
        START: { id: "START", type: "START", data: {}, position: { x: 0, y: 0 }, valid: true, createdAt: 1700000000000, displayData: { label: "Start" } },
        voice: { id: "voice", type: "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_VOICE", data: { audioId: "a1", templateId: null }, position: { x: 400, y: 0 }, valid: true },
      },
      arrows: {
        a1: { id: "a1", from: "START", to: "voice", conditions: { delay: "AND_THEN", condition: "LGM_HAS_ATTRIBUTE", delayValue: null }, valid: true },
      },
    };
    expect(sequenceGraphSchema.safeParse(graph).success).toBe(true);
  });

  it.each([
    ["an unknown data key", { nodes: { START: { id: "START", type: "START", data: { template: "x" } } }, arrows: {} }],
    ["an unknown node type", { nodes: { START: { id: "START", type: "PROFESSIONAL_SOCIAL_NETWORK_SEND_INMAIL", data: {} } }, arrows: {} }],
    [
      "a condition that does not match its delay",
      {
        nodes: { START: { id: "START", type: "START", data: {} } },
        arrows: { a1: { id: "a1", from: "START", to: "x", conditions: { delay: "DURING_DELAY", condition: "GOOGLE_NO_REPLY", delayValue: ONE_DAY_MS } } },
      },
    ],
    [
      "a bounce exit with another condition",
      {
        nodes: { START: { id: "START", type: "START", data: {} } },
        arrows: { a1: { id: "a1", from: "START", to: "x", conditions: { delay: "IF_BOUNCED", condition: "GOOGLE_ON_OPEN" } } },
      },
    ],
  ])("refuses %s", (_label, graph) => {
    expect(sequenceGraphSchema.safeParse(graph).success).toBe(false);
  });
});

describe("sequence graph guide", () => {
  it("documents every creatable brick with its exits, every read-only type, every error code, the START id, the size limit and the minimum delay", () => {
    for (const brick of CREATABLE_BRICKS) {
      expect(SEQUENCE_GRAPH_GUIDE).toContain(`### \`${brick.type}\` — ${brick.label}`);
      for (const exit of brick.exits) {
        expect(SEQUENCE_GRAPH_GUIDE).toContain(`\`${describeExit(exit)}\`: ${exit.meaning}`);
      }
    }
    for (const type of READ_ONLY_NODE_TYPES) {
      expect(SEQUENCE_GRAPH_GUIDE).toContain(`\`${type}\``);
      expect(SEQUENCE_GRAPH_GUIDE).not.toContain(`### \`${type}\``);
    }
    for (const rule of SEQUENCE_GRAPH_ERROR_RULES) {
      expect(SEQUENCE_GRAPH_GUIDE).toContain(`| \`${rule.code}\` | ${rule.rule} | ${rule.fix} |`);
    }
    expect(SEQUENCE_GRAPH_GUIDE).toContain(`\`${START_NODE_ID}\``);
    expect(SEQUENCE_GRAPH_GUIDE).toContain(`At most ${MAX_SEQUENCE_GRAPH_NODES} nodes`);
    expect(SEQUENCE_GRAPH_GUIDE).toContain(`1 day = ${ONE_DAY_MS}`);
  });

  it("states the ids to keep, the read-only bricks to send back as read, the automatic ending and the expectedSequenceModifiedAt of a fresh sequence", () => {
    expect(SEQUENCE_GRAPH_GUIDE).toContain("uuid v4");
    expect(SEQUENCE_GRAPH_GUIDE).toContain("send them back exactly as read");
    expect(SEQUENCE_GRAPH_GUIDE).toContain("omit `ending` and `customEnding`");
    expect(SEQUENCE_GRAPH_GUIDE).toContain("0 for a sequence never saved");
    expect(SEQUENCE_GRAPH_GUIDE).toContain(JSON.stringify(SEQUENCE_GRAPH_EXAMPLE, null, 2));
  });
});
