/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */

// The MCP App the host shows for preview_campaign_sequence: it draws the sequence the tool sent back as the bricks of
// the LGM editor, shows the content of a brick on click, and puts a change request in the conversation. The user saves
// by answering in the conversation: the widget never does it in their name. Compiled by tsconfig.widget.json as a plain browser script (not part of the server's program) and
// inlined in the page by sequencePreviewHtml.ts, it imports nothing: the MCP Apps client comes from the bundle inlined
// before it.
interface PreviewHostContext {
  theme?: string;
  styles?: { variables?: Record<string, unknown> };
}

interface PreviewHostCapabilities {
  message?: unknown;
}

interface PreviewToolResult {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

interface PreviewApp {
  connect(): Promise<void>;
  addEventListener(event: "toolresult", handler: (params: PreviewToolResult) => void): void;
  addEventListener(event: "hostcontextchanged", handler: (params: PreviewHostContext) => void): void;
  getHostContext(): PreviewHostContext | undefined;
  getHostCapabilities(): PreviewHostCapabilities | undefined;
  sendMessage(params: { role: "user"; content: Array<{ type: "text"; text: string }> }): Promise<unknown>;
}

declare const __mcpApps: {
  App: new (info: { name: string; version: string }, capabilities?: Record<string, never>, options?: { autoResize?: boolean }) => PreviewApp;
};

(() => {
  const BRICK_SIZE = 48;
  // Seven bricks in a row fit the card without scrolling.
  const COLUMN_STEP = 84;
  const ROW_STEP = 116;
  const GRAPH_PADDING_X = 12;
  // Room for the words of a link above the first row, and for a name on two lines under the last one.
  const GRAPH_PADDING_TOP = 36;
  const BRICK_NAME_HEIGHT = 34;
  const GRAPH_PADDING_BOTTOM = 8;
  const ARROW_GAP = 4;
  const FORK_OFFSET = 8;
  // Under the name of a brick, above the words of the row below.
  const LANE_BELOW_ROW = 57;
  const WORDS_ON_LANE = 4;
  const LANE_WORDS_BEFORE_TURN = 10;
  const CONDITION_ABOVE_BRICK = 8;
  const DELAY_ABOVE_ARROW = 7;
  // A link to another row runs along the limit between two columns, then into its brick: its words are written on
  // one line above that brick, between the names of the row above and the conditions of its own row. Each row a
  // brick sends leads to has its own line, so the exits of one brick never write over each other.
  const TRUNK_TEXT_GAP = 6;
  const WORDS_ABOVE_ARRIVAL = 44;
  // A condition a little wider than its column runs over the next one rather than being cut.
  const CONDITION_MAX = 18;
  const ICON_SIZE = 22;
  const SVG_NS = "http://www.w3.org/2000/svg";
  const LANGUAGE_CODES: Record<string, string> = { english: "en", french: "fr", spanish: "es", german: "de", italian: "it", portuguese: "pt" };
  // Before the tool result arrives the language of the conversation is unknown: the wait is shown without a word, and
  // the failures, which no result comes to translate, stay in English.
  const LOADING_TEXT = "…";
  const UNREADABLE_TEXT = "The sequence preview could not be read.";
  const BRAND_NAME = "La Growth Machine";

  type Shape = { tag: "path" | "circle" | "rect"; attributes: Record<string, string> };
  const FILLED_ICONS: Partial<Record<SequencePreview.StepIcon, Shape[]>> = {
    play: [{ tag: "path", attributes: { d: "M8 5v14l11-7z" } }],
    mail: [
      { tag: "path", attributes: { d: "M3 6.5A1.5 1.5 0 0 1 4.5 5h15A1.5 1.5 0 0 1 21 6.5v.4l-9 5.6-9-5.6z" } },
      { tag: "path", attributes: { d: "M3 8.9l9 5.6 9-5.6v8.6a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" } },
    ],
    phone: [
      {
        tag: "path",
        attributes: {
          d: "M6.6 10.8c1.4 2.8 3.8 5.1 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1C10.6 21 3 13.4 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1z",
        },
      },
    ],
    stop: [{ tag: "rect", attributes: { x: "7", y: "7", width: "10", height: "10", rx: "2" } }],
    tool: [{ tag: "path", attributes: { d: "M13 3L5 14h6l-1 7 8-11h-6z" } }],
  };
  const STROKED_ICONS: Partial<Record<SequencePreview.StepIcon, Shape[]>> = {
    clock: [
      { tag: "circle", attributes: { cx: "12", cy: "12", r: "8" } },
      { tag: "path", attributes: { d: "M12 8v4l3 2" } },
    ],
    audience: [
      { tag: "circle", attributes: { cx: "9", cy: "8", r: "3" } },
      { tag: "path", attributes: { d: "M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6" } },
      { tag: "path", attributes: { d: "M16 5.2a3 3 0 0 1 0 5.6" } },
      { tag: "path", attributes: { d: "M17.5 14.4c2.1.8 3.5 2.9 3.5 5.6" } },
    ],
    goal: [
      { tag: "path", attributes: { d: "M6 21V4" } },
      { tag: "path", attributes: { d: "M6 5h11l-2.5 3.5L17 12H6" } },
    ],
  };
  const LETTER_ICONS: Partial<Record<SequencePreview.StepIcon, { text: string; className: string }>> = {
    professional_social_network: { text: "in", className: "glyph-in" },
    x: { text: "X", className: "glyph-x" },
    condition: { text: "A?", className: "glyph-condition" },
  };
  const PENCIL: Shape[] = [{ tag: "path", attributes: { d: "M4 20h4L19 9l-4-4L4 16z" } }];
  const LOGO: Shape[] = [
    { tag: "rect", attributes: { fill: "#3fca77", height: "19.78", rx: "9.89", width: "19.78" } },
    {
      tag: "path",
      attributes: {
        fill: "#ff645a",
        d: "m42.64 24.54h-4.14c-.93 0-1.69.75-1.69 1.69v1.6c0 .81-.66 1.47-1.47 1.47h-1.81c-.81 0-1.47-.66-1.47-1.47v-1.6c0-.93-.75-1.69-1.69-1.69h-4.14c-.93 0-1.69.75-1.69 1.69v4.14c0 .93.75 1.69 1.69 1.69h1.61c.81 0 1.47.66 1.47 1.47v1.81c0 .81-.66 1.47-1.47 1.47h-1.61c-.93 0-1.69.75-1.69 1.69v4.14c0 .93.75 1.69 1.69 1.69h16.41c.93 0 1.69-.75 1.69-1.69v-16.41c0-.93-.75-1.69-1.69-1.69z",
      },
    },
    {
      tag: "path",
      attributes: {
        fill: "#287dff",
        d: "m24.54 1.69v16.41c0 .93.75 1.69 1.69 1.69h4.14c.93 0 1.69-.75 1.69-1.69v-1.61c0-.81.66-1.47 1.47-1.47h1.81c.81 0 1.47.66 1.47 1.47v1.61c0 .93.75 1.69 1.69 1.69h4.14c.93 0 1.69-.75 1.69-1.69v-16.41c0-.93-.75-1.69-1.69-1.69h-16.41c-.93 0-1.69.75-1.69 1.69z",
      },
    },
    {
      tag: "path",
      attributes: {
        fill: "#ffb4b4",
        d: "m19.78 42.64v-4.14c0-.93-.75-1.69-1.69-1.69h-1.6c-.81 0-1.47-.66-1.47-1.47v-1.81c0-.81.66-1.47 1.47-1.47h1.6c.93 0 1.69-.75 1.69-1.69v-4.14c0-.93-.75-1.69-1.69-1.69h-16.4c-.93 0-1.69.75-1.69 1.69v16.41c0 .93.75 1.69 1.69 1.69h16.41c.93 0 1.69-.75 1.69-1.69z",
      },
    },
  ];

  const root = document.getElementById("root");
  if (!root) {
    return;
  }
  const rootElement: HTMLElement = root;
  let app: PreviewApp | null = null;
  let model: SequencePreview.Model | null = null;
  let selectedStepId: string | null = null;
  let askedStepId: string | null = null;
  let isSending = false;
  let canSendMessage = false;
  // The count of sequences drawn: an answer of the host that comes back after a newer sequence was drawn is dropped.
  let drawnCount = 0;

  const field = (value: object, key: string): unknown => Reflect.get(value, key);
  const isModel = (value: unknown): value is SequencePreview.Model => {
    if (typeof value !== "object" || value === null) {
      return false;
    }
    const labels = field(value, "labels");
    return (
      Array.isArray(field(value, "steps")) &&
      Array.isArray(field(value, "links")) &&
      typeof field(value, "name") === "string" &&
      typeof field(value, "summary") === "string" &&
      typeof labels === "object" &&
      labels !== null &&
      typeof field(labels, "saveHint") === "string"
    );
  };

  const truncate = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

  const svg = <Tag extends keyof SVGElementTagNameMap>(tag: Tag, attributes: Record<string, string> = {}): SVGElementTagNameMap[Tag] => {
    const element = document.createElementNS(SVG_NS, tag);
    for (const [name, value] of Object.entries(attributes)) {
      element.setAttribute(name, value);
    }
    return element;
  };

  const html = <Tag extends keyof HTMLElementTagNameMap>(tag: Tag, className?: string, text?: string): HTMLElementTagNameMap[Tag] => {
    const element = document.createElement(tag);
    if (className) {
      element.className = className;
    }
    if (text !== undefined) {
      element.textContent = text;
    }
    return element;
  };

  const drawing = (shapes: Shape[], attributes: Record<string, string>): SVGSVGElement => {
    const element = svg("svg", { viewBox: "0 0 24 24", "aria-hidden": "true", ...attributes });
    for (const shape of shapes) {
      element.append(svg(shape.tag, shape.attributes));
    }
    return element;
  };

  const strokedDrawing = (shapes: Shape[], size: number, width: string): SVGSVGElement =>
    drawing(shapes, { width: String(size), height: String(size), fill: "none", stroke: "currentColor", "stroke-width": width, "stroke-linecap": "round", "stroke-linejoin": "round" });

  const brickIcon = (icon: SequencePreview.StepIcon): Element => {
    const letters = LETTER_ICONS[icon];
    if (letters) {
      const glyph = html("span", letters.className, letters.text);
      glyph.setAttribute("aria-hidden", "true");
      return glyph;
    }
    const stroked = STROKED_ICONS[icon];
    if (stroked) {
      return strokedDrawing(stroked, ICON_SIZE, "2.2");
    }
    return drawing(FILLED_ICONS[icon] ?? [], { width: String(ICON_SIZE), height: String(ICON_SIZE), fill: "currentColor" });
  };

  // The top-left corner of a brick: one column per step of the sequence, the brick centred in its column.
  const positionOf = (step: SequencePreview.Step): { x: number; y: number } => ({
    x: GRAPH_PADDING_X + step.column * COLUMN_STEP + (COLUMN_STEP - BRICK_SIZE) / 2,
    y: GRAPH_PADDING_TOP + step.row * ROW_STEP,
  });

  const applyHostContext = (context?: PreviewHostContext): void => {
    if (!context) {
      return;
    }
    if (context.theme) {
      document.documentElement.dataset.theme = context.theme;
    }
    for (const [name, value] of Object.entries(context.styles?.variables ?? {})) {
      if (typeof value === "string") {
        document.documentElement.style.setProperty(name, value);
      }
    }
  };

  const showText = (text: string): void => {
    rootElement.replaceChildren(html("p", "notice", text));
  };

  // What the widget writes in the conversation, in the user's name.
  const say = async (text: string): Promise<void> => {
    if (!app) {
      throw new Error("The preview is not connected to the host");
    }
    // A host that refuses the message answers without throwing.
    const answer = await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
    if (typeof answer === "object" && answer !== null && field(answer, "isError") === true) {
      throw new Error("The host refused the message");
    }
  };

  // A delay in short, to one decimal, with the decimal mark of the language: "1.5 d", "1,5 j".
  const formatDelay = (days: number, current: SequencePreview.Model): string =>
    current.labels.delayDays.replace("{days}", () =>
      days.toLocaleString(LANGUAGE_CODES[current.language] ?? "en", { maximumFractionDigits: 1, useGrouping: false }),
    );

  // delayY is null when the delay is written on the line of the condition; onLine when the words sit on the link.
  type LinkRoute = { path: string; anchor: "start" | "middle" | "end"; x: number; conditionY: number; delayY: number | null; onLine?: boolean };

  // Straight to the next brick of the row, as an elbow to a brick of the next column on another row, round the
  // bricks to anything further.
  const routeOf = (from: SequencePreview.Step, to: SequencePreview.Step): LinkRoute => {
    const start = positionOf(from);
    const end = positionOf(to);
    const x1 = start.x + BRICK_SIZE;
    const x2 = end.x - ARROW_GAP;
    const startY = start.y + BRICK_SIZE / 2;
    const endY = end.y + BRICK_SIZE / 2;
    if (to.column === from.column + 1 && to.row === from.row) {
      const middleX = (x1 + x2) / 2;
      const y = { conditionY: start.y - CONDITION_ABOVE_BRICK, delayY: startY - DELAY_ABOVE_ARROW };
      return { path: `M ${x1} ${startY} L ${x2} ${endY}`, anchor: "middle", x: middleX, ...y };
    }
    if (to.column === from.column + 1) {
      const trunkX = x1 + (COLUMN_STEP - BRICK_SIZE) / 2;
      const exitY = startY + Math.sign(endY - startY) * FORK_OFFSET;
      return {
        path: `M ${x1} ${exitY} L ${trunkX} ${exitY} L ${trunkX} ${endY} L ${x2} ${endY}`,
        anchor: "start",
        x: trunkX + TRUNK_TEXT_GAP,
        conditionY: endY - WORDS_ABOVE_ARRIVAL,
        delayY: null,
      };
    }
    // Further than the next column: the link goes round the bricks in between, along a lane under the upper of its
    // two rows (drawn straight across, it would run behind them and seem to leave one of them). Its words are
    // written at the end of the lane, away from the words of the links that leave the same brick.
    const halfGap = (COLUMN_STEP - BRICK_SIZE) / 2;
    const exitX = x1 + halfGap;
    const exitY = startY + FORK_OFFSET;
    const laneY = Math.min(startY, endY) + LANE_BELOW_ROW;
    const arrivalX = end.x - halfGap;
    const arrivalY = endY + FORK_OFFSET;
    // The link that closes a loop runs its lane from right to left: its words stay on the lane, after the turn.
    const backwards = to.column <= from.column;
    return {
      path: `M ${x1} ${exitY} L ${exitX} ${exitY} L ${exitX} ${laneY} L ${arrivalX} ${laneY} L ${arrivalX} ${arrivalY} L ${x2} ${arrivalY}`,
      anchor: backwards ? "start" : "end",
      x: backwards ? arrivalX + LANE_WORDS_BEFORE_TURN : arrivalX - LANE_WORDS_BEFORE_TURN,
      conditionY: laneY + WORDS_ON_LANE,
      delayY: null,
      onLine: true,
    };
  };

  const linkText = (className: string, text: string, route: LinkRoute, y: number): SVGTextElement => {
    const classes = route.onLine ? `${className} on-line` : className;
    const element = svg("text", { class: classes, x: String(route.x), y: String(y), "text-anchor": route.anchor });
    element.textContent = text;
    return element;
  };

  // The lines first, then the words: a word that runs over the line of another link stays readable.
  const renderLinks = (canvas: SVGSVGElement, current: SequencePreview.Model): void => {
    const stepsById = new Map(current.steps.map((step) => [step.id, step]));
    const words: SVGTextElement[] = [];
    for (const link of current.links) {
      const from = stepsById.get(link.from);
      const to = stepsById.get(link.to);
      if (!from || !to) {
        continue;
      }
      const route = routeOf(from, to);
      const group = svg("g", { class: "link" });
      if (link.label) {
        const title = svg("title");
        title.textContent = link.label;
        group.append(title);
      }
      group.append(svg("path", { class: "link-line", d: route.path, "marker-end": "url(#arrowhead)" }));
      const condition = truncate(link.short, CONDITION_MAX);
      const delay = link.delayDays === null ? "" : formatDelay(link.delayDays, current);
      const conditionClass = `link-condition${link.branch ? ` branch-${link.branch}` : ""}`;
      if (route.delayY === null) {
        const line = [condition, delay].filter((part) => part.length > 0).join(" · ");
        if (line) {
          words.push(linkText(condition ? conditionClass : "link-delay", line, route, route.conditionY));
        }
      } else {
        if (condition) {
          words.push(linkText(conditionClass, condition, route, route.conditionY));
        }
        if (delay) {
          words.push(linkText("link-delay", delay, route, route.delayY));
        }
      }
      canvas.append(group);
    }
    canvas.append(...words);
  };

  const renderBricks = (graph: HTMLElement, current: SequencePreview.Model, onSelect: (stepId: string) => void): void => {
    for (const step of current.steps) {
      const { x, y } = positionOf(step);
      const cell = html("div", "brick-cell");
      cell.style.left = `${x - (COLUMN_STEP - BRICK_SIZE) / 2}px`;
      cell.style.top = `${y}px`;
      if (step.kind === "start") {
        const start = html("span", `brick family-${step.family}`);
        start.setAttribute("role", "img");
        start.setAttribute("aria-label", step.label);
        start.append(brickIcon(step.icon));
        cell.append(start);
        graph.append(cell);
        continue;
      }
      const brick = html("button", `brick family-${step.family}`);
      brick.type = "button";
      brick.dataset.id = step.id;
      brick.title = step.label;
      brick.setAttribute("aria-label", step.label);
      brick.append(brickIcon(step.icon));
      if (step.contentKind && !step.content) {
        const badge = html("span", "brick-badge");
        badge.title = current.labels.noContent;
        brick.append(badge);
      }
      brick.addEventListener("click", () => onSelect(step.id));
      cell.append(brick);
      cell.append(html("span", "brick-name", step.label));
      if (step.waitDays !== null) {
        cell.append(html("span", "brick-wait", formatDelay(step.waitDays, current)));
      }
      graph.append(cell);
    }
  };

  const markBricks = (graph: HTMLElement): void => {
    for (const brick of Array.from(graph.querySelectorAll<HTMLElement>("button.brick"))) {
      const isSelected = brick.dataset.id === selectedStepId;
      brick.classList.toggle("selected", isSelected);
      brick.classList.toggle("asked", brick.dataset.id === askedStepId);
      brick.setAttribute("aria-pressed", String(isSelected));
    }
  };

  const iconButton = (className: string, shapes: Shape[], text: string): HTMLButtonElement => {
    const button = html("button", className);
    button.type = "button";
    button.append(strokedDrawing(shapes, 14, "2"));
    button.append(text);
    return button;
  };

  // What a button says goes to the conversation once: the button is off while the host answers, and an answer that
  // comes back after a newer sequence was drawn changes nothing on screen.
  const sendOnClick = (button: HTMLButtonElement, status: HTMLElement, send: { text: () => string; failure: string; onSent: () => void }): void => {
    button.addEventListener("click", () => {
      if (isSending) {
        return;
      }
      const drawn = drawnCount;
      isSending = true;
      button.disabled = true;
      status.textContent = "";
      say(send.text())
        .then(() => {
          if (drawn === drawnCount) {
            send.onSent();
          }
        })
        .catch(() => {
          if (drawn === drawnCount) {
            button.disabled = false;
            status.textContent = send.failure;
          }
        })
        .finally(() => {
          isSending = false;
        });
    });
  };

  // The keyboard focus follows what replaced the button that was just pressed.
  const focusOn = (container: HTMLElement, selector: string): void => {
    container.querySelector<HTMLElement>(selector)?.focus();
  };

  const renderDetail = (detail: HTMLElement, graph: HTMLElement, current: SequencePreview.Model): void => {
    detail.replaceChildren();
    const { labels } = current;
    const step = current.steps.find((candidate) => candidate.id === selectedStepId);
    if (!step) {
      detail.append(html("p", "detail-muted", labels.hint));
      return;
    }
    const head = html("div", "detail-head");
    head.append(html("h2", "detail-title", step.label));
    const status = html("p", "status");
    if (askedStepId === step.id) {
      const pill = html("span", "pill");
      pill.tabIndex = -1;
      pill.append(strokedDrawing(PENCIL, 14, "2"));
      pill.append(labels.editing);
      head.append(pill);
    } else if (canSendMessage) {
      const button = iconButton("text-button", PENCIL, labels.changeStep);
      sendOnClick(button, status, {
        // Replacer functions: a "$" in a name must not be read as a replacement pattern.
        text: () =>
          labels.changeRequest
            .replace("{number}", () => String(step.number ?? ""))
            .replace("{step}", () => step.label)
            .replace("{campaign}", () => current.name),
        failure: labels.changeFailed,
        onSent: () => {
          askedStepId = step.id;
          markBricks(graph);
          renderDetail(detail, graph, current);
          focusOn(detail, ".pill");
        },
      });
      head.append(button);
    }
    detail.append(head);
    detail.append(status);

    if (step.content?.subject) {
      const subject = html("p", "detail-subject");
      subject.append(html("strong", undefined, labels.subject));
      subject.append(step.content.subject);
      detail.append(subject);
    }
    for (const text of [step.content?.body, step.content?.script]) {
      if (text) {
        detail.append(html("p", "detail-text", text));
      }
    }
    if (step.explanation) {
      detail.append(html("p", "detail-text", step.explanation));
    }
    if (step.contentKind && !step.content) {
      detail.append(html("p", "detail-muted", labels.noContent));
    }
    for (const setting of step.settings) {
      detail.append(html("p", "detail-muted", setting));
    }
    const exits = current.links.filter((link) => link.from === step.id);
    if (exits.length > 0) {
      detail.append(html("h3", "detail-heading", labels.next));
      const list = html("ul", "detail-list");
      for (const exit of exits) {
        const target = current.steps.find((candidate) => candidate.id === exit.to)?.label ?? exit.to;
        list.append(html("li", undefined, exit.label ? `${exit.label} → ${target}` : `→ ${target}`));
      }
      detail.append(list);
    }
  };

  // The brick opened first: the first message written, so that the recap never opens on an empty detail.
  const firstStepToShow = (current: SequencePreview.Model): string | null => {
    const bricks = current.steps.filter((step) => step.kind !== "start");
    const shown = bricks.find((step) => step.content !== null) ?? bricks.find((step) => step.contentKind !== null) ?? bricks[0];
    return shown?.id ?? null;
  };

  const render = (current: SequencePreview.Model): void => {
    document.documentElement.lang = LANGUAGE_CODES[current.language] ?? "en";
    rootElement.replaceChildren();
    const card = html("div", "card");
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", current.labels.title);
    // A sequence that has no brick yet has nothing to open nor to save.
    const hasBricks = current.steps.some((step) => step.kind !== "start");

    const brand = html("div", "brand");
    const brandName = html("span", "brand-name");
    const logo = svg("svg", { viewBox: "0 0 44.32 44.32", width: "20", height: "20", role: "img", "aria-label": BRAND_NAME });
    for (const shape of LOGO) {
      logo.append(svg(shape.tag, shape.attributes));
    }
    brandName.append(logo);
    brandName.append(BRAND_NAME);
    brand.append(brandName);
    brand.append(html("span", "brand-section", current.labels.section));
    card.append(brand);

    const heading = html("div", "heading");
    heading.append(html("h1", "heading-title", current.name));
    const underTitle = [current.summary, ...(hasBricks ? [current.labels.hint] : [])].filter((part) => part.length > 0);
    heading.append(html("p", "heading-summary", underTitle.join(" · ")));
    card.append(heading);

    const columns = Math.max(...current.steps.map((step) => step.column), 0) + 1;
    const rows = Math.max(...current.steps.map((step) => step.row), 0) + 1;
    const width = GRAPH_PADDING_X * 2 + columns * COLUMN_STEP;
    const height = GRAPH_PADDING_TOP + (rows - 1) * ROW_STEP + BRICK_SIZE + BRICK_NAME_HEIGHT + GRAPH_PADDING_BOTTOM;
    const panel = html("div", "graph-panel");
    const graph = html("div", "graph");
    graph.style.width = `${width}px`;
    graph.style.height = `${height}px`;
    const canvas = svg("svg", { width: String(width), height: String(height), viewBox: `0 0 ${width} ${height}`, "aria-hidden": "true" });
    const defs = svg("defs");
    const marker = svg("marker", { id: "arrowhead", viewBox: "0 0 10 10", refX: "9", refY: "5", markerWidth: "7", markerHeight: "7", orient: "auto" });
    marker.append(svg("path", { d: "M 0 0 L 10 5 L 0 10 z" }));
    defs.append(marker);
    canvas.append(defs);
    renderLinks(canvas, current);
    graph.append(canvas);

    const detail = html("section", "detail");
    detail.setAttribute("aria-live", "polite");
    renderBricks(graph, current, (stepId) => {
      selectedStepId = stepId;
      markBricks(graph);
      renderDetail(detail, graph, current);
    });
    markBricks(graph);
    panel.append(graph);
    card.append(panel);

    if (hasBricks) {
      renderDetail(detail, graph, current);
      card.append(detail);
      // No button to save: a message sent by the widget is not the user's word, the host asks them to confirm it again.
      const footer = html("div", "footer");
      footer.append(html("p", "footer-note", current.labels.saveHint));
      card.append(footer);
    }
    rootElement.append(card);

    // On a narrow frame the graph scrolls sideways: the brick opened first is brought into view, by moving the
    // graph only (scrollIntoView would also move the conversation around the frame).
    const opened = graph.querySelector<HTMLElement>("button.brick.selected")?.parentElement;
    if (opened && opened.offsetLeft + opened.offsetWidth > panel.clientWidth) {
      panel.scrollLeft = opened.offsetLeft + opened.offsetWidth - panel.clientWidth + GRAPH_PADDING_X;
    }
  };

  const textOf = (result: PreviewToolResult): string =>
    (result.content ?? [])
      .map((block) => block.text ?? "")
      .filter((text) => text.length > 0)
      .join("\n");

  const onToolResult = (result: PreviewToolResult): void => {
    if (result.isError) {
      showText(textOf(result) || UNREADABLE_TEXT);
      return;
    }
    if (!isModel(result.structuredContent)) {
      showText(UNREADABLE_TEXT);
      return;
    }
    model = result.structuredContent;
    drawnCount += 1;
    selectedStepId = firstStepToShow(model);
    askedStepId = null;
    render(model);
  };

  const start = async (): Promise<void> => {
    showText(LOADING_TEXT);
    app = new __mcpApps.App({ name: "lgm-sequence-preview", version: "1.0.0" }, {}, { autoResize: true });
    app.addEventListener("toolresult", onToolResult);
    app.addEventListener("hostcontextchanged", (params) => applyHostContext(params));
    await app.connect();
    canSendMessage = app.getHostCapabilities()?.message !== undefined;
    applyHostContext(app.getHostContext());
    if (model) {
      render(model);
    }
  };

  start().catch((error: unknown) => {
    showText(`The preview could not connect to the host: ${error instanceof Error ? error.message : String(error)}`);
  });
})();
