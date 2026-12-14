/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import type { NextFunction, Request, Response } from "express";
import { asyncHandler, errorMiddleware } from "./asyncHandler";

const fakeRequest = { method: "GET", path: "/authorize/callback" } as Request;

const fakeResponse = (headersSent = false) => {
    const response = { headersSent, status: jest.fn(), json: jest.fn() };
    response.status.mockReturnValue(response);
    return response;
};

describe("asyncHandler", () => {
    it("hands a rejection of the handler to next instead of leaving it unhandled", async () => {
        const failure = new TypeError("Cannot read properties of undefined (reading 'split')");
        const next = jest.fn();

        asyncHandler(async () => {
            throw failure;
        })(fakeRequest, fakeResponse() as unknown as Response, next as NextFunction);
        await new Promise((resolve) => setImmediate(resolve));

        expect(next).toHaveBeenCalledWith(failure);
    });

    it("does not call next when the handler resolves", async () => {
        const next = jest.fn();

        asyncHandler(async () => undefined)(fakeRequest, fakeResponse() as unknown as Response, next as NextFunction);
        await new Promise((resolve) => setImmediate(resolve));

        expect(next).not.toHaveBeenCalled();
    });
});

describe("errorMiddleware", () => {
    it("answers 500 server_error", () => {
        const response = fakeResponse();
        const next = jest.fn();

        errorMiddleware(new Error("boom"), fakeRequest, response as unknown as Response, next as NextFunction);

        expect(response.status).toHaveBeenCalledWith(500);
        expect(response.json).toHaveBeenCalledWith({ error: "server_error" });
        expect(next).not.toHaveBeenCalled();
    });

    it("keeps the 4xx status of a client error raised by the body parsers", () => {
        const malformedJson = Object.assign(new SyntaxError("Unexpected token"), { expose: true, status: 400 });
        const tooLarge = Object.assign(new Error("request entity too large"), { expose: true, status: 413 });

        for (const [failure, status] of [[malformedJson, 400], [tooLarge, 413]] as const) {
            const response = fakeResponse();
            errorMiddleware(failure, fakeRequest, response as unknown as Response, jest.fn() as NextFunction);

            expect(response.status).toHaveBeenCalledWith(status);
            expect(response.json).toHaveBeenCalledWith({ error: "invalid_request" });
        }
    });

    it("answers 500 for an error that carries a status without being exposed (outbound call)", () => {
        const upstream = Object.assign(new Error("Request failed with status code 404"), { status: 404 });
        const response = fakeResponse();

        errorMiddleware(upstream, fakeRequest, response as unknown as Response, jest.fn() as NextFunction);

        expect(response.status).toHaveBeenCalledWith(500);
        expect(response.json).toHaveBeenCalledWith({ error: "server_error" });
    });

    it("delegates to Express when the response has already started", () => {
        const failure = new Error("boom");
        const response = fakeResponse(true);
        const next = jest.fn();

        errorMiddleware(failure, fakeRequest, response as unknown as Response, next as NextFunction);

        expect(response.status).not.toHaveBeenCalled();
        expect(next).toHaveBeenCalledWith(failure);
    });
});
