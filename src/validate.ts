import {
  isPlainObject,
  isPositiveInteger,
  listOf,
  valueType,
  type ValidationError,
} from "./json_types.ts";
import type { ResourceSchema } from "./schema.ts";

export type WriteMode = "create" | "replace" | "patch";

/**
 * Checks a write body against the resource's schema: a JSON object, known properties of
 * the right type. `id` is refused on create, optional otherwise (the store checks it
 * matches the target).
 */
export function validateBody(
  body: unknown,
  schema: ResourceSchema,
  mode: WriteMode,
): ValidationError[] {
  if (!isPlainObject(body)) return [{ message: "body must be a JSON object" }];

  const errors: ValidationError[] = [];
  // The properties a body can write, named in the message for one it cannot.
  const known = [...schema.keys()];
  const unknown = known.length > 0 ? `unknown property, use ${listOf(known)}` : "unknown property";

  for (const field of Object.keys(body)) {
    if (field === "id") {
      if (mode === "create") {
        errors.push({ field, message: "is assigned by the server, leave it out" });
      }
      continue;
    }
    if (!schema.has(field)) {
      errors.push({ field, message: unknown });
    }
  }

  if (mode !== "create" && Object.hasOwn(body, "id") && !isPositiveInteger(body.id)) {
    errors.push({ field: "id", message: "must be a positive integer" });
  }

  for (const [field, type] of schema) {
    if (!Object.hasOwn(body, field)) continue; // absent: the column's default on create, null on replace

    const value = body[field];
    if (value === null) continue; // NOT NULL, if any, is SQLite's to refuse
    if (valueType(value) !== type)
      errors.push({ field, message: `must be ${article(type)} ${type}` });
  }

  return errors;
}

/** `a` or `an`, for the property types: `an array`, `a string`. */
function article(word: string): string {
  return /^[aeiou]/.test(word) ? "an" : "a";
}
