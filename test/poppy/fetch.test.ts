import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { poppyConfig } from "../../server/utils/poppy/config";
import { poppyDeps, productionFetchOptions } from "../../server/utils/poppy/deps";
import { blockedAddress, createSafeFetch, parseJsonStrict, TransportFailure } from "../../server/utils/poppy/fetch";
import type { LookupAll, SafeRequest, Transport, TransportInit } from "../../server/utils/poppy/fetch";
import { withPoppyEnv } from "./helpers/env";

type Sent = { url: string; init: TransportInit };

const PUBLIC_ADDRESS = "203.0.113.10";
const publicLookup: LookupAll = async () => [PUBLIC_ADDRESS];

function bodyOf(text: string): AsyncIterable<Uint8Array> {
  return (async function* () {
    yield new TextEncoder().encode(text);
  })();
}

function recordingTransport(answer: (url: URL) => { status: number; headers?: Record<string, string>; body?: string }) {
  const sent: Sent[] = [];
  const transport: Transport = async (url, init) => {
    init.onConnect();
    sent.push({ url: url.href, init });
    const { status, headers = {}, body = "" } = answer(url);
    return { status, headers: new Headers(headers), body: bodyOf(body) };
  };
  return { sent, transport };
}

function get(url: string, overrides: Partial<SafeRequest> = {}): SafeRequest {
  return { method: "GET", url: new URL(url), headers: {}, timeoutMs: 1_000, maxBytes: 100_000, ...overrides };
}

describe("safe fetcher refusals", () => {
  const { sent, transport } = recordingTransport(() => ({ status: 200 }));
  const safeFetch = createSafeFetch({ lookup: publicLookup, transport });

  afterEach(() => {
    sent.length = 0;
  });

  it.each([
    ["http://mock.test/x", "not_https"],
    ["ftp://mock.test/x", "not_https"],
    ["https://user:pass@mock.test/x", "userinfo"],
    ["https://user@mock.test/x", "userinfo"],
    ["https://mock.test:8443/x", "port"],
    ["https://127.0.0.1/x", "private_address"],
    ["https://[::1]/x", "private_address"],
  ])("refuses %s as %s and sends nothing", async (url, reason) => {
    expect(await safeFetch(get(url))).toEqual({ type: "refused", reason });
    expect(sent).toEqual([]);
  });

  it("accepts an explicit port 443", async () => {
    expect(await safeFetch(get("https://mock.test:443/x"))).toMatchObject({ type: "answered", status: 200 });
  });

  it.each(["127.0.0.1", "10.0.0.5", "169.254.169.254", "::1", "fc00::1", "::ffff:10.0.0.1", "::ffff:a00:1", "0.0.0.0", "64:ff9b::a00:1", "64:ff9b::10.0.0.1", "64:ff9b:0:0:0:0:a9fe:a9fe", "0064:FF9B::7F00:1", "64:ff9b::1", "64:ff9b:1::808:808"])(
    "refuses a host that resolves to %s",
    async (address) => {
      const refusing = createSafeFetch({ lookup: async () => [PUBLIC_ADDRESS, address], transport });
      expect(await refusing(get("https://internal.test/x"))).toEqual({ type: "refused", reason: "private_address" });
      expect(sent).toEqual([]);
    },
  );

  it("names the kind of blocked address and passes public ones", () => {
    expect(blockedAddress("127.0.0.1")).toMatch(/loopback/);
    expect(blockedAddress("169.254.169.254")).toMatch(/link-local/);
    expect(blockedAddress("fe80::1")).toMatch(/link-local/);
    expect(blockedAddress("10.0.0.5")).toMatch(/private or reserved/);
    expect(blockedAddress(PUBLIC_ADDRESS)).toBeUndefined();
    expect(blockedAddress("2606:4700::1111")).toBeUndefined();
  });

  it("checks the IPv4 address a NAT64 address carries", () => {
    expect(blockedAddress("64:ff9b::7f00:1")).toMatch(/loopback/);
    expect(blockedAddress("64:ff9b::a9fe:a9fe")).toMatch(/link-local/);
    expect(blockedAddress("64:ff9b::c0a8:101")).toMatch(/private or reserved/);
    expect(blockedAddress("64:ff9b::808:808")).toBeUndefined();
    expect(blockedAddress("64:ff9b::8.8.8.8")).toBeUndefined();
    expect(blockedAddress("64:ff9b:1::808:808")).toMatch(/private or reserved/);
  });
});

describe("safe fetcher loopback entry", () => {
  const { sent, transport } = recordingTransport(() => ({ status: 200, body: "ok" }));
  const loopbackLookup: LookupAll = async (host) => (host === "localhost" ? ["127.0.0.1", "::1"] : [PUBLIC_ADDRESS]);
  const safeFetch = createSafeFetch({ lookup: loopbackLookup, transport, loopbackEntry: "localhost:4010" });

  it("allows plain HTTP, the port, and a loopback address on the entry only", async () => {
    expect(await safeFetch(get("http://localhost:4010/x"))).toMatchObject({ type: "answered", body: "ok" });
    expect(await safeFetch(get("http://localhost:4011/x"))).toEqual({ type: "refused", reason: "not_https" });
    expect(await safeFetch(get("https://localhost:4011/x"))).toEqual({ type: "refused", reason: "port" });
    expect(await safeFetch(get("http://127.0.0.1:4010/x"))).toEqual({ type: "refused", reason: "not_https" });
    expect(await safeFetch(get("https://localhost/x"))).toEqual({ type: "refused", reason: "private_address" });
    expect(sent.map((request) => request.url)).toEqual(["http://localhost:4010/x"]);
  });

  it("still refuses a private address that is not loopback on the entry", async () => {
    const privateEntry = createSafeFetch({ lookup: async () => ["10.0.0.5"], transport, loopbackEntry: "localhost:4010" });
    expect(await privateEntry(get("http://localhost:4010/x"))).toEqual({ type: "refused", reason: "private_address" });
  });
});

describe("safe fetcher answers", () => {
  it("returns a 302 as an answer with its location and sends no second request", async () => {
    const { sent, transport } = recordingTransport(() => ({ status: 302, headers: { location: "https://www.mock.test/x" } }));
    const answer = await createSafeFetch({ lookup: publicLookup, transport })(get("https://mock.test/x"));
    expect(answer).toMatchObject({ type: "answered", status: 302 });
    expect(answer.type === "answered" && answer.headers.get("location")).toBe("https://www.mock.test/x");
    expect(sent).toHaveLength(1);
  });

  it("returns too_large past the cap and the body at the cap", async () => {
    const { transport } = recordingTransport(() => ({ status: 200, body: "x".repeat(101) }));
    const safeFetch = createSafeFetch({ lookup: publicLookup, transport });
    expect(await safeFetch(get("https://mock.test/x", { maxBytes: 100 }))).toEqual({ type: "too_large", status: 200 });
    expect(await safeFetch(get("https://mock.test/x", { maxBytes: 101 }))).toMatchObject({ type: "answered", body: "x".repeat(101) });
  });

  it("returns maybe_sent on a timeout after connect", async () => {
    const hanging: Transport = (_url, init) => {
      init.onConnect();
      return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
    };
    const answer = await createSafeFetch({ lookup: publicLookup, transport: hanging })(get("https://mock.test/x", { timeoutMs: 20 }));
    expect(answer).toEqual({ type: "maybe_sent", reason: "timeout" });
  });

  it("returns never_sent on a timeout before connect", async () => {
    const unconnected: Transport = (_url, init) =>
      new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
    const answer = await createSafeFetch({ lookup: publicLookup, transport: unconnected })(get("https://mock.test/x", { timeoutMs: 20 }));
    expect(answer).toEqual({ type: "never_sent", reason: "connect" });
  });

  it("returns never_sent on a DNS failure and sends nothing", async () => {
    const { sent, transport } = recordingTransport(() => ({ status: 200 }));
    const failing = createSafeFetch({
      lookup: async () => {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
      },
      transport,
    });
    expect(await failing(get("https://mock.test/x"))).toEqual({ type: "never_sent", reason: "dns" });
    expect(await createSafeFetch({ lookup: async () => [], transport })(get("https://mock.test/x")))
      .toEqual({ type: "never_sent", reason: "dns" });
    expect(sent).toEqual([]);
  });

  it("maps transport failures to answer marks", async () => {
    const failingWith = (failure: TransportFailure): Transport => async (_url, init) => {
      if (failure.stage === "timeout" || failure.stage === "reset") init.onConnect();
      throw failure;
    };
    const expectations = [
      ["connect", { type: "never_sent", reason: "connect" }],
      ["dns", { type: "never_sent", reason: "dns" }],
      ["private_address", { type: "refused", reason: "private_address" }],
      ["timeout", { type: "maybe_sent", reason: "timeout" }],
      ["reset", { type: "maybe_sent", reason: "reset" }],
    ] as const;
    for (const [stage, answer] of expectations) {
      const safeFetch = createSafeFetch({ lookup: publicLookup, transport: failingWith(new TransportFailure(stage)) });
      expect(await safeFetch(get("https://mock.test/x"))).toEqual(answer);
    }
  });

  it("returns maybe_sent when the connection resets while the body is read", async () => {
    const resetting: Transport = async (_url, init) => {
      init.onConnect();
      return {
        status: 200,
        headers: new Headers(),
        body: (async function* () {
          yield new TextEncoder().encode("{");
          throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        })(),
      };
    };
    expect(await createSafeFetch({ lookup: publicLookup, transport: resetting })(get("https://mock.test/x")))
      .toEqual({ type: "maybe_sent", reason: "reset" });
  });

  it("sends exactly the headers and body it was given", async () => {
    const { sent, transport } = recordingTransport(() => ({ status: 200 }));
    const body = new Uint8Array([0, 1, 2, 255]);
    await createSafeFetch({ lookup: publicLookup, transport })(get("https://mock.test/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }));
    const [request] = sent;
    expect(request?.init.headers).toEqual({ "content-type": "application/json" });
    expect(Object.keys(request?.init.headers ?? {}).map((name) => name.toLowerCase())).not.toContain("cookie");
    expect(Object.keys(request?.init.headers ?? {}).map((name) => name.toLowerCase())).not.toContain("authorization");
    expect(request?.init.body).toBe(body);
    expect(request?.init.method).toBe("POST");
  });
});

describe("safe fetcher over the node transport on the loopback entry", () => {
  let server: Server | undefined;

  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve) ?? resolve(undefined));
    server = undefined;
  });

  async function listen(handler: Parameters<typeof createServer>[1]): Promise<number> {
    server = createServer(handler);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  }

  function loopbackFetch(port: number) {
    return createSafeFetch({ lookup: async () => ["127.0.0.1"], loopbackEntry: `localhost:${port}` });
  }

  it("answers, sends no cookie or credential, and keeps the body bytes", async () => {
    const received: { headers: Record<string, string | string[] | undefined>; body: Buffer }[] = [];
    const port = await listen((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received.push({ headers: request.headers, body: Buffer.concat(chunks) });
        response.writeHead(201, { "content-type": "application/json" }).end("{\"ok\":true}");
      });
    });
    const answer = await loopbackFetch(port)(get(`http://localhost:${port}/x`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array([0, 1, 2, 255]),
    }));
    expect(answer).toMatchObject({ type: "answered", status: 201, body: "{\"ok\":true}" });
    expect(received[0]?.body).toEqual(Buffer.from([0, 1, 2, 255]));
    expect(received[0]?.headers.cookie).toBeUndefined();
    expect(received[0]?.headers.authorization).toBeUndefined();
  });

  it("returns too_large past the cap", async () => {
    const port = await listen((_request, response) => response.end("x".repeat(2_000)));
    expect(await loopbackFetch(port)(get(`http://localhost:${port}/x`, { maxBytes: 1_000 }))).toEqual({ type: "too_large", status: 200 });
  });

  it("returns maybe_sent when the server accepts and never answers", async () => {
    const port = await listen(() => {});
    expect(await loopbackFetch(port)(get(`http://localhost:${port}/x`, { timeoutMs: 100 }))).toEqual({ type: "maybe_sent", reason: "timeout" });
  });

  it("returns never_sent when nothing listens", async () => {
    const port = await listen(() => {});
    server!.close();
    server = undefined;
    expect(await loopbackFetch(port)(get(`http://localhost:${port}/x`))).toEqual({ type: "never_sent", reason: "connect" });
  });
});

describe("parseJsonStrict", () => {
  it("rejects duplicate member names at any depth and after unescaping", () => {
    expect(() => parseJsonStrict("{\"a\":1,\"a\":2}")).toThrow(SyntaxError);
    expect(() => parseJsonStrict("{\"o\":{\"b\":[{\"c\":1,\"c\":1}]}}")).toThrow(/duplicate/);
    expect(() => parseJsonStrict("{\"a\":1,\"\\u0061\":2}")).toThrow(/duplicate/);
  });

  it("parses valid JSON and allows the same name in sibling objects", () => {
    expect(parseJsonStrict("{\"a\":{\"x\":\"}\\\"\"},\"b\":{\"x\":[1,{\"x\":null}]}}"))
      .toEqual({ a: { x: "}\"" }, b: { x: [1, { x: null }] } });
    expect(parseJsonStrict(" [ ] ")).toEqual([]);
  });

  it("rejects invalid JSON", () => {
    expect(() => parseJsonStrict("{\"a\":1,}")).toThrow(SyntaxError);
  });
});

describe("poppyDeps", () => {
  it("builds the production fetcher with every test option off", async () => {
    const env = await withPoppyEnv({ POPPY_COMPANY_ALLOWLIST: "localhost:4010,mock.test" });
    try {
      const config = await poppyConfig();
      expect(config).toBeDefined();
      expect(productionFetchOptions(config!)).toEqual({ loopbackEntry: "localhost:4010" });
      const deps = await poppyDeps();
      expect(deps).not.toBeNull();
      expect(await deps!.fetch(get("http://mock.test/x"))).toEqual({ type: "refused", reason: "not_https" });
      expect(await deps!.fetch(get("https://mock.test:8443/x"))).toEqual({ type: "refused", reason: "port" });
      expect(await deps!.fetch(get("https://10.0.0.5/x"))).toEqual({ type: "refused", reason: "private_address" });
      expect(deps!.requestIdKey).toHaveLength(32);
    }
    finally {
      env.restore();
    }
  });

  it("is null while Poppy is off", async () => {
    const env = await withPoppyEnv({ POPPY_KEK: undefined });
    try {
      expect(await poppyDeps()).toBeNull();
    }
    finally {
      env.restore();
    }
  });
});
