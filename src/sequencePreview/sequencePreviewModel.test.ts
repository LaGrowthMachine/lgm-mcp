/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import { CAMPAIGN_LANGUAGES, CREATABLE_ARROW_EXITS, ONE_DAY_MS, SEQUENCE_GRAPH_EXAMPLE, SequenceGraphInput } from "../sequenceGraphContract";
import { PREVIEW_LABELS } from "./previewLabels";
import { PREVIEW_PHRASES } from "./previewPhrases";
import {
  buildSequencePreviewModel,
  contentToText,
  describeSequencePreview,
  findUnshowableContents,
  linkLabel,
  linkShortLabel,
} from "./sequencePreviewModel";

const EXAMPLE = SEQUENCE_GRAPH_EXAMPLE as SequenceGraphInput;
const [VISIT_ID, INVITE_ID, MESSAGE_ID, EMAIL_ID] = Object.keys(EXAMPLE.nodes).filter((id) => id !== "START");

const node = (id: string, type: string, data: Record<string, unknown> = {}) => ({ id, type, data });
const arrow = (id: string, from: string, to: string, conditions: Record<string, unknown> = { delay: "AND_THEN", condition: "AND_THEN" }) => ({
  id,
  from,
  to,
  conditions,
});
const graphOf = (nodes: ReturnType<typeof node>[], arrows: ReturnType<typeof arrow>[]): SequenceGraphInput =>
  ({
    nodes: Object.fromEntries(nodes.map((brick) => [brick.id, brick])),
    arrows: Object.fromEntries(arrows.map((link) => [link.id, link])),
  }) as SequenceGraphInput;

// Every brick of the first lot, chained: Call, Like post, Follow, Add to audience, Reach goal and End sequence included.
const allBricksGraph = graphOf(
  [
    node("START", "START"),
    node("call", "MANUAL_TASK_CALL"),
    node("like", "PROFESSIONAL_SOCIAL_NETWORK_LIKE_POST", { lastpostdateId: "lastmonth" }),
    node("follow", "PROFESSIONAL_SOCIAL_NETWORK_FOLLOW"),
    node("contact", "PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST"),
    node("add", "LGM_ADD_TO_CAMPAIGN", { audienceId: "6a63123bd4cffcadb626ef45" }),
    node("converted", "LGM_CONVERTED"),
    node("delay", "LGM_ADD_DELAY", { delay: 2 * ONE_DAY_MS }),
    node("end", "LGM_END_CAMPAIGN"),
  ],
  [
    arrow("a1", "START", "call"),
    arrow("a2", "call", "like"),
    arrow("a3", "like", "follow"),
    arrow("a4", "follow", "contact"),
    arrow("a5", "contact", "add", { delay: "PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST", condition: "PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST" }),
    arrow("a6", "contact", "delay", { delay: "PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST", condition: "PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST" }),
    arrow("a7", "add", "converted"),
    arrow("a8", "delay", "end"),
  ],
);

describe("buildSequencePreviewModel", () => {
  it("places one column per depth from START, the yes exit above the no exit", () => {
    const model = buildSequencePreviewModel({ name: "DAF SaaS France", graph: EXAMPLE });
    const columnOf = (id: string) => model.steps.find((step) => step.id === id)?.column;
    const rowOf = (id: string) => model.steps.find((step) => step.id === id)?.row;

    expect(columnOf("START")).toBe(0);
    expect(columnOf(VISIT_ID)).toBe(1);
    expect(columnOf(INVITE_ID)).toBe(2);
    expect(columnOf(MESSAGE_ID)).toBe(3);
    expect(columnOf(EMAIL_ID)).toBe(3);
    expect(rowOf(MESSAGE_ID)).toBe(0);
    expect(rowOf(EMAIL_ID)).toBe(1);
  });

  it("places two branches that merge into one step without overlapping it", () => {
    const graph = graphOf(
      [node("START", "START"), node("contact", "PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST"), node("message", "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE"), node("invite", "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT"), node("end", "LGM_END_CAMPAIGN")],
      [
        arrow("a1", "START", "contact"),
        arrow("a2", "contact", "message", { delay: "PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST", condition: "PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST" }),
        arrow("a3", "contact", "invite", { delay: "PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST", condition: "PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST" }),
        arrow("a4", "message", "end"),
        arrow("a5", "invite", "end"),
      ],
    );

    const model = buildSequencePreviewModel({ name: "Merge", graph });
    const placementOf = (id: string) => {
      const step = model.steps.find((candidate) => candidate.id === id);
      return step && [step.column, step.row];
    };

    expect(placementOf("message")).toEqual([2, 0]);
    expect(placementOf("invite")).toEqual([2, 1]);
    expect(placementOf("end")).toEqual([3, 0]);
    const positions = model.steps.map((step) => `${step.column}:${step.row}`);
    expect(new Set(positions).size).toBe(positions.length);
  });

  it("names the steps as the LGM editor does and the conditions in LGM's words, with the delays in days", () => {
    const model = buildSequencePreviewModel({ name: "DAF SaaS France", graph: EXAMPLE });
    const labelOf = (id: string) => model.steps.find((step) => step.id === id)?.label;
    const linkTo = (id: string) => model.links.find((link) => link.to === id);

    expect(labelOf(INVITE_ID)).toBe("Add relation");
    expect(labelOf(MESSAGE_ID)).toBe("Send Message");
    expect(labelOf(EMAIL_ID)).toBe("Send email");
    expect(linkTo(VISIT_ID)).toMatchObject({ label: "", branch: null });
    expect(linkTo(MESSAGE_ID)).toMatchObject({ label: "as soon as the invitation is accepted (within 7 days)", branch: "yes" });
    expect(linkTo(EMAIL_ID)).toMatchObject({ label: "after 7 days, if the invitation is still not accepted", branch: "no" });
    expect(linkLabel({ delay: "IF_AFTER_DELAY", condition: "GOOGLE_NO_REPLY", delayValue: 1.5 * ONE_DAY_MS })).toBe("after 1.5 days, if no reply");
    expect(linkLabel({ delay: "IF_AFTER_DELAY", condition: "GOOGLE_NO_REPLY", delayValue: ONE_DAY_MS })).toBe("after 1 day, if no reply");
  });

  it("treats an obsolete after-delay link without condition as a plain continuation", () => {
    const graph = graphOf(
      [node("START", "START"), node("visit", "PROFESSIONAL_SOCIAL_NETWORK_VISIT_PROFILE"), node("end", "LGM_END_CAMPAIGN")],
      [arrow("a1", "START", "visit"), arrow("a2", "visit", "end", { delay: "IF_AFTER_DELAY", condition: "AND_THEN", delayValue: 2 * ONE_DAY_MS })],
    );

    const model = buildSequencePreviewModel({ name: "Obsolete", graph });

    expect(model.links.find((link) => link.id === "a2")).toMatchObject({ label: "after 2 days, then", branch: null });
  });

  it("attaches the drafted contents as text, by kind of step", () => {
    const model = buildSequencePreviewModel({
      name: "DAF SaaS France",
      graph: EXAMPLE,
      contents: {
        [EMAIL_ID]: { subject: "<p>Quick question</p>", body: "<p>First line</p><p>Second &amp; last &amp;lt; &#x27;quoted&#x27;</p>" },
      },
    });
    const stepOf = (id: string) => model.steps.find((step) => step.id === id);

    expect(stepOf(INVITE_ID)).toMatchObject({ contentKind: null, content: null });
    expect(stepOf(EMAIL_ID)).toMatchObject({ contentKind: "email", content: { subject: "Quick question", body: "First line\nSecond & last &lt; 'quoted'" } });
    expect(stepOf(MESSAGE_ID)).toMatchObject({ contentKind: "message", content: null });
    expect(contentToText('<p>Hi <var name="firstname"></var>,<br>shall we connect?</p>')).toBe("Hi {{firstname}},\nshall we connect?");
    expect(contentToText("<p>caf&#233;</p>")).toBe("café");
  });

  it("keeps what the user must check in a content: blank lines, spins, the address of a link, the signature", () => {
    const email =
      '<p>Hi <var name="firstname" default="there"/>,</p><p/>' +
      '<p><spin>Quick|Short</spin> question: <a href="https://cal.com/me" track="true">grab a slot</a>?</p><signature/>';

    expect(contentToText(email)).toBe("Hi {{firstname}},\n\n{Quick|Short} question: grab a slot (https://cal.com/me)?\n{{signature}}");
    expect(contentToText('<p><a href="https://lgm.io">https://lgm.io</a></p>')).toBe("https://lgm.io");
  });

  it("leaves a numeric entity that is no character as written", () => {
    expect(contentToText("<p>x &#99999999; y</p>")).toBe("x &#99999999; y");
  });

  it("shows the note of a connection request sent with a note, and the settings of the bricks", () => {
    const graph = {
      ...EXAMPLE,
      nodes: { ...EXAMPLE.nodes, [INVITE_ID]: { ...EXAMPLE.nodes[INVITE_ID], data: { invite: true } } },
    } as SequenceGraphInput;
    const model = buildSequencePreviewModel({ name: "DAF SaaS France", graph, contents: { [INVITE_ID]: { body: "Hello" } } });

    expect(model.steps.find((step) => step.id === INVITE_ID)).toMatchObject({ contentKind: "note", content: { body: "Hello" }, settings: ["With a note"] });

    const bricks = buildSequencePreviewModel({ name: "All bricks", graph: allBricksGraph, contents: { add: { detail: "Audience: Warm leads" } } });
    const settingsOf = (id: string) => bricks.steps.find((step) => step.id === id)?.settings;
    expect(settingsOf("like")).toEqual(["Post period: last month"]);
    expect(settingsOf("delay")).toEqual(["Wait 2 days"]);
    expect(settingsOf("add")).toEqual(["Audience: Warm leads"]);
    expect(bricks.steps.find((step) => step.id === "contact")).toMatchObject({ kind: "split", label: "Is a contact?" });
    expect(bricks.steps.find((step) => step.id === "converted")).toMatchObject({ kind: "end", label: "Reach goal" });
    expect(bricks.steps.find((step) => step.id === "end")).toMatchObject({ kind: "end", label: "End sequence" });
  });

  it("keeps the explanation of a step that shows no message, and tells it in the text recap", () => {
    const contents = {
      [VISIT_ID]: { explanation: "  A silent visit: the lead sees your name before the invitation.  " },
      [INVITE_ID]: { explanation: "   " },
      [MESSAGE_ID]: { body: "<p>Hello</p>", explanation: "The first message." },
      [EMAIL_ID]: { explanation: "A last touch by email." },
    };
    const model = buildSequencePreviewModel({ name: "DAF SaaS France", graph: EXAMPLE, contents });
    const stepOf = (id: string) => model.steps.find((step) => step.id === id);
    const text = describeSequencePreview(model);

    expect(stepOf(VISIT_ID)?.explanation).toBe("A silent visit: the lead sees your name before the invitation.");
    expect(stepOf(INVITE_ID)?.explanation).toBeNull();
    expect(stepOf(MESSAGE_ID)).toMatchObject({ content: { body: "Hello" }, explanation: null });
    expect(stepOf(EMAIL_ID)).toMatchObject({ content: null, explanation: "A last touch by email." });
    expect(text).toContain('   explanation: "A silent visit: the lead sees your name before the invitation."');
    expect(text).not.toContain("The first message.");
    expect(findUnshowableContents(EXAMPLE, contents)).toEqual([]);
    expect(buildSequencePreviewModel({ name: "DAF SaaS France", graph: EXAMPLE }).steps.every((step) => step.explanation === null)).toBe(true);
  });

  it("speaks the language of the conversation in its frame and keeps in English the names of the bricks and the conditions of the graph", () => {
    const german = buildSequencePreviewModel({ name: "DAF SaaS France", graph: EXAMPLE, language: "german" });
    const english = buildSequencePreviewModel({ name: "DAF SaaS France", graph: EXAMPLE });

    expect(german.labels.title).toBe("Vorschau der Sequenz");
    expect(english.labels.title).toBe("Sequence preview");
    expect(german.steps.map((step) => step.label)).toEqual(english.steps.map((step) => step.label));
    expect(german.links.map((link) => link.short)).toEqual(english.links.map((link) => link.short));
  });

  it("tells the exits of a step in the language of the conversation, the next step keeping its LGM name", () => {
    const exitsIn = (language: (typeof CAMPAIGN_LANGUAGES)[number]) => {
      const model = buildSequencePreviewModel({ name: "DAF SaaS France", graph: EXAMPLE, language });
      return [MESSAGE_ID, EMAIL_ID].map((id) => model.links.find((link) => link.to === id)?.label);
    };

    expect(exitsIn("french")).toEqual(["dès que l'invitation est acceptée (sous 7 jours)", "après 7 jours, si l'invitation n'est toujours pas acceptée"]);
    expect(exitsIn("german")).toEqual([
      "sobald die Einladung angenommen wird (max. 7 Tage)",
      "7 Tage später, wenn die Einladung noch immer nicht angenommen wurde",
    ]);
    expect(exitsIn("spanish")).toEqual(["en cuanto se acepte la invitación (en un plazo de 7 días)", "tras 7 días, si la invitación sigue sin aceptarse"]);
    expect(exitsIn("italian")).toEqual(["non appena l'invito viene accettato (entro 7 giorni)", "dopo 7 giorni, se l'invito non è ancora stato accettato"]);
    expect(exitsIn("portuguese")).toEqual(["assim que o convite for aceite (no prazo de 7 dias)", "após 7 dias, se o convite ainda não tiver sido aceite"]);
    expect(linkLabel({ delay: "DURING_DELAY", condition: "PROFESSIONAL_SOCIAL_NETWORK_ON_ACCEPT_REQUEST", delayValue: ONE_DAY_MS }, "french")).toBe(
      "dès que l'invitation est acceptée (sous 1 jour)",
    );
    expect(linkLabel({ delay: "", condition: "" }, "french")).toBe("(lien inachevé)");
    expect(linkLabel({ delay: "IF_AFTER_DELAY", condition: "SOMETHING_NEW" }, "french")).toBe("IF_AFTER_DELAY/SOMETHING_NEW");
  });

  it("tells the settings of a step in the language of the conversation", () => {
    const graph = graphOf(
      [
        node("START", "START"),
        node("invite", "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT", { invite: true, addNoteIsCustomMessage: true }),
        node("delay", "LGM_ADD_DELAY", { delay: 3 * ONE_DAY_MS }),
        node("like", "PROFESSIONAL_SOCIAL_NETWORK_LIKE_POST", { lastpostdateId: "lastweek" }),
        node("active", "PROFESSIONAL_SOCIAL_NETWORK_IS_ACTIVE", { relationThreshold: 500 }),
        node("attribute", "LGM_HAS_ATTRIBUTE", { attributeId: "phone" }),
        node("add", "LGM_ADD_TO_CAMPAIGN", { audienceId: "6a63123bd4cffcadb626ef45" }),
      ],
      [],
    );
    const settingsIn = (language: (typeof CAMPAIGN_LANGUAGES)[number]) => {
      const model = buildSequencePreviewModel({ name: "Réglages", graph, language });
      return Object.fromEntries(model.steps.map((step) => [step.id, step.settings]));
    };

    expect(settingsIn("french")).toEqual({
      START: [],
      invite: ["Avec une note", "À rédiger à la main pour chaque lead"],
      delay: ["Attente : 3 jours"],
      like: ["Période des posts : dernière semaine"],
      active: ["Plus de 500 relations"],
      attribute: ["Attribut : phone"],
      add: ["Audience : 6a63123bd4cffcadb626ef45"],
    });
    expect(settingsIn("german")).toMatchObject({ invite: ["Mit einer Notiz", "Für jeden Lead von Hand geschrieben"], delay: ["Wartezeit: 3 Tage"] });
    expect(settingsIn("english")).toMatchObject({ invite: ["With a note", "Written by hand for each lead"], delay: ["Wait 3 days"] });
  });

  it("writes an id that looks like a placeholder, a replacement pattern or a property of every object as it was given", () => {
    const graph = graphOf(
      [
        node("START", "START"),
        node("add", "LGM_ADD_TO_CAMPAIGN", { audienceId: "{value} $& $1 $$" }),
        node("like", "PROFESSIONAL_SOCIAL_NETWORK_LIKE_POST", { lastpostdateId: "constructor" }),
      ],
      [],
    );
    const settingsOf = (id: string) => buildSequencePreviewModel({ name: "Ids", graph, language: "french" }).steps.find((step) => step.id === id)?.settings;

    expect(settingsOf("add")).toEqual(["Audience : {value} $& $1 $$"]);
    expect(settingsOf("like")).toEqual(["Période des posts : constructor"]);
    expect(linkLabel({ delay: "IF_AFTER_DELAY", condition: "{delay}", delayValue: 2 * ONE_DAY_MS }, "french")).toBe("après 2 jours, IF_AFTER_DELAY/{delay}");
    expect(linkLabel({ delay: "IF_AFTER_DELAY", condition: "constructor" }, "french")).toBe("IF_AFTER_DELAY/constructor");
  });

  it("writes a number of days as the language does: its decimal mark, and its singular", () => {
    const waitOf = (language: (typeof CAMPAIGN_LANGUAGES)[number], count: number) =>
      linkLabel({ delay: "IF_AFTER_DELAY", condition: "GOOGLE_NO_REPLY", delayValue: count * ONE_DAY_MS }, language);

    expect(waitOf("english", 1.5)).toBe("after 1.5 days, if no reply");
    expect(waitOf("french", 1.5)).toBe("après 1,5 jour, s'il n'y a pas de réponse");
    expect(waitOf("french", 2)).toBe("après 2 jours, s'il n'y a pas de réponse");
    expect(waitOf("german", 1.5)).toBe("1,5 Tage später, wenn keine Antwort eingegangen ist");
    expect(waitOf("german", 1)).toBe("1 Tag später, wenn keine Antwort eingegangen ist");
    expect(waitOf("spanish", 1)).toBe("tras 1 día, si no hay respuesta");
    expect(waitOf("italian", 1.5)).toBe("dopo 1,5 giorni, se non c'è risposta");
    expect(waitOf("portuguese", 1)).toBe("após 1 dia, se não houver resposta");
    expect(waitOf("english", 25 / 24)).toBe("after 1 day, if no reply");
    expect(waitOf("english", 1000)).toBe("after 1000 days, if no reply");
  });

  it.each([
    ["french", "oui, déjà en relation", "si l'email n'a pas pu être remis", "Attente : 1 jour", "Période des posts : dernier trimestre"],
    ["spanish", "sí, ya es contacto", "si el email ha rebotado", "Espera: 1 día", "Periodo de las publicaciones: último trimestre"],
    ["german", "ja, bereits ein Kontakt", "wenn die E-Mail nicht zugestellt werden konnte", "Wartezeit: 1 Tag", "Zeitraum der Beiträge: letztes Quartal"],
    ["italian", "sì, già tra i collegamenti", "se l'email non è stata recapitata", "Attesa: 1 giorno", "Periodo dei post: ultimo trimestre"],
    ["portuguese", "sim, já é uma ligação", "se o email não tiver sido entregue", "Espera: 1 dia", "Período das publicações: último trimestre"],
  ] as const)("says in %s whether the lead is a contact, that an email bounced, how long a Wait holds and which posts are liked", (language, contact, bounced, wait, period) => {
    const graph = graphOf(
      [node("START", "START"), node("delay", "LGM_ADD_DELAY", { delay: ONE_DAY_MS }), node("like", "PROFESSIONAL_SOCIAL_NETWORK_LIKE_POST", { lastpostdateId: "lastquarter" })],
      [],
    );
    const model = buildSequencePreviewModel({ name: "Phrases", graph, language });

    expect(linkLabel({ delay: "PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST", condition: "PROFESSIONAL_SOCIAL_NETWORK_ACCEPT_REQUEST" }, language)).toBe(contact);
    expect(linkLabel({ delay: "IF_BOUNCED", condition: "GOOGLE_ON_BOUNCED" }, language)).toBe(bounced);
    expect(model.steps.find((step) => step.id === "delay")?.settings).toEqual([wait]);
    expect(model.steps.find((step) => step.id === "like")?.settings).toEqual([period]);
  });

  it.each(CAMPAIGN_LANGUAGES)("has in %s every sentence of a step's detail, with the values it fills in", (language) => {
    const sentencesOf = (phrases: object): Array<[string, string]> =>
      Object.entries(phrases).flatMap(([name, phrase]): Array<[string, string]> =>
        typeof phrase === "string" ? [[name, phrase]] : sentencesOf(phrase).map(([inner, sentence]): [string, string] => [`${name}.${inner}`, sentence]),
      );
    const placeholders = (sentence: string) => (sentence.match(/\{\w+\}/g) ?? []).sort();
    const sentences = sentencesOf(PREVIEW_PHRASES[language]);
    const reference = sentencesOf(PREVIEW_PHRASES.english);

    expect(sentences.map(([name]) => name)).toEqual(reference.map(([name]) => name));
    expect(sentences.filter(([, sentence]) => sentence.trim().length === 0)).toEqual([]);
    expect(sentences.map(([name, sentence]) => [name, placeholders(sentence)])).toEqual(
      reference.map(([name, sentence]) => [name, placeholders(sentence)]),
    );
  });

  it.each(CAMPAIGN_LANGUAGES)("has in %s a sentence for every exit a sequence can be built with", (language) => {
    const withDelay = CREATABLE_ARROW_EXITS.map((exit) => linkLabel({ ...exit, delayValue: 2 * ONE_DAY_MS }, language));

    expect(withDelay.filter((label) => label.includes("/") || label.includes("{"))).toEqual([]);
  });

  it.each(CAMPAIGN_LANGUAGES.filter((language) => language !== "english"))("leaves in %s no sentence in English", (language) => {
    // The words both languages share: Spanish and Italian say "no", and an audience keeps the name LGM gives it.
    const shared = ["no", "Audience: {value}"];
    const english: Record<string, string> = { ...PREVIEW_PHRASES.english.conditions, ...PREVIEW_PHRASES.english.postPeriods };
    const { conditions, postPeriods, locale: _locale, ...sentences } = PREVIEW_PHRASES[language];
    const { conditions: _conditions, postPeriods: _postPeriods, locale: _englishLocale, ...englishSentences } = PREVIEW_PHRASES.english;
    const written = Object.entries({ ...conditions, ...postPeriods, ...sentences });
    const reference: Record<string, string> = { ...english, ...englishSentences };

    expect(written.filter(([name, sentence]) => sentence === reference[name] && !shared.includes(sentence))).toEqual([]);
  });

  it.each(CAMPAIGN_LANGUAGES)("keeps in %s every word and every placeholder the widget fills in", (language) => {
    const labels = PREVIEW_LABELS[language];

    expect(Object.keys(labels).sort()).toEqual(Object.keys(PREVIEW_LABELS.english).sort());
    expect(Object.values(labels).every((label) => label.trim().length > 0)).toBe(true);
    expect(labels.changeRequest).toEqual(expect.stringContaining("{number}"));
    expect(labels.changeRequest).toEqual(expect.stringContaining("{step}"));
    expect(labels.changeRequest).toEqual(expect.stringContaining("{campaign}"));
    expect(labels.messagesMany).toEqual(expect.stringContaining("{count}"));
    expect(labels.delayDays).toEqual(expect.stringContaining("{days}"));
  });

  it("numbers the steps as the text recap does, and tells how long a Wait brick holds the lead", () => {
    const example = buildSequencePreviewModel({ name: "DAF SaaS France", graph: EXAMPLE });
    const bricks = buildSequencePreviewModel({ name: "All bricks", graph: allBricksGraph });
    const text = describeSequencePreview(example).split("\n");

    expect(example.steps.map((step) => step.number)).toEqual([null, 1, 2, 3, 4]);
    for (const step of example.steps.filter((candidate) => candidate.number !== null)) {
      expect(text).toContainEqual(expect.stringMatching(new RegExp(`^${step.number}\\. ${step.label}`)));
    }
    expect(bricks.steps.find((step) => step.id === "delay")?.waitDays).toBe(2);
    expect(example.steps.every((step) => step.waitDays === null)).toBe(true);
  });

  it("places a step reached by a short and a long path after the long one, so that no link runs backwards", () => {
    const graph = graphOf(
      [node("START", "START"), node("invite", "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT"), node("message", "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE"), node("mail", "GOOGLE_SEND_EMAIL")],
      [
        arrow("a1", "START", "invite"),
        arrow("a2", "invite", "message", { delay: "DURING_DELAY", condition: "PROFESSIONAL_SOCIAL_NETWORK_ON_ACCEPT_REQUEST", delayValue: 7 * ONE_DAY_MS }),
        arrow("a3", "invite", "mail", { delay: "IF_AFTER_DELAY", condition: "PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST", delayValue: 7 * ONE_DAY_MS }),
        arrow("a4", "message", "mail", { delay: "IF_AFTER_DELAY", condition: "PROFESSIONAL_SOCIAL_NETWORK_HAS_NOT_REPLY", delayValue: 3 * ONE_DAY_MS }),
      ],
    );
    const looping = graphOf(
      [node("START", "START"), node("one", "PROFESSIONAL_SOCIAL_NETWORK_VISIT_PROFILE"), node("two", "PROFESSIONAL_SOCIAL_NETWORK_FOLLOW")],
      [arrow("a1", "START", "one"), arrow("a2", "one", "two"), arrow("a3", "two", "one")],
    );

    const model = buildSequencePreviewModel({ name: "Merge", graph });
    const columnOf = (id: string) => model.steps.find((step) => step.id === id)?.column ?? -1;

    expect(columnOf("message")).toBe(2);
    expect(columnOf("mail")).toBe(3);
    expect(model.links.every((link) => columnOf(link.to) > columnOf(link.from))).toBe(true);
    expect(buildSequencePreviewModel({ name: "Loop", graph: looping }).steps).toHaveLength(3);
  });

  it("keeps the steps of a loop in their order from START: only the link that closes the loop runs backwards", () => {
    const placed = (graph: SequenceGraphInput) => {
      const model = buildSequencePreviewModel({ name: "Loop", graph });
      const columnOf = (id: string) => model.steps.find((step) => step.id === id)?.column ?? -1;
      return {
        steps: model.steps.map((step) => `${step.column}:${step.id}:${step.number ?? "-"}`),
        backwards: model.links.filter((link) => columnOf(link.to) <= columnOf(link.from)).map((link) => link.id),
      };
    };
    const noReply = { delay: "IF_AFTER_DELAY", condition: "PROFESSIONAL_SOCIAL_NETWORK_HAS_NOT_REPLY", delayValue: 3 * ONE_DAY_MS };
    const relance = graphOf(
      [
        node("START", "START"),
        node("visit", "PROFESSIONAL_SOCIAL_NETWORK_VISIT_PROFILE"),
        node("message", "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE"),
        node("wait", "LGM_ADD_DELAY", { delay: 2 * ONE_DAY_MS }),
        node("follow", "PROFESSIONAL_SOCIAL_NETWORK_FOLLOW"),
      ],
      [arrow("a1", "START", "visit"), arrow("a2", "visit", "message"), arrow("a3", "message", "wait", noReply), arrow("a4", "wait", "follow"), arrow("a5", "follow", "message")],
    );
    const ring = graphOf(
      [node("START", "START"), node("invite", "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT"), node("mail", "GOOGLE_SEND_EMAIL"), node("note", "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT", { invite: true })],
      [arrow("a1", "START", "invite"), arrow("a2", "invite", "mail"), arrow("a3", "mail", "note"), arrow("a4", "note", "invite")],
    );
    const mergeThenLoop = graphOf(
      [node("START", "START"), node("invite", "PROFESSIONAL_SOCIAL_NETWORK_ADD_CONTACT"), node("message", "PROFESSIONAL_SOCIAL_NETWORK_DIRECT_MESSAGE"), node("mail", "GOOGLE_SEND_EMAIL")],
      [
        arrow("a1", "START", "invite"),
        arrow("a2", "invite", "message", { delay: "DURING_DELAY", condition: "PROFESSIONAL_SOCIAL_NETWORK_ON_ACCEPT_REQUEST", delayValue: 7 * ONE_DAY_MS }),
        arrow("a3", "invite", "mail", { delay: "IF_AFTER_DELAY", condition: "PROFESSIONAL_SOCIAL_NETWORK_DENY_REQUEST", delayValue: 7 * ONE_DAY_MS }),
        arrow("a4", "message", "mail", noReply),
        arrow("a5", "mail", "invite"),
      ],
    );
    const onItself = graphOf([node("START", "START"), node("visit", "PROFESSIONAL_SOCIAL_NETWORK_VISIT_PROFILE")], [arrow("a1", "START", "visit"), arrow("a2", "visit", "visit")]);

    expect(placed(relance)).toEqual({ steps: ["0:START:-", "1:visit:1", "2:message:2", "3:wait:3", "4:follow:4"], backwards: ["a5"] });
    expect(placed(ring)).toEqual({ steps: ["0:START:-", "1:invite:1", "2:mail:2", "3:note:3"], backwards: ["a4"] });
    expect(placed(mergeThenLoop)).toEqual({ steps: ["0:START:-", "1:invite:1", "2:message:2", "3:mail:3"], backwards: ["a5"] });
    expect(placed(onItself)).toEqual({ steps: ["0:START:-", "1:visit:1"], backwards: ["a2"] });
  });

  it("gives the graph the colour and the icon of each brick, by channel or by role", () => {
    const example = buildSequencePreviewModel({ name: "DAF SaaS France", graph: EXAMPLE });
    const bricks = buildSequencePreviewModel({ name: "All bricks", graph: allBricksGraph });
    const drawn = (model: SequencePreview.Model, id: string) => {
      const step = model.steps.find((candidate) => candidate.id === id);
      return step && [step.family, step.icon];
    };

    expect(drawn(example, "START")).toEqual(["start", "play"]);
    expect(drawn(example, VISIT_ID)).toEqual(["professional_social_network", "professional_social_network"]);
    expect(drawn(example, EMAIL_ID)).toEqual(["email", "mail"]);
    expect(drawn(bricks, "call")).toEqual(["call", "phone"]);
    expect(drawn(bricks, "delay")).toEqual(["wait", "clock"]);
    expect(drawn(bricks, "contact")).toEqual(["condition", "condition"]);
    expect(drawn(bricks, "add")).toEqual(["tool", "audience"]);
    expect(drawn(bricks, "converted")).toEqual(["tool", "goal"]);
    expect(drawn(bricks, "end")).toEqual(["tool", "stop"]);
  });

  it("writes a condition in short on the graph and keeps its delay apart, in days", () => {
    const model = buildSequencePreviewModel({ name: "DAF SaaS France", graph: EXAMPLE });
    const linkTo = (id: string) => model.links.find((link) => link.to === id);

    expect(linkTo(VISIT_ID)).toMatchObject({ short: "", delayDays: null });
    expect(linkTo(MESSAGE_ID)).toMatchObject({ short: "Accepted", delayDays: 7, branch: "yes" });
    expect(linkTo(EMAIL_ID)).toMatchObject({ short: "Not accepted", delayDays: 7, branch: "no" });
    expect(linkShortLabel({ delay: "IF_AFTER_DELAY", condition: "AND_THEN", delayValue: 2 * ONE_DAY_MS })).toBe("");
    expect(linkShortLabel({ delay: "", condition: "" })).toBe("(unfinished)");
    expect(linkShortLabel({ delay: "IF_AFTER_DELAY", condition: "SOMETHING_NEW" })).toBe("IF_AFTER_DELAY/SOMETHING_NEW");
  });

  it("has words short enough for the graph for every exit a sequence can be built with", () => {
    const shortLabels = CREATABLE_ARROW_EXITS.map((exit) => linkShortLabel(exit));

    expect(shortLabels.filter((label) => label.includes("/") || label.length > 18)).toEqual([]);
  });

  it("sums the sequence up with its channels, in the order it reaches them, and its number of messages", () => {
    const graph = graphOf([node("START", "START"), node("mail", "GOOGLE_SEND_EMAIL")], [arrow("a1", "START", "mail")]);
    const onlyTools = graphOf([node("START", "START"), node("end", "LGM_END_CAMPAIGN")], [arrow("a1", "START", "end")]);

    expect(buildSequencePreviewModel({ name: "DAF SaaS France", graph: EXAMPLE }).summary).toBe("Professional social network + Email · 2 messages");
    expect(buildSequencePreviewModel({ name: "DAF SaaS France", graph: EXAMPLE, language: "german" }).summary).toBe("Berufliches soziales Netzwerk + Email · 2 Nachrichten");
    expect(buildSequencePreviewModel({ name: "One email", graph }).summary).toBe("Email · 1 message");
    const emailFirst = graphOf(
      [node("START", "START"), node("mail", "GOOGLE_SEND_EMAIL"), node("visit", "PROFESSIONAL_SOCIAL_NETWORK_VISIT_PROFILE"), node("call", "MANUAL_TASK_CALL")],
      [arrow("a1", "START", "mail"), arrow("a2", "mail", "visit"), arrow("a3", "visit", "call")],
    );
    expect(buildSequencePreviewModel({ name: "Email first", graph: emailFirst }).summary).toBe("Email + Professional social network + Call · 1 message");
    expect(buildSequencePreviewModel({ name: "No channel", graph: onlyTools }).summary).toBe("");
  });
});

describe("findUnshowableContents", () => {
  it("accepts contents the steps can carry", () => {
    expect(findUnshowableContents(EXAMPLE, { [EMAIL_ID]: { subject: "Hi", body: "Hello" }, [MESSAGE_ID]: { body: "Hello" } })).toEqual([]);
    expect(findUnshowableContents(allBricksGraph, { call: { script: "Ask about the budget" }, add: { detail: "Warm leads" } })).toEqual([]);
  });

  it("refuses a content keyed by something else than a step, or that its step cannot carry", () => {
    const problems = findUnshowableContents(EXAMPLE, {
      "not-a-step": { body: "Hello" },
      [INVITE_ID]: { body: "A note on an invitation sent without one" },
      [MESSAGE_ID]: { script: "A script on a message", subject: "A subject on a LinkedIn message" },
      [VISIT_ID]: { body: "A message on a visit" },
    });

    expect(problems.map((problem) => problem.stepId)).toEqual(["not-a-step", INVITE_ID, MESSAGE_ID, MESSAGE_ID, VISIT_ID]);
    expect(problems[0].problem).toContain("is not the id of a step");
    expect(problems[1].problem).toContain("set data.invite to true");
    expect(problems[2].problem).toContain("only a Call step takes a script");
    expect(problems[3].problem).toContain("only an email has a subject");
    expect(problems[4].problem).toContain("carries no message");
  });
});

describe("describeSequencePreview", () => {
  it("tells every step with its exits and the contents drafted", () => {
    const model = buildSequencePreviewModel({
      name: "All bricks",
      graph: allBricksGraph,
      contents: { call: { script: "Ask about the budget" } },
    });

    const text = describeSequencePreview(model);

    expect(text).toContain('Campaign "All bricks" — 8 steps, 1 with a content written.');
    expect(text.split("\n").slice(1, 3)).toEqual(["Start → then: Call", "1. Call → then: Like Post"]);
    expect(text).toContain("\n8. End sequence");
    for (const label of ["Call", "Like Post", "Follow", "Is a contact?", "Add to audience", "Reach goal", "Wait", "End sequence"]) {
      expect(text).toContain(label);
    }
    expect(text).toContain("Is a contact? → yes, already a contact: Add to audience · no, not a contact: Wait");
    expect(text).toContain('script: "Ask about the budget"');
    expect(text).toContain("Wait (Wait 2 days) → then: End sequence");
  });

  it("marks a message step whose content is not drafted yet", () => {
    const text = describeSequencePreview(buildSequencePreviewModel({ name: "DAF SaaS France", graph: EXAMPLE }));

    expect(text).toContain('— 4 steps, 0 with a content written.');
    expect(text).toContain("(no content written yet)");
  });

  it("counts a single step in the singular", () => {
    const graph = graphOf([node("START", "START"), node("visit", "PROFESSIONAL_SOCIAL_NETWORK_VISIT_PROFILE")], [arrow("a1", "START", "visit")]);

    expect(describeSequencePreview(buildSequencePreviewModel({ name: "One", graph }))).toContain('Campaign "One" — 1 step, 0 with a content written.');
  });
});
