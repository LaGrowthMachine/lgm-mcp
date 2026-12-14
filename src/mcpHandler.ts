/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import type express from "express";
import type { IncomingMessage } from "node:http";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { accountFingerprint } from "./clientIdentity";
import { logger } from "./logger";
import { createMcpServer } from "./server";
import { createStreamLimiter, maxStreamsPerKeyFromEnv, type StreamLimiter } from "./streamLimiter";

const defaultStreamLimiter = createStreamLimiter(maxStreamsPerKeyFromEnv(process.env.MCP_MAX_STREAMS_PER_KEY));

// Réserve un flux SSE pour l'appelant d'un GET. Faux si sa clé est au plafond : la réponse est
// alors déjà partie. Sans clé (appel hors authentification), rien n'est compté.
//
// Le refus est un 405, pas un 429 : c'est la réponse que le protocole prévoit pour un serveur qui
// n'offre pas de flux sur GET. Un client la prend pour telle, continue en POST et ne retente pas ;
// tout autre statut est pour lui une erreur de flux, qu'il retente.
const reserveStream = (req: express.Request, res: express.Response, limiter: StreamLimiter): boolean => {
  const token = (req as IncomingMessage & { auth?: AuthInfo }).auth?.token;
  if (!token) {
    return true;
  }

  const key = accountFingerprint(token);
  if (!limiter.acquire(key)) {
    logger.warn("[MCP] GET refused: too many open streams for this key", {
      kind: "mcp-stream-limit",
      openStreams: limiter.count(key),
    });
    res
      .status(405)
      .set("Allow", "POST, DELETE")
      .json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Too many open SSE streams for this key. Requests over POST still work." },
        id: null,
      });
    return false;
  }

  res.on("close", () => {
    limiter.release(key);
  });
  return true;
};

// Traite une requête du point d'entrée MCP, sans session : un transport par requête.
//
// Le transport répond seul à GET (flux SSE tenu ouvert tant que le client reste) et à DELETE. Le
// McpServer, lui, ne sert qu'à un POST : c'est lui qui porte les outils et traite le JSON-RPC. Il
// pèse plusieurs Mo, et sans session rien ne peut écrire dans le flux d'un GET : le construire pour
// un GET immobilisait cette mémoire pour chaque client connecté, jusqu'à épuiser le tas.
export const handleMcpRequest = async (
  req: express.Request,
  res: express.Response,
  streamLimiter: StreamLimiter = defaultStreamLimiter,
): Promise<void> => {
  if (req.method === "GET" && !reserveStream(req, res, streamLimiter)) {
    return;
  }

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  const server = req.method === "POST" ? createMcpServer() : undefined;

  // Réponse partie ou client parti : plus rien ne doit retenir les objets de cette requête.
  // Fermer le serveur ferme aussi son transport.
  res.on("close", () => {
    if (server) {
      void server.close();
    } else {
      void transport.close();
    }
  });

  if (server) {
    await server.connect(transport);
  }

  await transport.handleRequest(req, res, req.body);
};
