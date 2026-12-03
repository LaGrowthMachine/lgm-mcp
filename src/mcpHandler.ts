/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import type express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { createMcpServer } from "./server";

// Traite une requête du point d'entrée MCP, sans session : un transport par requête.
//
// Le transport répond seul à GET (flux SSE tenu ouvert tant que le client reste) et à DELETE. Le
// McpServer, lui, ne sert qu'à un POST : c'est lui qui porte les outils et traite le JSON-RPC. Il
// pèse plusieurs Mo, et sans session rien ne peut écrire dans le flux d'un GET : le construire pour
// un GET immobilisait cette mémoire pour chaque client connecté, jusqu'à épuiser le tas.
export const handleMcpRequest = async (req: express.Request, res: express.Response): Promise<void> => {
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
