/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import { createMcpServer } from "./server";
import { handleMcpRequest } from "./mcpHandler";
import { createStreamLimiter } from "./streamLimiter";

// Le vrai serveur MCP, mais compté : le test porte sur le nombre de constructions par méthode HTTP.
jest.mock("./server", () => {
  const actual = jest.requireActual("./server");
  return { ...actual, createMcpServer: jest.fn(actual.createMcpServer) };
});

const createMcpServerMock = createMcpServer as jest.MockedFunction<typeof createMcpServer>;

describe("handleMcpRequest", () => {
  let httpServer: Server;
  let url: string;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    // Tient lieu d'authentification : la clé de l'appelant, quand le test en présente une.
    app.use((req, _res, next) => {
      const bearer = req.headers.authorization?.replace("Bearer ", "");
      if (bearer) {
        (req as express.Request & { auth?: unknown }).auth = { token: bearer, clientId: "test", scopes: [] };
      }
      next();
    });
    const limiter = createStreamLimiter(2);
    app.post("/mcp", (req, res) => handleMcpRequest(req, res, limiter));
    app.get("/mcp", (req, res) => handleMcpRequest(req, res, limiter));
    app.delete("/mcp", (req, res) => handleMcpRequest(req, res, limiter));
    await new Promise<void>((resolve) => {
      httpServer = app.listen(0, resolve);
    });
    url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/mcp`;
  });

  afterAll(async () => {
    httpServer.closeAllConnections();
    await new Promise((resolve) => httpServer.close(resolve));
  });

  beforeEach(() => {
    createMcpServerMock.mockClear();
  });

  it("ouvre le flux SSE d'un GET sans construire de serveur MCP", async () => {
    const abort = new AbortController();
    const response = await fetch(url, { headers: { accept: "text/event-stream" }, signal: abort.signal });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(createMcpServerMock).not.toHaveBeenCalled();

    abort.abort();
  });

  it("garde les refus du transport sur un GET", async () => {
    const response = await fetch(url, { headers: { accept: "application/json" } });

    expect(response.status).toBe(406);
    expect(createMcpServerMock).not.toHaveBeenCalled();
  });

  it("répond à un DELETE sans construire de serveur MCP", async () => {
    const response = await fetch(url, { method: "DELETE" });

    expect(response.status).toBe(200);
    expect(createMcpServerMock).not.toHaveBeenCalled();
  });

  it("construit un serveur MCP par POST et répond à initialize", async () => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      }),
    });
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain('"name":"lgm"');
    expect(createMcpServerMock).toHaveBeenCalledTimes(1);
  });

  it("refuse en 405 le flux de trop d'une même clé, et le rouvre quand une place se libère", async () => {
    const openStream = async (key: string) => {
      const abort = new AbortController();
      const response = await fetch(url, {
        headers: { accept: "text/event-stream", authorization: `Bearer ${key}` },
        signal: abort.signal,
      });
      return { response, abort };
    };

    const first = await openStream("cle-a");
    const second = await openStream("cle-a");
    const third = await openStream("cle-a");
    const other = await openStream("cle-b");

    expect(first.response.status).toBe(200);
    expect(second.response.status).toBe(200);
    expect(third.response.status).toBe(405);
    expect(third.response.headers.get("allow")).toBe("POST, DELETE");
    expect(other.response.status).toBe(200);

    first.abort.abort();
    let reopened = await openStream("cle-a");
    for (let attempt = 0; reopened.response.status !== 200 && attempt < 20; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      reopened = await openStream("cle-a");
    }
    expect(reopened.response.status).toBe(200);

    second.abort.abort();
    other.abort.abort();
    reopened.abort.abort();
  });

  it("laisse passer les POST d'une clé au plafond", async () => {
    const aborts: AbortController[] = [];
    for (let i = 0; i < 2; i++) {
      const abort = new AbortController();
      aborts.push(abort);
      await fetch(url, { headers: { accept: "text/event-stream", authorization: "Bearer cle-c" }, signal: abort.signal });
    }

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer cle-c",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    expect(response.status).toBe(200);
    for (const abort of aborts) {
      abort.abort();
    }
  });

});
