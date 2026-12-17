import { Validator } from "@cfworker/json-schema";
import type { Schema } from "@cfworker/json-schema";

export type JsonSchema = Record<string, unknown> | boolean;

export type SchemaDialect = "3.0" | "3.1";

export type SchemaProblem = { path: string; problem: string };

export const MAX_PROBLEMS = 10;
export const PROBLEM_PATH_LIMIT = 100;
export const RENDER_LIMITS = { depth: 5, properties: 40, enumValues: 25, description: 120, value: 40 } as const;

const DROPPED_KEYWORDS = new Set(["pattern", "patternProperties", "format"]);
const SCHEMA_KEYWORDS = new Set([
  "items", "additionalProperties", "additionalItems", "not", "contains", "propertyNames", "if", "then", "else",
  "unevaluatedItems", "unevaluatedProperties",
]);
const SCHEMA_LIST_KEYWORDS = new Set(["allOf", "anyOf", "oneOf", "prefixItems", "items"]);
const SCHEMA_MAP_KEYWORDS = new Set(["properties", "$defs", "definitions", "dependentSchemas", "dependencies"]);
const AGGREGATE_KEYWORDS = new Set([
  "properties", "items", "prefixItems", "allOf", "$ref", "additionalItems", "additionalProperties", "unevaluatedItems",
  "unevaluatedProperties", "dependentSchemas", "dependencies", "propertyNames", "contains", "if", "then", "else",
]);
const BRANCH_INSIDE = /\/(?:anyOf|oneOf|not)\//;
const JSON_TYPES = new Set(["array", "boolean", "integer", "null", "number", "object", "string"]);
const UNSAFE_PATH_CHARACTERS = /[^A-Za-z0-9_./-]/g;
const REQUIRED_NAME = /required property "((?:[^"\\]|\\.)*)"/;
const EXPECTED_TYPES = /Expected (.+?)\.?$/;

const LIMIT_PHRASES: Record<string, string> = {
  minimum: "must be at least",
  exclusiveMinimum: "must be more than",
  maximum: "must be at most",
  exclusiveMaximum: "must be less than",
  minLength: "must have at least this many characters:",
  maxLength: "must have at most this many characters:",
  minItems: "must have at least this many items:",
  maxItems: "must have at most this many items:",
  minProperties: "must have at least this many properties:",
  maxProperties: "must have at most this many properties:",
  multipleOf: "must be a multiple of",
};

const FIXED_PHRASES: Record<string, string> = {
  required: "is required",
  false: "is not allowed",
  enum: "is not one of the allowed values",
  const: "is not the allowed value",
  anyOf: "matches none of the allowed forms",
  oneOf: "must match exactly one allowed form",
  not: "matches a form that is not allowed",
  uniqueItems: "must not repeat items",
  dependentRequired: "needs another property alongside it",
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSchema(value: unknown): value is JsonSchema {
  return isObject(value) || typeof value === "boolean";
}

function allowNull(schema: Record<string, unknown>): void {
  if (typeof schema.type === "string") schema.type = [schema.type, "null"];
  else if (Array.isArray(schema.type) && !schema.type.includes("null")) schema.type = [...schema.type, "null"];
  if (Array.isArray(schema.enum) && !schema.enum.includes(null)) schema.enum = [...schema.enum, null];
}

function prepareMember(key: string, value: unknown, dialect: SchemaDialect): unknown {
  if (SCHEMA_LIST_KEYWORDS.has(key) && Array.isArray(value)) return value.map((item) => (isSchema(item) ? prepareSchema(item, dialect) : item));
  if (SCHEMA_KEYWORDS.has(key) && isSchema(value)) return prepareSchema(value, dialect);
  if (SCHEMA_MAP_KEYWORDS.has(key) && isObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, isSchema(item) ? prepareSchema(item, dialect) : item]));
  }
  return value;
}

export function prepareSchema(schema: JsonSchema, dialect: SchemaDialect): JsonSchema {
  if (!isObject(schema)) return schema;
  const prepared: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (DROPPED_KEYWORDS.has(key) || (dialect === "3.0" && key === "nullable")) continue;
    prepared[key] = prepareMember(key, value, dialect);
  }
  if (dialect === "3.0" && schema.nullable === true) allowNull(prepared);
  return prepared;
}

export function cleanPath(path: string): string {
  return path.replace(UNSAFE_PATH_CHARACTERS, "").slice(0, PROBLEM_PATH_LIMIT);
}

function keywordValue(schema: JsonSchema, keywordLocation: string): unknown {
  let node: unknown = schema;
  for (const raw of keywordLocation.replace(/^#\/?/, "").split("/").filter(Boolean)) {
    const segment = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(node)) node = node[Number(segment)];
    else if (isObject(node)) node = node[segment];
    else return undefined;
  }
  return node;
}

function problemText(keyword: string, error: string, limit: unknown): string {
  if (keyword === "type") {
    const types = (EXPECTED_TYPES.exec(error)?.[1] ?? "").match(/[a-z]+/g)?.filter((name) => JSON_TYPES.has(name)) ?? [];
    return types.length > 0 ? `must be ${types.join(" or ")}` : "has the wrong type";
  }
  const phrase = LIMIT_PHRASES[keyword];
  if (phrase !== undefined) return typeof limit === "number" && Number.isFinite(limit) ? `${phrase} ${limit}` : "is outside the allowed range";
  return FIXED_PHRASES[keyword] ?? "does not match the schema";
}

export function validateValue(schema: JsonSchema, value: unknown, dialect: SchemaDialect): SchemaProblem[] {
  const prepared = prepareSchema(schema, dialect);
  const validator = new Validator(prepared as Schema | boolean, dialect === "3.0" ? "4" : "2020-12", false);
  const { valid, errors } = validator.validate(value);
  if (valid) return [];

  const problems: SchemaProblem[] = [];
  const seen = new Set<string>();
  for (const error of errors) {
    if (AGGREGATE_KEYWORDS.has(error.keyword) || BRANCH_INSIDE.test(error.keywordLocation)) continue;
    let path = error.instanceLocation.replace(/^#\/?/, "");
    if (error.keyword === "required") {
      const name = REQUIRED_NAME.exec(error.error)?.[1];
      if (name !== undefined) path = path === "" ? name : `${path}/${name}`;
    }
    const limit = error.keyword in LIMIT_PHRASES ? keywordValue(prepared, error.keywordLocation) : undefined;
    const problem = { path: cleanPath(path), problem: problemText(error.keyword, error.error, limit) };
    const key = `${problem.path}\n${problem.problem}`;
    if (seen.has(key)) continue;
    seen.add(key);
    problems.push(problem);
    if (problems.length === MAX_PROBLEMS) break;
  }
  return problems.length > 0 ? problems : [{ path: "", problem: "does not match the schema" }];
}

function clip(text: string, limit: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= limit ? single : `${single.slice(0, Math.max(0, limit - 3))}...`;
}

function shownValue(value: unknown): string {
  return clip(JSON.stringify(value) ?? "null", RENDER_LIMITS.value);
}

function typeOf(schema: Record<string, unknown>): string {
  const { type } = schema;
  if (typeof type === "string") return type;
  if (Array.isArray(type) && type.length > 0) return type.filter((item) => typeof item === "string").join(" or ");
  if (isObject(schema.properties)) return "object";
  if (schema.items !== undefined) return "array";
  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf) || Array.isArray(schema.allOf)) return "one of the forms below";
  return "any";
}

function summary(schema: JsonSchema): string {
  if (typeof schema === "boolean") return schema ? "any" : "nothing";
  const parts = [typeOf(schema)];
  if (Array.isArray(schema.enum)) {
    const shown = schema.enum.slice(0, RENDER_LIMITS.enumValues).map(shownValue);
    const more = schema.enum.length - shown.length;
    parts.push(`one of ${shown.join(" | ")}${more > 0 ? ` and ${more} more` : ""}`);
  }
  if ("const" in schema) parts.push(`exactly ${shownValue(schema.const)}`);
  for (const keyword of Object.keys(LIMIT_PHRASES)) {
    const limit = schema[keyword];
    if (typeof limit === "number") parts.push(`${keyword} ${limit}`);
  }
  if ("default" in schema) parts.push(`default ${shownValue(schema.default)}`);
  const line = parts.join(", ");
  return typeof schema.description === "string" && schema.description.trim() !== ""
    ? `${line}. ${clip(schema.description, RENDER_LIMITS.description)}`
    : line;
}

function renderInto(lines: string[], schema: JsonSchema, depth: number, label: string): void {
  const indent = "  ".repeat(depth);
  lines.push(`${indent}${label === "" ? "" : `${label}: `}${summary(schema)}`);
  if (typeof schema === "boolean" || depth + 1 >= RENDER_LIMITS.depth) return;

  if (isObject(schema.properties)) {
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const entries = Object.entries(schema.properties);
    for (const [name, child] of entries.slice(0, RENDER_LIMITS.properties)) {
      if (isSchema(child)) renderInto(lines, child, depth + 1, required.has(name) ? `${name} (required)` : name);
    }
    if (entries.length > RENDER_LIMITS.properties) lines.push(`${indent}  and ${entries.length - RENDER_LIMITS.properties} more properties`);
  }
  if (isSchema(schema.items)) renderInto(lines, schema.items, depth + 1, "items");
  for (const keyword of ["anyOf", "oneOf", "allOf"] as const) {
    const forms = schema[keyword];
    if (!Array.isArray(forms)) continue;
    for (const form of forms.slice(0, RENDER_LIMITS.properties)) {
      if (isSchema(form)) renderInto(lines, form, depth + 1, keyword);
    }
  }
}

export function renderSchema(schema: JsonSchema, budget: number): string {
  const lines: string[] = [];
  renderInto(lines, schema, 0, "");
  const text = lines.join("\n");
  if (text.length <= budget) return text;
  return budget < 3 ? "" : `${text.slice(0, budget - 3)}...`;
}
