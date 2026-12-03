/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import type { IncomingMessage } from "node:http";

import { accountFingerprint, clientIp } from "./clientIdentity";

const request = (headers: Record<string, string | string[]>, remoteAddress?: string): IncomingMessage => {
  return { headers, socket: { remoteAddress } } as unknown as IncomingMessage;
};

describe("clientIp", () => {
  it("prend X-Real-IP, l'adresse que l'ingress journalise", () => {
    expect(clientIp(request({ "x-real-ip": "203.0.113.7", "x-forwarded-for": "198.51.100.1" }, "10.0.0.1"))).toBe("203.0.113.7");
  });

  it("retombe sur la première adresse de X-Forwarded-For", () => {
    expect(clientIp(request({ "x-forwarded-for": "198.51.100.1, 10.0.0.2" }, "10.0.0.1"))).toBe("198.51.100.1");
  });

  it("retombe sur l'adresse du pair sans en-tête", () => {
    expect(clientIp(request({}, "10.0.0.1"))).toBe("10.0.0.1");
  });
});

describe("accountFingerprint", () => {
  it("est stable, court, et ne contient pas la clé", () => {
    const fingerprint = accountFingerprint("lgmc_secret-de-test");

    expect(fingerprint).toBe(accountFingerprint("lgmc_secret-de-test"));
    expect(fingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(fingerprint).not.toBe(accountFingerprint("lgmc_autre-secret"));
  });
});
