import { lookup as dnsLookup } from "node:dns";
import type { LookupAddress } from "node:dns";
import { request as httpRequest } from "node:http";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

export type LookupAll = (host: string) => Promise<string[]>;

export type HttpMethod = "GET" | "HEAD" | "OPTIONS" | "POST" | "PUT" | "PATCH" | "DELETE";

export type TransportInit = {
  method: HttpMethod;
  headers: Record<string, string>;
  body?: string | Uint8Array;
  signal: AbortSignal;
  addressAllowed: (address: string) => boolean;
  onConnect: () => void;
};

export type TransportResponse = { status: number; headers: Headers; body: AsyncIterable<Uint8Array> };

export type Transport = (url: URL, init: TransportInit) => Promise<TransportResponse>;

export type TransportFailureStage = "dns" | "connect" | "private_address" | "timeout" | "reset";

export class TransportFailure extends Error {
  readonly stage: TransportFailureStage;

  constructor(stage: TransportFailureStage) {
    super(`transport failed: ${stage}`);
    this.name = "TransportFailure";
    this.stage = stage;
  }
}

export type SafeFetchOptions = {
  lookup?: LookupAll;
  transport?: Transport;
  allowHttp?: boolean;
  allowPrivate?: boolean;
  allowAnyPort?: boolean;
  loopbackEntry?: string | null;
};

export type SafeRequest = {
  method: HttpMethod;
  url: URL;
  headers: Record<string, string>;
  body?: string | Uint8Array;
  timeoutMs: number;
  maxBytes: number;
};

export type SafeAnswer =
  | { type: "answered"; status: number; headers: Headers; body: string }
  | { type: "too_large"; status: number }
  | { type: "refused"; reason: "not_https" | "private_address" | "port" | "userinfo" }
  | { type: "never_sent"; reason: "dns" | "connect" }
  | { type: "maybe_sent"; reason: "timeout" | "reset" };

export type SafeFetch = (request: SafeRequest) => Promise<SafeAnswer>;

const BLOCKED = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) BLOCKED.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["64:ff9b::", 32],
] as const) BLOCKED.addSubnet(network, prefix, "ipv6");

const CARRIES_IPV4 = /^(?:::ffff:|64:ff9b::)(?:(?:([0-9a-f]{1,4}):)?([0-9a-f]{1,4}))?$/;
const DNS_FAILURE_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "EAI_NODATA", "EAI_NONAME"]);

function bare(address: string): string {
  return address.replace(/^\[|\]$/g, "");
}

function carriedIpv4(canonicalIpv6: string): string | undefined {
  const match = CARRIES_IPV4.exec(canonicalIpv6);
  if (!match) return undefined;
  const high = Number.parseInt(match[1] ?? "0", 16);
  const low = Number.parseInt(match[2] ?? "0", 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

export function blockedAddress(address: string): string | undefined {
  const plain = bare(address);
  const family = isIP(plain);
  if (family === 0) return undefined;
  const carried = family === 6 ? carriedIpv4(new URL(`http://[${plain}]/`).hostname.slice(1, -1)) : undefined;
  if (carried !== undefined) return blockedAddress(carried);
  if (!BLOCKED.check(plain, family === 4 ? "ipv4" : "ipv6")) return undefined;
  if (plain.startsWith("127.") || plain === "::1") return `${plain} is a loopback address`;
  if (plain.startsWith("169.254.") || /^fe[89ab]/i.test(plain)) return `${plain} is a link-local address`;
  return `${plain} is a private or reserved address`;
}

function isLoopbackAddress(address: string): boolean {
  const plain = bare(address);
  return plain === "::1" || (isIP(plain) === 4 && plain.startsWith("127."));
}

class AddressPolicyError extends Error {}

const systemLookup: LookupAll = (host) =>
  new Promise((resolve, reject) =>
    dnsLookup(host, { all: true }, (error, addresses: LookupAddress[]) =>
      error ? reject(error) : resolve(addresses.map((entry) => entry.address))));

function guardedLookup(addressAllowed: (address: string) => boolean) {
  return (
    hostname: string,
    options: { all?: boolean },
    callback: (error: Error | null, address?: string | LookupAddress[], family?: number) => void,
  ) => {
    dnsLookup(hostname, { all: true }, (error, addresses: LookupAddress[]) => {
      if (error) return callback(error);
      const first = addresses[0];
      if (!first) return callback(Object.assign(new Error(`${hostname} has no address`), { code: "ENOTFOUND" }));
      if (!addresses.every((entry) => addressAllowed(entry.address))) return callback(new AddressPolicyError(hostname));
      if (options.all) return callback(null, addresses);
      callback(null, first.address, first.family);
    });
  };
}

function headersOf(response: IncomingMessage): Headers {
  const headers = new Headers();
  for (let index = 0; index + 1 < response.rawHeaders.length; index += 2) {
    try {
      headers.append(response.rawHeaders[index]!, response.rawHeaders[index + 1]!);
    }
    catch {
      continue;
    }
  }
  return headers;
}

function failureOf(error: unknown): TransportFailure | undefined {
  if (error instanceof TransportFailure) return error;
  if (error instanceof AddressPolicyError) return new TransportFailure("private_address");
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (typeof code === "string" && DNS_FAILURE_CODES.has(code)) return new TransportFailure("dns");
  return undefined;
}

export const nodeTransport: Transport = (url, init) =>
  new Promise((resolve, reject) => {
    const request = (url.protocol === "http:" ? httpRequest : httpsRequest)(url, {
      method: init.method,
      headers: init.body === undefined
        ? init.headers
        : { ...init.headers, "content-length": String(Buffer.byteLength(init.body)) },
      agent: false,
      signal: init.signal,
      lookup: guardedLookup(init.addressAllowed) as never,
    }, (response) => {
      resolve({ status: response.statusCode ?? 0, headers: headersOf(response), body: response });
    });
    request.on("socket", (socket) => {
      socket.once(url.protocol === "http:" ? "connect" : "secureConnect", init.onConnect);
    });
    request.on("error", (error) => reject(failureOf(error) ?? error));
    request.end(init.body === undefined ? undefined : typeof init.body === "string" ? init.body : Buffer.from(init.body));
  });

async function readCapped(body: AsyncIterable<Uint8Array>, maxBytes: number): Promise<string | undefined> {
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > maxBytes) return undefined;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function closeBody(body: AsyncIterable<Uint8Array>) {
  if ("destroy" in body && typeof body.destroy === "function") body.destroy();
}

export function createSafeFetch(options: SafeFetchOptions = {}): SafeFetch {
  const lookup = options.lookup ?? systemLookup;
  const transport = options.transport ?? nodeTransport;
  const loopbackEntry = options.loopbackEntry ?? null;

  return async (request) => {
    const { url } = request;
    const onLoopbackEntry = loopbackEntry !== null && url.host === loopbackEntry;
    const plainHttpAllowed = options.allowHttp === true || onLoopbackEntry;
    if (url.protocol !== "https:" && !(url.protocol === "http:" && plainHttpAllowed)) return { type: "refused", reason: "not_https" };
    if (url.username !== "" || url.password !== "") return { type: "refused", reason: "userinfo" };
    if (url.port !== "" && options.allowAnyPort !== true && !onLoopbackEntry) return { type: "refused", reason: "port" };

    const addressAllowed = (address: string) =>
      options.allowPrivate === true
      || blockedAddress(address) === undefined
      || (onLoopbackEntry && isLoopbackAddress(address));

    const host = bare(url.hostname);
    let addresses: string[];
    if (isIP(host) !== 0) {
      addresses = [host];
    }
    else {
      try {
        addresses = await lookup(host);
      }
      catch {
        return { type: "never_sent", reason: "dns" };
      }
    }
    if (addresses.length === 0) return { type: "never_sent", reason: "dns" };
    if (!addresses.every(addressAllowed)) return { type: "refused", reason: "private_address" };

    const signal = AbortSignal.timeout(request.timeoutMs);
    let connected = false;
    let response: TransportResponse | undefined;
    try {
      response = await transport(url, {
        method: request.method,
        headers: { ...request.headers },
        body: request.body,
        signal,
        addressAllowed,
        onConnect: () => {
          connected = true;
        },
      });
      const body = await readCapped(response.body, request.maxBytes);
      if (body === undefined) {
        closeBody(response.body);
        return { type: "too_large", status: response.status };
      }
      return { type: "answered", status: response.status, headers: response.headers, body };
    }
    catch (error) {
      if (response) closeBody(response.body);
      const failure = failureOf(error);
      if (failure?.stage === "private_address") return { type: "refused", reason: "private_address" };
      if (failure?.stage === "dns") return { type: "never_sent", reason: "dns" };
      if (failure?.stage === "connect") return { type: "never_sent", reason: "connect" };
      if (failure?.stage === "timeout") return { type: "maybe_sent", reason: "timeout" };
      if (failure?.stage === "reset") return { type: "maybe_sent", reason: "reset" };
      if (!connected && response === undefined) return { type: "never_sent", reason: "connect" };
      return { type: "maybe_sent", reason: signal.aborted ? "timeout" : "reset" };
    }
  };
}

function scanForDuplicateMembers(text: string) {
  let index = 0;
  const skipSpace = () => {
    while (index < text.length && " \t\n\r".includes(text[index]!)) index++;
  };
  const readString = (): string => {
    const start = index;
    index++;
    while (text[index] !== "\"") {
      if (text[index] === "\\") index++;
      index++;
    }
    index++;
    return JSON.parse(text.slice(start, index)) as string;
  };
  const readValue = (): void => {
    skipSpace();
    const opening = text[index];
    if (opening === "{") {
      index++;
      const members = new Set<string>();
      skipSpace();
      if (text[index] === "}") {
        index++;
        return;
      }
      for (;;) {
        skipSpace();
        const name = readString();
        if (members.has(name)) throw new SyntaxError(`duplicate JSON member name ${JSON.stringify(name)}`);
        members.add(name);
        skipSpace();
        index++;
        readValue();
        skipSpace();
        if (text[index++] === "}") return;
      }
    }
    if (opening === "[") {
      index++;
      skipSpace();
      if (text[index] === "]") {
        index++;
        return;
      }
      for (;;) {
        readValue();
        skipSpace();
        if (text[index++] === "]") return;
      }
    }
    if (opening === "\"") {
      readString();
      return;
    }
    while (index < text.length && !",]} \t\n\r".includes(text[index]!)) index++;
  };
  readValue();
}

export function parseJsonStrict(text: string): unknown {
  const value: unknown = JSON.parse(text);
  scanForDuplicateMembers(text);
  return value;
}
