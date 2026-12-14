/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */

// Compte les flux SSE ouverts par clé, dans ce processus, et refuse d'en ouvrir au-delà d'un
// plafond. Un client normal tient un flux par session, quelques-uns au plus ; un client qui
// accumule les sessions sans les fermer en tient des centaines, et rien d'autre ne le borne.
//
// Le compte est local au processus : avec N pods derrière le service, une clé peut tenir jusqu'à
// N fois le plafond.
export interface StreamLimiter {
  // Réserve un flux pour la clé. Faux si elle est déjà au plafond : rien n'est alors réservé.
  acquire: (key: string) => boolean;
  // Rend un flux réservé par `acquire`.
  release: (key: string) => void;
  // Flux actuellement ouverts pour la clé.
  count: (key: string) => number;
}

export const DEFAULT_MAX_STREAMS_PER_KEY = 20;

// Plafond lu dans MCP_MAX_STREAMS_PER_KEY. 0 désactive le plafond ; une valeur absente ou
// illisible donne le défaut.
export const maxStreamsPerKeyFromEnv = (value: string | undefined): number => {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_MAX_STREAMS_PER_KEY;
};

export const createStreamLimiter = (maxPerKey: number): StreamLimiter => {
  const open = new Map<string, number>();

  return {
    acquire: (key) => {
      const current = open.get(key) ?? 0;
      if (maxPerKey > 0 && current >= maxPerKey) {
        return false;
      }
      open.set(key, current + 1);
      return true;
    },
    release: (key) => {
      const current = open.get(key) ?? 0;
      if (current <= 1) {
        open.delete(key);
      } else {
        open.set(key, current - 1);
      }
    },
    count: (key) => open.get(key) ?? 0,
  };
};
