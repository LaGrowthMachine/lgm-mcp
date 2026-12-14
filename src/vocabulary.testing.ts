/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */

// Every key and string of an answer, to look for the identifiers that still name the network.
export const keysAndValues = (value: unknown): string[] => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(keysAndValues);
  if (value && typeof value === "object") return Object.entries(value).flatMap(([key, item]) => [key, ...keysAndValues(item)]);
  return [];
};

// camelCase, lower_snake or UPPER_SNAKE: a capitalized word ("LinkedIn" as a company name) is data.
export const IDENTIFIER = /^[a-z][A-Za-z0-9_]*$|^[A-Z0-9_-]+$/;
