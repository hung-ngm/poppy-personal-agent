import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import { TransportFailure } from "../../../server/utils/poppy/fetch.ts";
import type { HttpMethod } from "../../../server/utils/poppy/fetch.ts";
import type { MockCompany } from "./index.ts";

function headersOf(request: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  return headers;
}

async function bodyOf(request: IncomingMessage): Promise<Uint8Array | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  return body.length === 0 ? undefined : new Uint8Array(body);
}

export async function serveMockCompany(
  mock: MockCompany,
  options: { port: number },
): Promise<{ origin: string; close(): Promise<void> }> {
  const server = createServer(async (request, response) => {
    try {
      const answer = await mock.transport(new URL(request.url ?? "/", mock.origin), {
        method: (request.method ?? "GET") as HttpMethod,
        headers: headersOf(request),
        body: await bodyOf(request),
        signal: new AbortController().signal,
        addressAllowed: () => true,
        onConnect: () => {},
      });
      response.writeHead(answer.status, Object.fromEntries(answer.headers));
      for await (const chunk of answer.body) response.write(chunk);
      response.end();
    }
    catch (error) {
      if (error instanceof TransportFailure) {
        request.socket.destroy();
        return;
      }
      response.writeHead(500, { "content-type": "application/json" });
      response.end("{\"error\":\"mock_company_failed\"}");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : options.port;
  return {
    origin: `http://localhost:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}
