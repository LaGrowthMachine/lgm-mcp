/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import { createStreamLimiter, DEFAULT_MAX_STREAMS_PER_KEY, maxStreamsPerKeyFromEnv } from "./streamLimiter";

describe("createStreamLimiter", () => {
  it("refuse au-delà du plafond, clé par clé", () => {
    const limiter = createStreamLimiter(2);

    expect(limiter.acquire("a")).toBe(true);
    expect(limiter.acquire("a")).toBe(true);
    expect(limiter.acquire("a")).toBe(false);
    expect(limiter.acquire("b")).toBe(true);
    expect(limiter.count("a")).toBe(2);
  });

  it("rouvre une place quand un flux est rendu", () => {
    const limiter = createStreamLimiter(1);

    expect(limiter.acquire("a")).toBe(true);
    limiter.release("a");

    expect(limiter.count("a")).toBe(0);
    expect(limiter.acquire("a")).toBe(true);
  });

  it("ne plafonne rien à 0", () => {
    const limiter = createStreamLimiter(0);

    for (let i = 0; i < 100; i++) {
      expect(limiter.acquire("a")).toBe(true);
    }
  });
});

describe("maxStreamsPerKeyFromEnv", () => {
  it("lit un entier positif ou nul, sinon le défaut", () => {
    expect(maxStreamsPerKeyFromEnv("50")).toBe(50);
    expect(maxStreamsPerKeyFromEnv("0")).toBe(0);
    expect(maxStreamsPerKeyFromEnv(undefined)).toBe(DEFAULT_MAX_STREAMS_PER_KEY);
    expect(maxStreamsPerKeyFromEnv("abc")).toBe(DEFAULT_MAX_STREAMS_PER_KEY);
    expect(maxStreamsPerKeyFromEnv("-3")).toBe(DEFAULT_MAX_STREAMS_PER_KEY);
  });
});
