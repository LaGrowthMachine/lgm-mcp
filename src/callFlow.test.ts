/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import axios from "axios";
import { callFlow, McpFlowError } from "./callFlow";
import { requestContext } from "./requestContext";

jest.mock("axios");
const mockedAxios = axios as unknown as jest.Mock;

const okResponse = { status: 200, data: { ok: true }, headers: {} };

const runInContext = (fn: () => Promise<unknown>): Promise<unknown> =>
    requestContext.run({ apiUrl: "https://apiv2.lagrowthmachine.com" }, fn);

describe("callFlow — X-LGM-Workspace header (Model 2)", () => {
    beforeEach(() => {
        mockedAxios.mockReset();
        mockedAxios.mockResolvedValue(okResponse);
    });

    const lastConfig = (): { headers: Record<string, string>; url: string; data?: unknown } => mockedAxios.mock.calls[0][0];

    it("sets X-LGM-Workspace from the request context when a workspace is targeted", async () => {
        await requestContext.run({ apiUrl: "https://apiv2.lagrowthmachine.com", workspaceId: "ws_123" }, async () => {
            await callFlow("lgmc_secret", "/campaigns");
        });

        expect(lastConfig().headers["X-LGM-Workspace"]).toBe("ws_123");
        expect(lastConfig().headers.Authorization).toBe("Bearer lgmc_secret");
    });

    it("omits X-LGM-Workspace entirely when no workspace is targeted (the common case)", async () => {
        await requestContext.run({ apiUrl: "https://apiv2.lagrowthmachine.com" }, async () => {
            await callFlow("lgmc_secret", "/campaigns");
        });

        expect(lastConfig().headers["X-LGM-Workspace"]).toBeUndefined();
    });

    it("never leaks a stray workspaceId param into the query string", async () => {
        await requestContext.run({ apiUrl: "https://apiv2.lagrowthmachine.com", workspaceId: "ws_123" }, async () => {
            await callFlow("lgmc_secret", "/campaigns", { status: "RUNNING", workspaceId: "ws_should_not_leak" });
        });

        const url = new URL(lastConfig().url);
        expect(url.searchParams.get("status")).toBe("RUNNING");
        expect(url.searchParams.get("workspaceId")).toBeNull();
    });

    it("strips workspaceId from a POST body as well", async () => {
        await requestContext.run({ apiUrl: "https://apiv2.lagrowthmachine.com", workspaceId: "ws_123" }, async () => {
            await callFlow("lgmc_secret", "/audiences", { audience: "Leads", workspaceId: "ws_should_not_leak" }, { method: "POST" });
        });

        expect(lastConfig().data).toEqual({ audience: "Leads" });
        expect(lastConfig().headers["X-LGM-Workspace"]).toBe("ws_123");
    });
});

describe("callFlow — surfacing the server's real error message", () => {
    beforeEach(() => {
        mockedAxios.mockReset();
    });

    it("surfaces the API error body on a 500 instead of the generic 'unavailable' message, and does not retry", async () => {
        mockedAxios.mockResolvedValue({
            status: 500,
            data: { error: "This feature requires the Ultimate plan. Please contact your Client Partner or support to activate it." },
            headers: {},
        });

        const error = await runInContext(() => callFlow("lgmc_secret", "/mcp/bigquery/query", {}, { method: "POST" })).catch((e) => e);
        expect(error).toBeInstanceOf(McpFlowError);
        expect(error).toMatchObject({
            statusCode: 500,
            message: "This feature requires the Ultimate plan. Please contact your Client Partner or support to activate it.",
        });
        // A structured application error is not transient — no retry should be attempted.
        expect(mockedAxios).toHaveBeenCalledTimes(1);
    });

    it("still retries and reports 'unavailable' when a 5xx has no structured error body", async () => {
        mockedAxios.mockResolvedValue({ status: 503, data: "<html>gateway</html>", headers: {} });

        await expect(runInContext(() => callFlow("lgmc_secret", "/campaigns"))).rejects.toMatchObject({
            statusCode: 503,
            message: "LGM API unavailable. Please try again later.",
        });
        // Initial call + MAX_RETRIES (2) retries.
        expect(mockedAxios).toHaveBeenCalledTimes(3);
    });

    it("keeps the caller's timeout on a 5xx retry instead of falling back to the 10s default", async () => {
        mockedAxios
            .mockResolvedValueOnce({ status: 502, data: "<html>gateway</html>", headers: {} })
            .mockResolvedValueOnce(okResponse);

        await runInContext(() => callFlow("lgmc_secret", "/campaigns/c1/status", { status: "PAUSED" }, { method: "POST", timeout: 120_000 }));

        expect(mockedAxios).toHaveBeenCalledTimes(2);
        expect(mockedAxios.mock.calls[1][0]).toMatchObject({ method: "POST", timeout: 120_000, data: { status: "PAUSED" } });
    });

    it("surfaces the API message on a 404 (e.g. workspace not provisioned) instead of the generic text", async () => {
        mockedAxios.mockResolvedValue({
            status: 404,
            data: { error: "This workspace is not provisioned for BigQuery MCP." },
            headers: {},
        });

        await expect(runInContext(() => callFlow("lgmc_secret", "/mcp/bigquery/query", {}, { method: "POST" }))).rejects.toMatchObject({
            statusCode: 404,
            message: "This workspace is not provisioned for BigQuery MCP.",
        });
    });

    it("surfaces the API message on a genuine 403 instead of the hardcoded fallback", async () => {
        mockedAxios.mockResolvedValue({ status: 403, data: { error: "Your workspace membership was revoked." }, headers: {} });

        await expect(runInContext(() => callFlow("lgmc_secret", "/campaigns"))).rejects.toMatchObject({
            statusCode: 403,
            message: "Your workspace membership was revoked.",
        });
    });

    it("falls back to a sane default when the error body carries no message", async () => {
        mockedAxios.mockResolvedValue({ status: 403, data: {}, headers: {} });

        await expect(runInContext(() => callFlow("lgmc_secret", "/campaigns"))).rejects.toMatchObject({
            statusCode: 403,
            message: "This feature is not available on your account.",
        });
    });
});

describe("callFlow — structured refusal reasons", () => {
    beforeEach(() => {
        mockedAxios.mockReset();
    });

    it("keeps the `errors` reasons of a refusal next to its message, with their details", async () => {
        mockedAxios.mockResolvedValue({
            status: 400,
            data: {
                error: "The campaign cannot be launched yet: …",
                errors: [
                    { code: "STEPS_WITHOUT_CONTENT", message: "Some steps have no content yet", stepIds: ["step-2"] },
                    { code: 42, message: "not a reason" },
                ],
            },
            headers: {},
        });

        await expect(runInContext(() => callFlow("lgmc_secret", "/campaigns/abc/launch", {}, { method: "POST" }))).rejects.toMatchObject({
            statusCode: 400,
            message: "The campaign cannot be launched yet: …",
            details: [{ code: "STEPS_WITHOUT_CONTENT", message: "Some steps have no content yet", stepIds: ["step-2"] }],
        });
    });

    it("applies the same upsell neutralization to each reason, ignoring user-chosen names in quotes", async () => {
        mockedAxios.mockResolvedValue({
            status: 400,
            data: {
                error: "Refused",
                errors: [
                    { code: "PLAN", message: "Please upgrade your plan" },
                    { code: "NAMED", message: 'The identity "Trial Subscription" is not connected' },
                ],
            },
            headers: {},
        });

        await expect(runInContext(() => callFlow("lgmc_secret", "/campaigns/abc/launch", {}, { method: "POST" }))).rejects.toMatchObject({
            details: [
                { code: "PLAN", message: "This feature is not available on your account." },
                { code: "NAMED", message: 'The identity "Trial Subscription" is not connected' },
            ],
        });
    });

    it("keeps a refusal about an unsubscribed lead as is, while still neutralizing a subscription pitch", async () => {
        const unsubscribed =
            "This lead is unsubscribed: La Growth Machine no longer sends them any message.";
        mockedAxios.mockResolvedValue({ status: 400, data: { error: unsubscribed, code: "LEAD_UNSUBSCRIBED" }, headers: {} });

        await expect(runInContext(() => callFlow("lgmc_secret", "/inbox/email", {}, { method: "POST" }))).rejects.toMatchObject({
            statusCode: 400,
            message: unsubscribed,
            details: [{ code: "LEAD_UNSUBSCRIBED", message: unsubscribed }],
        });

        mockedAxios.mockResolvedValue({ status: 400, data: { error: "Please subscribe to use this feature" }, headers: {} });

        await expect(runInContext(() => callFlow("lgmc_secret", "/inbox/email", {}, { method: "POST" }))).rejects.toMatchObject({
            message: "This feature is not available on your account.",
        });
    });

    it("keeps a refusal about a lead whose company is in the company blacklist as is", async () => {
        const blacklisted =
            "This lead's company is blacklisted: La Growth Machine sends them no message. " +
            "Remove the company from your company blacklist to write to them.";
        mockedAxios.mockResolvedValue({ status: 400, data: { error: blacklisted, code: "LEAD_COMPANY_BLACKLISTED" }, headers: {} });

        await expect(runInContext(() => callFlow("lgmc_secret", "/inbox/email", {}, { method: "POST" }))).rejects.toMatchObject({
            statusCode: 400,
            message: blacklisted,
            details: [{ code: "LEAD_COMPANY_BLACKLISTED", message: blacklisted }],
        });
    });

    it("has no reasons when the API sends none", async () => {
        mockedAxios.mockResolvedValue({ status: 404, data: { error: "Campaign not found" }, headers: {} });

        await expect(runInContext(() => callFlow("lgmc_secret", "/campaigns/abc"))).rejects.toMatchObject({ statusCode: 404, details: [] });
    });
  it.each([409, 422, 413])("reports an unhandled %i as an error, not a success", async (status) => {
    mockedAxios.mockResolvedValue({ status, data: { error: "Refused" }, headers: {} });
    await expect(runInContext(() => callFlow("lgmc_secret", "/campaigns/abc"))).rejects.toMatchObject({ statusCode: status, message: "Refused" });
  });

  it("gives a clear message for an unhandled status with an empty body", async () => {
    mockedAxios.mockResolvedValue({ status: 413, data: "", headers: {} });
    await expect(runInContext(() => callFlow("lgmc_secret", "/campaigns/abc"))).rejects.toMatchObject({ statusCode: 413, message: "LGM could not complete this request." });
  });
});

describe("callFlow — 409 conflict", () => {
    beforeEach(() => {
        mockedAxios.mockReset();
    });

    it("maps a 409 to a McpFlowError carrying the API message instead of returning the body as a result", async () => {
        mockedAxios.mockResolvedValue({
            status: 409,
            data: { error: "The campaign sequence was modified since it was read", campaignId: "64f0c2a1b3d4e5f6a7b8c9d0" },
            headers: {},
        });

        await expect(runInContext(() => callFlow("lgmc_secret", "/campaigns/64f0c2a1b3d4e5f6a7b8c9d0/sequence", { x: 1 }, { method: "PUT" }))).rejects.toMatchObject({
            name: "McpFlowError",
            statusCode: 409,
            message: "The campaign sequence was modified since it was read",
            details: [],
        });
        expect(mockedAxios).toHaveBeenCalledTimes(1);
    });
});

describe("callFlow — refusal with a single code at the root of the body", () => {
    beforeEach(() => {
        mockedAxios.mockReset();
    });

    it("turns { error, code, ...data } into one reason carrying its data", async () => {
        mockedAxios.mockResolvedValue({
            status: 400,
            data: {
                error: "Unknown variable: company. Allowed variables: firstname, companyName.",
                code: "UNKNOWN_VARIABLE",
                unknownVariables: ["company"],
                allowedVariables: ["firstname", "companyName"],
            },
            headers: {},
        });

        await expect(runInContext(() => callFlow("lgmc_secret", "/campaigns/x/messages/y", { newHtml: "<p/>" }, { method: "POST" }))).rejects.toMatchObject({
            statusCode: 400,
            message: "Unknown variable: company. Allowed variables: firstname, companyName.",
            details: [
                {
                    code: "UNKNOWN_VARIABLE",
                    message: "Unknown variable: company. Allowed variables: firstname, companyName.",
                    unknownVariables: ["company"],
                    allowedVariables: ["firstname", "companyName"],
                },
            ],
        });
    });

    it("keeps a body without code reason-less", async () => {
        mockedAxios.mockResolvedValue({ status: 400, data: { error: "Invalid message content." }, headers: {} });

        await expect(runInContext(() => callFlow("lgmc_secret", "/campaigns/x/messages/y", { newHtml: "<p/>" }, { method: "POST" }))).rejects.toMatchObject({
            statusCode: 400,
            details: [],
        });
    });
});

describe("callFlow — the API's vocabulary stays behind it", () => {
    beforeEach(() => {
        mockedAxios.mockReset();
    });

    const sent = (): { method: string; url: URL; data?: unknown } => {
        const [config] = mockedAxios.mock.calls[0];
        return { method: config.method, url: new URL(config.url), data: config.data };
    };

    it("sends the route, the query and the body in the API's words", async () => {
        mockedAxios.mockResolvedValue(okResponse);

        await runInContext(() => callFlow("lgmc_secret", "/leads/search", { professionalSocialNetworkUrl: "https://www.linkedin.com/in/jane", type: "PROFESSIONAL_SOCIAL_NETWORK_ENRICH" }));
        await runInContext(() =>
            callFlow("lgmc_secret", "/inbox/professional_social_network", { professionalSocialNetworkUrl: "https://www.linkedin.com/in/jane", message: "Hi" }, { method: "POST" }),
        );

        expect(Object.fromEntries(sent().url.searchParams)).toEqual({ linkedinUrl: "https://www.linkedin.com/in/jane", type: "LINKEDIN_ENRICH" });
        const [, [post]] = mockedAxios.mock.calls;
        expect(new URL(post.url).pathname).toBe("/flow/inbox/linkedin");
        expect(post.data).toEqual({ linkedinUrl: "https://www.linkedin.com/in/jane", message: "Hi" });
    });

    it("returns the answer in the MCP's words", async () => {
        mockedAxios.mockResolvedValue({
            status: 200,
            data: { identities: [{ id: "i1", linkedinConnected: true, linkedinAccountType: "premium" }], channels: ["LINKEDIN", "EMAIL"] },
            headers: {},
        });

        await expect(runInContext(() => callFlow("lgmc_secret", "/identities"))).resolves.toEqual({
            identities: [{ id: "i1", professionalSocialNetworkConnected: true, professionalSocialNetworkAccountType: "premium" }],
            channels: ["PROFESSIONAL_SOCIAL_NETWORK", "EMAIL"],
        });
    });

    it("translates the code of a refusal and keeps its message as the API wrote it", async () => {
        mockedAxios.mockResolvedValue({
            status: 400,
            data: {
                error: "The campaign cannot be launched yet",
                errors: [{ code: "IDENTITY_NOT_CONNECTED_TO_LINKEDIN", message: "Its identity is not connected to LinkedIn", stepIds: ["s1"] }],
            },
            headers: {},
        });

        await expect(runInContext(() => callFlow("lgmc_secret", "/campaigns/x/launch", {}, { method: "POST" }))).rejects.toMatchObject({
            message: "The campaign cannot be launched yet",
            details: [{ code: "IDENTITY_NOT_CONNECTED_TO_PROFESSIONAL_SOCIAL_NETWORK", message: "Its identity is not connected to LinkedIn", stepIds: ["s1"] }],
        });
    });
});
