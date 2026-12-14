/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */

// The recap of a sequence shown before it is saved: built by the server (sequencePreviewModel.ts) and drawn by the
// widget (widget.browser.ts), which runs in the host's iframe and cannot import modules, hence these global types.
declare namespace SequencePreview {
  type Language = "english" | "french" | "spanish" | "german" | "italian" | "portuguese";
  type StepKind = "start" | "action" | "split" | "wait" | "end";
  type ContentKind = "message" | "email" | "note" | "script";
  // The colour of a brick: its channel, or what it does in the sequence.
  type StepFamily = "start" | "professional_social_network" | "email" | "x" | "call" | "wait" | "condition" | "tool";
  type StepIcon = "play" | "professional_social_network" | "mail" | "x" | "phone" | "clock" | "condition" | "audience" | "goal" | "stop" | "tool";

  // The words of the widget's frame, in the language of the conversation, like the sentences of a step's detail (its
  // settings, its exits in full). The brick names and the conditions written on the graph stay in English.
  interface Labels {
    title: string;
    section: string;
    hint: string;
    // Written before the subject of an email, with its punctuation.
    subject: string;
    next: string;
    noContent: string;
    changeStep: string;
    editing: string;
    changeFailed: string;
    // The message the widget puts in the conversation when the user asks to change a step; {number}, {step} and
    // {campaign} are replaced.
    changeRequest: string;
    // Under the graph: the user saves by answering in the conversation, the widget sends nothing in their name for that.
    saveHint: string;
    messagesOne: string;
    // {count} is replaced.
    messagesMany: string;
    // A delay on a link, in short; {days} is replaced.
    delayDays: string;
    // The professional social network channel, in the summary of a sequence.
    professionalSocialNetwork: string;
  }

  interface StepContent {
    subject?: string;
    body?: string;
    script?: string;
  }

  interface Step {
    id: string;
    type: string;
    label: string;
    // The number the text recap gives the step: several bricks can carry the same name. Start has none.
    number: number | null;
    // The time a Wait brick holds the lead, in days.
    waitDays: number | null;
    kind: StepKind;
    family: StepFamily;
    icon: StepIcon;
    contentKind: ContentKind | null;
    content: StepContent | null;
    // What the step is for in this sequence, in one sentence; null next to a content, which is what the user checks.
    explanation: string | null;
    // One sentence per setting, in the language of the conversation.
    settings: string[];
    column: number;
    row: number;
  }

  interface Link {
    id: string;
    from: string;
    to: string;
    // The condition and its delay in full, in the language the model is built in: the conversation's for the graph, whose
    // detail of a step tells them, English for the text recap.
    label: string;
    // The condition in two or three words, written on the graph, in English.
    short: string;
    delayDays: number | null;
    branch: "yes" | "no" | null;
  }

  interface Model {
    name: string;
    language: Language;
    labels: Labels;
    // The channels of the sequence and its number of messages, under the name of the campaign.
    summary: string;
    steps: Step[];
    links: Link[];
  }
}
