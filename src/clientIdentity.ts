/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";

const firstValue = (header: string | string[] | undefined): string | undefined => {
  const value = Array.isArray(header) ? header[0] : header;
  return value?.split(",")[0]?.trim() || undefined;
};

// Adresse du client telle que l'ingress la connaît. ingress-nginx pose X-Real-IP avec l'adresse
// qu'il écrit lui-même dans son access log (`remote_addr`) : les deux journaux se recoupent sur
// cette valeur. À défaut (accès direct au pod, sondes), l'adresse du pair.
export const clientIp = (req: IncomingMessage): string => {
  return (
    firstValue(req.headers["x-real-ip"]) ||
    firstValue(req.headers["x-forwarded-for"]) ||
    req.socket.remoteAddress ||
    ""
  );
};

// Identifiant stable de l'appelant, à journaliser à la place de sa clé : empreinte tronquée du
// secret présenté (secret par-connecteur `lgmc_` ou clé brute legacy). Deux requêtes du même
// connecteur donnent la même valeur ; la clé ne s'en déduit pas.
export const accountFingerprint = (apiKey: string): string => {
  return createHash("sha256").update(apiKey).digest("hex").slice(0, 12);
};
