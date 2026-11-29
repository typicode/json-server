import { test } from "node:test";
import assert from "node:assert/strict";

import type { ValidationError } from "./json_types.ts";
import { validateBody } from "./validate.ts";

const schema = new Map([
  ["title", "string"],
  ["draft", "boolean"],
  ["tags", "array"],
] as const);

const createCases: { name: string; body: unknown; errors: ValidationError[] }[] = [
  {
    name: "valid body without id",
    body: { title: "Hello", draft: true, tags: ["a"] },
    errors: [],
  },
  {
    name: "id is not allowed",
    body: { id: 999, title: "Hello", draft: true, tags: ["a"] },
    errors: [{ field: "id", message: "is assigned by the server, leave it out" }],
  },
  {
    name: "body is not an object",
    body: [],
    errors: [{ message: "body must be a JSON object" }],
  },
  {
    name: "unknown property",
    body: { title: "Hello", draft: true, tags: [], extra: true },
    errors: [{ field: "extra", message: "unknown property, use title, draft or tags" }],
  },
  {
    name: "missing property is allowed",
    body: { title: "Hello", tags: [] },
    errors: [],
  },
  {
    name: "invalid property type",
    body: { title: "Hello", draft: "true", tags: [] },
    errors: [{ field: "draft", message: "must be a boolean" }],
  },
];

for (const { name, body, errors } of createCases) {
  test(name, () => {
    assert.deepEqual(validateBody(body, schema, "create"), errors);
  });
}

const replaceCases: { name: string; body: unknown; errors: ValidationError[] }[] = [
  {
    name: "valid replace body",
    body: { id: 1, title: "Hello", draft: true, tags: ["a"] },
    errors: [],
  },
  {
    name: "replace without id is allowed",
    body: { title: "Hello", draft: true, tags: ["a"] },
    errors: [],
  },
  {
    name: "replace id must be a positive integer",
    body: { id: 0, title: "Hello", draft: true, tags: ["a"] },
    errors: [{ field: "id", message: "must be a positive integer" }],
  },
  {
    name: "replace unknown property",
    body: { id: 1, title: "Hello", draft: true, tags: [], extra: true },
    errors: [{ field: "extra", message: "unknown property, use title, draft or tags" }],
  },
  {
    name: "replace missing property is allowed",
    body: { id: 1, title: "Hello", tags: [] },
    errors: [],
  },
];

for (const { name, body, errors } of replaceCases) {
  test(name, () => {
    assert.deepEqual(validateBody(body, schema, "replace"), errors);
  });
}

const patchCases: { name: string; body: unknown; errors: ValidationError[] }[] = [
  {
    name: "valid patch with one field",
    body: { title: "Hello" },
    errors: [],
  },
  {
    name: "valid empty patch",
    body: {},
    errors: [],
  },
  {
    name: "patch may include id",
    body: { id: 1, title: "Hello" },
    errors: [],
  },
  {
    name: "patch id must be a positive integer",
    body: { id: 0 },
    errors: [{ field: "id", message: "must be a positive integer" }],
  },
  {
    name: "patch unknown property",
    body: { extra: true },
    errors: [{ field: "extra", message: "unknown property, use title, draft or tags" }],
  },
  {
    name: "patch invalid property type",
    body: { draft: "true" },
    errors: [{ field: "draft", message: "must be a boolean" }],
  },
];

for (const { name, body, errors } of patchCases) {
  test(name, () => {
    assert.deepEqual(validateBody(body, schema, "patch"), errors);
  });
}

test("unknown property on a resource without properties names none", () => {
  assert.deepEqual(validateBody({ extra: true }, new Map(), "create"), [
    { field: "extra", message: "unknown property" },
  ]);
});
