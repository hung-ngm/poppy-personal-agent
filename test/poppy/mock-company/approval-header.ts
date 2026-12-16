export type ParsedApproval = {
  operation_id: string;
  revision: string;
  approver: "user" | "agent";
  approved_at?: number;
  input_type?: string;
  reference?: string;
};

type BareItem =
  | { type: "string"; value: string }
  | { type: "integer"; value: number }
  | { type: "decimal"; value: number }
  | { type: "token"; value: string }
  | { type: "boolean"; value: boolean }
  | { type: "bytes"; value: string }
  | { type: "date"; value: number }
  | { type: "display"; value: string };

class Invalid extends Error {}

const KEY_START = /[a-z*]/;
const KEY_CHAR = /[a-z0-9_.*-]/;
const TOKEN_START = /[A-Za-z*]/;
const TOKEN_CHAR = /[!#$%&'*+\-.^_`|~0-9A-Za-z:/]/;
const DIGIT = /[0-9]/;
const BASE64 = /[A-Za-z0-9+/=]/;

class Reader {
  position = 0;
  readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  peek(): string | undefined {
    return this.text[this.position];
  }

  take(): string {
    const character = this.text[this.position];
    if (character === undefined) throw new Invalid();
    this.position++;
    return character;
  }

  done(): boolean {
    return this.position >= this.text.length;
  }

  skip(pattern: RegExp): void {
    while (!this.done() && pattern.test(this.peek()!)) this.position++;
  }
}

function key(reader: Reader): string {
  if (!KEY_START.test(reader.peek() ?? "")) throw new Invalid();
  let value = reader.take();
  while (KEY_CHAR.test(reader.peek() ?? "")) value += reader.take();
  return value;
}

function number(reader: Reader, type: "integer" | "date"): BareItem {
  let text = "";
  if (reader.peek() === "-") text += reader.take();
  if (!DIGIT.test(reader.peek() ?? "")) throw new Invalid();
  let decimal = false;
  while (!reader.done()) {
    const character = reader.peek()!;
    if (DIGIT.test(character)) text += reader.take();
    else if (character === "." && !decimal && type === "integer") {
      decimal = true;
      text += reader.take();
    }
    else break;
  }
  const digits = text.replace("-", "");
  if (decimal) {
    const [whole, fraction] = digits.split(".");
    if (whole!.length > 12 || fraction!.length === 0 || fraction!.length > 3) throw new Invalid();
    return { type: "decimal", value: Number(text) };
  }
  if (digits.length > 15) throw new Invalid();
  return { type, value: Number(text) };
}

function string(reader: Reader): string {
  reader.take();
  let value = "";
  for (;;) {
    const character = reader.take();
    if (character === "\\") {
      const escaped = reader.take();
      if (escaped !== "\"" && escaped !== "\\") throw new Invalid();
      value += escaped;
    }
    else if (character === "\"") return value;
    else if (character < "\x20" || character > "\x7e") throw new Invalid();
    else value += character;
  }
}

function bareItem(reader: Reader): BareItem {
  const character = reader.peek() ?? "";
  if (character === "-" || DIGIT.test(character)) return number(reader, "integer");
  if (character === "\"") return { type: "string", value: string(reader) };
  if (TOKEN_START.test(character)) {
    let value = reader.take();
    while (TOKEN_CHAR.test(reader.peek() ?? "")) value += reader.take();
    return { type: "token", value };
  }
  if (character === ":") {
    reader.take();
    let value = "";
    while (reader.peek() !== ":") {
      if (!BASE64.test(reader.peek() ?? "")) throw new Invalid();
      value += reader.take();
    }
    reader.take();
    return { type: "bytes", value };
  }
  if (character === "?") {
    reader.take();
    const flag = reader.take();
    if (flag !== "0" && flag !== "1") throw new Invalid();
    return { type: "boolean", value: flag === "1" };
  }
  if (character === "@") {
    reader.take();
    return number(reader, "date");
  }
  if (character === "%") {
    reader.take();
    if (reader.peek() !== "\"") throw new Invalid();
    return { type: "display", value: decodeURIComponent(string(reader)) };
  }
  throw new Invalid();
}

function parameters(reader: Reader): void {
  while (reader.peek() === ";") {
    reader.take();
    reader.skip(/ /);
    key(reader);
    if (reader.peek() === "=") {
      reader.take();
      bareItem(reader);
    }
  }
}

function dictionary(text: string): Map<string, BareItem> {
  const reader = new Reader(text.replace(/^ +| +$/g, ""));
  const members = new Map<string, BareItem>();
  while (!reader.done()) {
    const name = key(reader);
    let item: BareItem = { type: "boolean", value: true };
    if (reader.peek() === "=") {
      reader.take();
      if (reader.peek() === "(") throw new Invalid();
      item = bareItem(reader);
    }
    parameters(reader);
    members.delete(name);
    members.set(name, item);
    reader.skip(/[ \t]/);
    if (reader.done()) break;
    if (reader.take() !== ",") throw new Invalid();
    reader.skip(/[ \t]/);
    if (reader.done()) throw new Invalid();
  }
  return members;
}

function stringMember(members: Map<string, BareItem>, name: string): string | undefined {
  const item = members.get(name);
  if (item === undefined) return undefined;
  if (item.type !== "string") throw new Invalid();
  return item.value;
}

export function parseApprovalHeader(value: string | null): ParsedApproval | null {
  if (value === null) return null;
  try {
    const members = dictionary(value);
    const operationId = stringMember(members, "operation_id");
    const revision = stringMember(members, "revision");
    const approver = stringMember(members, "approver");
    if (operationId === undefined || revision === undefined || (approver !== "user" && approver !== "agent")) return null;
    const approvedAt = members.get("approved_at");
    if (approvedAt !== undefined && approvedAt.type !== "integer") return null;
    const inputType = stringMember(members, "input_type");
    const reference = stringMember(members, "reference");
    return {
      operation_id: operationId,
      revision,
      approver,
      ...(approvedAt === undefined ? {} : { approved_at: approvedAt.value }),
      ...(inputType === undefined || approver === "agent" ? {} : { input_type: inputType }),
      ...(reference === undefined ? {} : { reference }),
    };
  }
  catch (error) {
    if (error instanceof Invalid) return null;
    throw error;
  }
}
