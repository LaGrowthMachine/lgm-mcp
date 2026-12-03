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
    app.post("/mcp", handleMcpRequest);
    app.get("/mcp", handleMcpRequest);
    app.delete("/mcp", handleMcpRequest);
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
});
