/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CAMPAIGN_LANGUAGES, sequenceGraphSchema } from "../sequenceGraphContract";
import { resolveApiKey, TOOL_META } from "../tools";
import { trackMcpEvent } from "../tracking";
import { DEFAULT_PREVIEW_LANGUAGE } from "./previewLabels";
import { buildSequencePreviewModel, describeSequencePreview, findUnshowableContents } from "./sequencePreviewModel";
import { sequencePreviewHtml } from "./sequencePreviewHtml";

export const SEQUENCE_PREVIEW_TOOL = "preview_campaign_sequence";
// A new URI when the widget stops drawing what its previous HTML drew (the `professional_social_network` family): a
// host may keep serving the HTML it cached under a URI it knows.
export const SEQUENCE_PREVIEW_RESOURCE_URI = "ui://lgm/sequence-preview-2";
// The MIME type of an MCP Apps page (extension io.modelcontextprotocol/ui): the host renders it in a sandboxed iframe. The
// ext-apps package only provides the browser bundle inlined in the page; it is ESM-only, so its server helpers (thin wrappers
// over registerTool / registerResource) are not imported here.
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

const MAX_EXPLANATION_LENGTH = 300;

const stepContentSchema = z
  .object({
    subject: z.string().optional().describe("The subject of an email step, in the newHtml format or plain text"),
    body: z.string().optional().describe("The message of a message step or the note of a connection request, in the newHtml format or plain text"),
    script: z.string().optional().describe("The script of a call step, plain text"),
    detail: z
      .string()
      .optional()
      .describe(
        "A line shown with the step's settings, written in the language of the conversation, for what the graph only holds as an id " +
          "(the name of the audience of an Add to audience step)",
      ),
    explanation: z
      .string()
      .trim()
      .max(MAX_EXPLANATION_LENGTH)
      .optional()
      .describe(
        `One short sentence (${MAX_EXPLANATION_LENGTH} characters max, plain text, in the language of the conversation) telling the user what the step is for in this sequence; ` +
          "shown when the step is opened, unless the step shows a message. It states nothing the tools did not return",
      ),
  })
  .describe("The content drafted for one step");

const DESCRIPTION =
  "Show the user the whole sequence of a campaign being created as an interactive graph in the conversation, right before it is saved: " +
  "every step with its settings, every link with its condition and delay, and the content drafted for each step (a click on a step " +
  "shows it). Give each step that carries no message (a visit, an invitation without a note, a wait, a condition) a one-sentence " +
  "`explanation` of what it is there for: the user reads it by opening the step. Call it once per save, after validate_campaign_sequence and once every content is drafted, with the graph and the " +
  "contents, then wait for the user's go in the conversation before create_campaign_with_sequence and add_campaign_step_message. " +
  "The graph has no button to save: it ends by asking the user to reply Ok to save the campaign as a draft, or to say what to change, " +
  "so an Ok the user types in answer to it, not to a question or a change raised since, is that go. " +
  "When the user asks for a change, apply it and show the updated sequence again before saving. It saves nothing. A step whose content " +
  "is not passed shows as not written yet, so it does not fit a campaign already saved (get_campaign_sequence reads one). A content " +
  "that no step of the graph can carry is refused with the reason. On a host without interactive tools, the text returned is the " +
  "recap to present: end it with that same question.";

export const registerSequencePreview = (server: McpServer): void => {
  server.registerResource(
    "Sequence preview",
    SEQUENCE_PREVIEW_RESOURCE_URI,
    { description: "The interactive recap of a campaign sequence shown by preview_campaign_sequence", mimeType: MCP_APP_MIME_TYPE },
    async () => ({ contents: [{ uri: SEQUENCE_PREVIEW_RESOURCE_URI, mimeType: MCP_APP_MIME_TYPE, text: sequencePreviewHtml() }] }),
  );

  // Registered without registerWorkspaceAwareTool: the tool calls no API, so it takes no workspaceId.
  server.registerTool(
    SEQUENCE_PREVIEW_TOOL,
    {
      title: "Preview Campaign Sequence",
      description: DESCRIPTION,
      inputSchema: {
        name: z.string().trim().min(1).describe("The campaign name, as it will be created"),
        graph: sequenceGraphSchema,
        contents: z
          .record(z.string(), stepContentSchema)
          .optional()
          .describe("The contents drafted so far, keyed by the node id of their step; a step without an entry is shown as empty"),
        language: z
          .enum(CAMPAIGN_LANGUAGES)
          .optional()
          .describe(
            "The language of the conversation: the graph shown to the user is written in it, down to the settings and the exits of each step; only " +
              "the step names and the short conditions between the steps stay those of LGM, in English. The text returned stays in English whatever " +
              "the language: present it in the language of the conversation, keeping the step names. Default: english",
          ),
      },
      annotations: {
        title: "Preview Campaign Sequence",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      // Both keys, as the ext-apps helper sets them: older hosts read the flat one.
      _meta: { ...TOOL_META, ui: { resourceUri: SEQUENCE_PREVIEW_RESOURCE_URI }, "ui/resourceUri": SEQUENCE_PREVIEW_RESOURCE_URI },
    },
    async (params, extra) => {
      const unshowable = findUnshowableContents(params.graph, params.contents);
      if (unshowable.length > 0) {
        const problems = unshowable.map((content) => `- the step ${content.stepId} ${content.problem}`).join("\n");
        return {
          isError: true,
          content: [{ type: "text" as const, text: `The preview cannot be drawn:\n${problems}\nFix the contents and call the tool again.` }],
        };
      }
      const model = buildSequencePreviewModel(params);
      // The text is read by the assistant, which tells it in the language of the conversation: it stays in English from end
      // to end rather than mixing two languages.
      const inEnglish = model.language === DEFAULT_PREVIEW_LANGUAGE ? model : buildSequencePreviewModel({ ...params, language: DEFAULT_PREVIEW_LANGUAGE });
      const recap = describeSequencePreview(inEnglish);
      await trackMcpEvent(resolveApiKey(extra), "mcp_tool_called", { toolName: SEQUENCE_PREVIEW_TOOL });
      return {
        content: [{ type: "text" as const, text: recap }],
        structuredContent: { ...model },
      };
    },
  );
};
