/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import { readFileSync } from "fs";
import { join } from "path";
import vm from "vm";
import typescript from "typescript";
import { ONE_DAY_MS, SequenceGraphInput } from "../sequenceGraphContract";
import { PREVIEW_LABELS } from "./previewLabels";
import { buildSequencePreviewModel } from "./sequencePreviewModel";

// The widget is a browser script: it runs here against the few parts of the DOM it uses.
class FakeElement {
  children: Array<FakeElement | string> = [];
  attributes: Record<string, string> = {};
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  parentElement: FakeElement | null = null;
  className = "";
  title = "";
  type = "";
  disabled = false;
  tabIndex = 0;
  offsetLeft = 0;
  offsetWidth = 0;
  clientWidth = 1000;
  scrollLeft = 0;
  hasFocus = false;
  private ownText = "";
  private clickHandlers: Array<() => void> = [];

  constructor(readonly tagName: string) {}

  get classList(): { toggle: (name: string, on: boolean) => void; contains: (name: string) => boolean } {
    const names = (): string[] => this.className.split(/\s+/).filter((name) => name.length > 0);
    return {
      toggle: (name, on) => {
        this.className = [...names().filter((candidate) => candidate !== name), ...(on ? [name] : [])].join(" ");
      },
      contains: (name) => names().includes(name),
    };
  }

  get textContent(): string {
    return this.ownText + this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
  }

  set textContent(text: string) {
    this.children = [];
    this.ownText = text;
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
    if (name === "class") {
      this.className = value;
    }
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }

  append(...nodes: Array<FakeElement | string>): void {
    for (const node of nodes) {
      if (typeof node !== "string") {
        node.parentElement = this;
      }
      this.children.push(node);
    }
  }

  replaceChildren(...nodes: Array<FakeElement | string>): void {
    this.children = [];
    this.ownText = "";
    this.append(...nodes);
  }

  addEventListener(event: string, handler: () => void): void {
    if (event === "click") {
      this.clickHandlers.push(handler);
    }
  }

  click(): void {
    if (!this.disabled) {
      this.clickHandlers.forEach((handler) => handler());
    }
  }

  focus(): void {
    this.hasFocus = true;
  }

  all(): FakeElement[] {
    return this.children.flatMap((child) => (typeof child === "string" ? [] : [child, ...child.all()]));
  }

  // "tag.class.other" or ".class": all the widget and these tests ask for.
  querySelectorAll(selector: string): FakeElement[] {
    const [tag, ...classes] = selector.split(".");
    return this.all().filter((element) => (!tag || element.tagName === tag) && classes.every((name) => element.classList.contains(name)));
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

type SentMessage = { role: string; content: Array<{ type: string; text: string }> };
type ToolResult = { structuredContent?: SequencePreview.Model; isError?: boolean; content?: Array<{ type: string; text: string }> };

const WIDGET_SCRIPT = typescript.transpileModule(readFileSync(join(__dirname, "widget.browser.ts"), "utf8"), {
  compilerOptions: { target: typescript.ScriptTarget.ES2022 },
}).outputText;

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const openWidget = async (host: { canReceiveMessages?: boolean; answer?: (message: SentMessage) => Promise<unknown> } = {}) => {
  const root = new FakeElement("div");
  const sent: string[] = [];
  let showResult: (result: ToolResult) => void = () => undefined;
  class HostApp {
    addEventListener(event: string, handler: (result: ToolResult) => void): void {
      if (event === "toolresult") {
        showResult = handler;
      }
    }
    async connect(): Promise<void> {
      return undefined;
    }
    getHostContext(): { theme: string } {
      return { theme: "light" };
    }
    getHostCapabilities(): { message?: object } {
      return host.canReceiveMessages === false ? {} : { message: {} };
    }
    sendMessage(message: SentMessage): Promise<unknown> {
      sent.push(message.content[0].text);
      return host.answer ? host.answer(message) : Promise.resolve({});
    }
  }
  const document = {
    getElementById: () => root,
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_namespace: string, tag: string) => new FakeElement(tag),
    documentElement: { dataset: {}, style: { setProperty: () => undefined }, lang: "" },
  };
  vm.runInNewContext(WIDGET_SCRIPT, { document, __mcpApps: { App: HostApp } });
  await settle();
  return {
    root,
    sent,
    show: (model: SequencePreview.Model) => showResult({ structuredContent: model }),
    showResult: (result: ToolResult) => showResult(result),
    brick: (label: string, nth = 0) => root.querySelectorAll("button.brick").filter((brick) => brick.getAttribute("aria-label") === label)[nth],
  };
};

const node = (id: string, type: string, data: Record<string, unknown> = {}) => ({ id, type, data });
const arrow = (id: string, from: string, to: string, conditions: Record<string, unknown> = { delay: "AND_THEN", condition: "AND_THEN" }) => ({
  id,
  from,
  to,
  conditions,
});
const graphOf = (nodes: Array<ReturnType<typeof node>>, arrows: Array<ReturnType<typeof arrow>>): SequenceGraphInput =>
  ({
    nodes: Object.fromEntries(nodes.map((item) => [item.id, item])),
    arrows: Object.fromEntries(arrows.map((item) => [item.id, item])),
  }) as SequenceGraphInput;
const after = (condition: string, days: number) => ({ delay: "IF_AFTER_DELAY", condition, delayValue: days * ONE_DAY_MS });

// Invite, then three LinkedIn messages that all carry the same name, as in the mockup of the sequence.
const threeMessages = buildSequencePreviewModel({
  name: "Dirigeants SaaS $& France",
  graph: graphOf(
    [
      node("START", "START"),
      node("invite", "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT"),
      node("m1", "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE"),
      node("m2", "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE"),
      node("m3", "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE"),
    ],
    [
      arrow("a1", "START", "invite"),
      arrow("a2", "invite", "m1", { delay: "DURING_DELAY", condition: "PROFESSIONAL_SOCIAL_NETWORK_ON_ACCEPT_REQUEST", delayValue: 10 * ONE_DAY_MS }),
      arrow("a3", "m1", "m2", after("PROFESSIONAL_SOCIAL_NETWORK_HAS_NOT_REPLY", 3)),
      arrow("a4", "m2", "m3", after("PROFESSIONAL_SOCIAL_NETWORK_HAS_NOT_REPLY", 4)),
    ],
  ),
  contents: { m1: { body: "<p>First</p>" }, m2: { body: "<p>Second</p>" } },
});
const labels = PREVIEW_LABELS.english;

describe("the sequence preview widget", () => {
  it("opens on the first message written, with every brick drawn and named", async () => {
    const widget = await openWidget();
    widget.show(threeMessages);

    expect(widget.root.querySelectorAll("button.brick")).toHaveLength(4);
    expect(widget.root.querySelector("h1.heading-title")?.textContent).toBe("Dirigeants SaaS $& France");
    expect(widget.root.querySelector("p.heading-summary")?.textContent).toBe(`Professional social network · 3 messages · ${labels.hint}`);
    expect(widget.root.querySelector("button.brick.selected")?.dataset.id).toBe("m1");
    expect(widget.root.querySelector("section.detail")?.textContent).toContain("First");
    expect(widget.root.querySelector("section.detail")?.textContent).toContain("after 3 days, if no reply on the professional social network → Send Message");
  });

  it("shows the content of the brick clicked, and says when none is written", async () => {
    const widget = await openWidget();
    widget.show(threeMessages);

    widget.brick("Send Message", 1).click();
    expect(widget.root.querySelector("section.detail")?.textContent).toContain("Second");

    widget.brick("Send Message", 2).click();
    expect(widget.root.querySelector("section.detail")?.textContent).toContain(labels.noContent);
    expect(widget.brick("Send Message", 2).querySelector("span.brick-badge")).not.toBeNull();
  });

  it("tells what a brick without a message is for, and nothing more than the message next to one", async () => {
    const model = buildSequencePreviewModel({
      name: "Visit first",
      graph: graphOf(
        [node("START", "START"), node("visit", "PROFESSIONAL_SOCIAL_NETWORK_VISIT_PROFILE"), node("m1", "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE")],
        [arrow("a1", "START", "visit"), arrow("a2", "visit", "m1")],
      ),
      contents: { visit: { explanation: "A silent visit: the lead sees your name first." }, m1: { body: "<p>Hello</p>", explanation: "The opener." } },
    });
    const widget = await openWidget();
    widget.show(model);

    widget.brick("Visit profile", 0).click();
    expect(widget.root.querySelector("section.detail")?.textContent).toContain("A silent visit: the lead sees your name first.");

    widget.brick("Send Message", 0).click();
    expect(widget.root.querySelector("section.detail")?.textContent).toContain("Hello");
    expect(widget.root.querySelector("section.detail")?.textContent).not.toContain("The opener.");
  });

  it("tells the detail of a brick in the language of the conversation, the bricks keeping their LGM names", async () => {
    const model = buildSequencePreviewModel({
      name: "Dirigeants SaaS France",
      language: "french",
      graph: graphOf(
        [
          node("START", "START"),
          node("invite", "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT", { invite: true }),
          node("m1", "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE"),
          node("wait", "LGM_ADD_DELAY", { delay: 3 * ONE_DAY_MS }),
          node("mail", "GOOGLE_SEND_EMAIL"),
        ],
        [
          arrow("a1", "START", "invite"),
          arrow("a2", "invite", "m1", { delay: "DURING_DELAY", condition: "PROFESSIONAL_SOCIAL_NETWORK_ON_ACCEPT_REQUEST", delayValue: 7 * ONE_DAY_MS }),
          arrow("a3", "invite", "wait", after("PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST", 7)),
          arrow("a4", "wait", "mail"),
        ],
      ),
      contents: { invite: { body: "<p>Bonjour</p>" } },
    });
    const widget = await openWidget();
    widget.show(model);
    const detail = () => widget.root.querySelector("section.detail")?.textContent ?? "";

    widget.brick("Add relation", 0).click();
    expect(detail()).toContain("Avec une note");
    expect(detail()).toContain("dès que l'invitation est acceptée (sous 7 jours) → Send Message");
    expect(detail()).toContain("après 7 jours, si l'invitation n'est toujours pas acceptée → Wait");
    expect(detail()).not.toMatch(/With a note|as soon as|after 7 days/);

    widget.brick("Wait", 0).click();
    expect(detail()).toContain("Attente : 3 jours");
    expect(detail()).toContain("→ Send email");
    expect(detail()).not.toContain("Wait 3 days");
  });

  it("writes a delay on the graph with the decimal mark of the conversation's language", async () => {
    const graph = graphOf(
      [node("START", "START"), node("m1", "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE"), node("wait", "LGM_ADD_DELAY", { delay: 1.5 * ONE_DAY_MS }), node("m2", "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE")],
      [arrow("a1", "START", "m1"), arrow("a2", "m1", "wait", after("PROFESSIONAL_SOCIAL_NETWORK_HAS_NOT_REPLY", 2.5)), arrow("a3", "wait", "m2")],
    );
    const french = await openWidget();
    french.show(buildSequencePreviewModel({ name: "Délais", graph, language: "french" }));
    const english = await openWidget();
    english.show(buildSequencePreviewModel({ name: "Delays", graph }));

    expect(french.root.querySelector("span.brick-wait")?.textContent).toBe("1,5 j");
    expect(french.root.textContent).toContain("2,5 j");
    expect(english.root.querySelector("span.brick-wait")?.textContent).toBe("1.5 d");
    expect(english.root.textContent).toContain("2.5 d");
  });

  it("waits for the sequence without a word, the language of the conversation being still unknown", async () => {
    const widget = await openWidget();

    expect(widget.root.textContent).toBe("…");
  });

  it("writes the words of the exits of one brick on different lines, each above the brick it leads to", async () => {
    const model = buildSequencePreviewModel({
      name: "Three exits",
      graph: graphOf(
        [
          node("START", "START"),
          node("mail", "GOOGLE_SEND_EMAIL"),
          node("replied", "LGM_CONVERTED"),
          node("opened", "PROFESSIONAL_SOCIAL_NETWORK_VISIT_PROFILE"),
          node("silent", "GOOGLE_SEND_EMAIL"),
          node("bounced", "LGM_END_CAMPAIGN"),
        ],
        [
          arrow("a1", "START", "mail"),
          arrow("a2", "mail", "replied", { delay: "DURING_DELAY", condition: "GOOGLE_ON_REPLY", delayValue: 5 * ONE_DAY_MS }),
          arrow("a3", "mail", "opened", after("GOOGLE_NO_REPLY-AND-GOOGLE_OPENED", 5)),
          arrow("a4", "mail", "silent", after("GOOGLE_NO_REPLY-AND-GOOGLE_NOT_OPENED", 5)),
          arrow("a5", "mail", "bounced", { delay: "IF_BOUNCED", condition: "GOOGLE_ON_BOUNCED" }),
        ],
      ),
    });
    const widget = await openWidget();
    widget.show(model);

    const words = widget.root.querySelectorAll("text").map((text) => ({ at: `${text.getAttribute("x")},${text.getAttribute("y")}`, text: text.textContent }));

    expect(words.map((word) => word.text).sort()).toEqual(["5 d", "Bounced", "Not opened · 5 d", "Opened, no reply · 5 d", "Replied"]);
    expect(new Set(words.map((word) => word.at)).size).toBe(words.length);
  });

  it("takes a link to a brick further than the next column round the bricks in between, never behind them", async () => {
    const model = buildSequencePreviewModel({
      name: "Two branches, one end",
      graph: graphOf(
        [node("START", "START"), node("invite", "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT"), node("m1", "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE"), node("m2", "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE"), node("end", "LGM_END_CAMPAIGN")],
        [
          arrow("a1", "START", "invite"),
          arrow("a2", "invite", "m1", { delay: "DURING_DELAY", condition: "PROFESSIONAL_SOCIAL_NETWORK_ON_ACCEPT_REQUEST", delayValue: 10 * ONE_DAY_MS }),
          arrow("a3", "m1", "m2", after("PROFESSIONAL_SOCIAL_NETWORK_HAS_NOT_REPLY", 3)),
          arrow("a4", "m2", "end"),
          arrow("a5", "invite", "end", after("PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST", 10)),
        ],
      ),
    });
    const widget = await openWidget();
    widget.show(model);

    const paths = widget.root.querySelectorAll("path.link-line").map((path) => path.getAttribute("d") ?? "");
    const heightsOf = (path: string) => [...path.matchAll(/[ML] [\d.]+ ([\d.]+)/g)].map((point) => Number(point[1]));
    const rowMiddle = heightsOf(paths[0])[0];
    const longLink = paths.find((path) => path.split(" L ").length === 6) ?? "";

    expect(model.steps.every((step) => step.row === 0)).toBe(true);
    expect(paths.filter((path) => heightsOf(path).every((height) => height === rowMiddle))).toHaveLength(4);
    expect(heightsOf(longLink).every((height) => height > rowMiddle)).toBe(true);
    expect(widget.root.querySelectorAll("text").map((text) => text.textContent)).toContain("Not accepted · 10 d");
  });

  it("takes the link that closes a loop back under the bricks, its words written on the way back", async () => {
    const model = buildSequencePreviewModel({
      name: "Loop",
      graph: graphOf(
        [node("START", "START"), node("visit", "PROFESSIONAL_SOCIAL_NETWORK_VISIT_PROFILE"), node("m1", "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE"), node("m2", "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE")],
        [
          arrow("a1", "START", "visit"),
          arrow("a2", "visit", "m1"),
          arrow("a3", "m1", "m2", after("PROFESSIONAL_SOCIAL_NETWORK_HAS_NOT_REPLY", 3)),
          arrow("a4", "m2", "visit", after("PROFESSIONAL_SOCIAL_NETWORK_HAS_NOT_REPLY", 4)),
        ],
      ),
    });
    const widget = await openWidget();
    widget.show(model);

    const paths = widget.root.querySelectorAll("path.link-line").map((path) => path.getAttribute("d") ?? "");
    const pointsOf = (path: string) => [...path.matchAll(/[ML] ([\d.]+) ([\d.]+)/g)].map((point) => ({ x: Number(point[1]), y: Number(point[2]) }));
    const rowMiddle = pointsOf(paths[0])[0].y;
    const loopLink = pointsOf(paths.find((path) => path.split(" L ").length === 6) ?? "");
    const words = widget.root.querySelectorAll("text").find((text) => text.textContent === "No reply · 4 d");
    const wordsX = Number(words?.getAttribute("x"));

    expect(model.steps.map((step) => `${step.column}:${step.id}`)).toEqual(["0:START", "1:visit", "2:m1", "3:m2"]);
    expect(loopLink).toHaveLength(6);
    expect(loopLink[5].x).toBeLessThan(loopLink[0].x);
    expect(loopLink.every((point) => point.y > rowMiddle)).toBe(true);
    expect(words?.getAttribute("text-anchor")).toBe("start");
    expect(wordsX).toBeGreaterThan(loopLink[3].x);
    expect(wordsX).toBeLessThan(loopLink[2].x);
  });

  it("asks in the conversation for a change to the brick opened, by its number, and shows it as being edited", async () => {
    const widget = await openWidget();
    widget.show(threeMessages);
    widget.brick("Send Message", 1).click();

    widget.root.querySelector("button.text-button")?.click();
    widget.root.querySelector("button.text-button")?.click();
    await settle();

    expect(widget.sent).toEqual(['I want to change step 3 ("Send Message") of the campaign "Dirigeants SaaS $& France".']);
    expect(widget.root.querySelector("span.pill")?.textContent).toBe(labels.editing);
    expect(widget.root.querySelector("span.pill")?.hasFocus).toBe(true);
    expect(widget.root.querySelector("button.brick.asked")?.dataset.id).toBe("m2");

    widget.brick("Send Message", 0).click();
    expect(widget.root.querySelector("span.pill")).toBeNull();
    expect(widget.root.querySelector("button.text-button")?.textContent).toBe(labels.changeStep);
  });

  it("says under the graph to answer Ok in the conversation to save, and has no button that would answer for the user", async () => {
    const widget = await openWidget();
    widget.show(threeMessages);

    expect(widget.root.querySelector("div.footer")?.textContent).toBe(labels.saveHint);
    expect(widget.root.querySelector("div.footer")?.querySelectorAll("button")).toHaveLength(0);
  });

  it.each([
    ["refuses the message", () => Promise.resolve({ isError: true })],
    ["cannot be reached", () => Promise.reject(new Error("connection lost"))],
  ])("says so and lets the user try again when the host %s", async (_case, answer) => {
    const widget = await openWidget({ answer });
    widget.show(threeMessages);

    widget.root.querySelector("button.text-button")?.click();
    await settle();

    expect(widget.root.querySelector("section.detail")?.querySelector("p.status")?.textContent).toBe(labels.changeFailed);
    expect(widget.root.querySelector("span.pill")).toBeNull();
    expect(widget.root.querySelector("button.text-button")?.disabled).toBe(false);

    widget.root.querySelector("button.text-button")?.click();
    await settle();

    expect(widget.sent).toHaveLength(2);
  });

  it("offers no change on a host that cannot receive a message, and still says how to save", async () => {
    const widget = await openWidget({ canReceiveMessages: false });
    widget.show(threeMessages);

    expect(widget.root.querySelectorAll("button.text-button")).toHaveLength(0);
    expect(widget.root.querySelector("div.footer")?.textContent).toBe(labels.saveHint);
  });

  it("leaves a sequence drawn meanwhile untouched when the host answers an older request", async () => {
    let release: (answer: unknown) => void = () => undefined;
    const widget = await openWidget({ answer: () => new Promise((resolve) => (release = resolve)) });
    widget.show(threeMessages);
    widget.root.querySelector("button.text-button")?.click();

    widget.show(threeMessages);
    release({});
    await settle();
    widget.brick("Send Message", 1).click();
    widget.brick("Send Message", 0).click();

    expect(widget.root.querySelector("span.pill")).toBeNull();
    expect(widget.root.querySelector("button.brick.asked")).toBeNull();
    expect(widget.root.querySelector("button.text-button")?.textContent).toBe(labels.changeStep);
  });

  it("draws a sequence that has no brick yet without anything to open or to save", async () => {
    const widget = await openWidget();
    widget.show(buildSequencePreviewModel({ name: "Empty", graph: graphOf([node("START", "START")], []) }));

    expect(widget.root.querySelector("p.heading-summary")?.textContent).toBe("");
    expect(widget.root.querySelector("section.detail")).toBeNull();
    expect(widget.root.querySelector("div.footer")).toBeNull();
  });

  it("shows the reason given by the tool instead of a graph when the preview was refused, or was built by another version", async () => {
    const widget = await openWidget();

    widget.showResult({ isError: true, content: [{ type: "text", text: "The preview cannot be drawn:\n- the step x is not a step" }] });
    expect(widget.root.textContent).toBe("The preview cannot be drawn:\n- the step x is not a step");

    const { summary: _summary, ...olderModel } = threeMessages;
    widget.showResult({ structuredContent: olderModel as SequencePreview.Model });
    expect(widget.root.textContent).toBe("The sequence preview could not be read.");

    const { saveHint: _saveHint, ...olderLabels } = threeMessages.labels;
    widget.showResult({ structuredContent: { ...threeMessages, labels: olderLabels as SequencePreview.Labels } });
    expect(widget.root.textContent).toBe("The sequence preview could not be read.");
  });
});
