import { readFileSync } from "node:fs";
import { json, OPENAPI_PATH } from "./discovery.ts";
import type { MockHosts, MockResponse } from "./discovery.ts";
import type { MockKnobs } from "./knobs.ts";
import type { Inbound } from "./session.ts";

export const SHOP_PATH = "/shop";
export const SIGNED_IMAGE_URL = "https://img.mock.test/p.png?sig=abc";
export const RATE_LIMIT_ONCE_S = 2;
export const ORDERS_SCOPE = "orders:read";

const PRODUCT_KINDS = ["Trail tent", "Camp stove", "Rain jacket", "Hiking boots", "Sleeping bag", "Head lamp"];

export const CATALOGUE = Array.from({ length: 120 }, (_, index) => ({
  id: `sku-${index + 1}`,
  name: `${PRODUCT_KINDS[index % PRODUCT_KINDS.length]} ${Math.floor(index / PRODUCT_KINDS.length) + 1}`,
  price: 20 + index,
  description: "Built for wet weekends in the hills.",
}));

type Json = Record<string, unknown>;

const OPENAPI_TEXT = readFileSync(new URL("./openapi.json", import.meta.url), "utf8");

export function openApiDocument(knobs: MockKnobs): Json {
  const document = JSON.parse(OPENAPI_TEXT) as { paths: Record<string, Record<string, Json>> };
  if (knobs.scopeChallenge) document.paths["/orders"]!.get!.security = [{}, { account: [ORDERS_SCOPE] }];
  if (knobs.productServer !== null) document.paths["/products/{id}"]!.get!.servers = [{ url: knobs.productServer }];
  return document;
}

export function apiDocumentResponse(knobs: MockKnobs, hosts: MockHosts, url: URL): MockResponse | undefined {
  if (url.host !== hosts.api || url.pathname !== OPENAPI_PATH) return undefined;
  return json(200, openApiDocument(knobs), { "cache-control": "max-age=300" });
}

export function isShopRequest(hosts: MockHosts, url: URL): boolean {
  return url.host === hosts.api && (url.pathname === SHOP_PATH || url.pathname.startsWith(`${SHOP_PATH}/`));
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createShopApi(context: { knobs: MockKnobs; hosts: MockHosts }) {
  const { knobs, hosts } = context;
  const cart: Array<{ sku: string; quantity: number }> = [];
  const byIdempotencyKey = new Map<string, MockResponse>();
  let droppedGet = false;

  const product = (entry: (typeof CATALOGUE)[number]) => (knobs.signedUrl ? { ...entry, image: SIGNED_IMAGE_URL } : entry);

  function addToCart(inbound: Inbound): MockResponse {
    const key = inbound.headers["idempotency-key"];
    const earlier = key === undefined ? undefined : byIdempotencyKey.get(key);
    if (earlier) return earlier;
    let item: unknown;
    try {
      item = JSON.parse(inbound.body ?? "");
    }
    catch {
      return json(400, { error: "invalid_request" });
    }
    const sku = isObject(item) && typeof item.sku === "string" ? item.sku : undefined;
    const quantity = isObject(item) && Number.isInteger(item.quantity) ? Number(item.quantity) : 0;
    if (quantity < 1 || !CATALOGUE.some((entry) => entry.id === sku)) return json(400, { error: "invalid_request" });
    cart.push({ sku: sku!, quantity });
    const response = json(201, { cart: { items: cart } });
    if (key !== undefined) byIdempotencyKey.set(key, response);
    return response;
  }

  function handle(inbound: Inbound): MockResponse {
    const { method, url } = inbound;
    const path = url.pathname.slice(SHOP_PATH.length);
    if (method === "GET" && knobs.dropGetOnce && !droppedGet) {
      droppedGet = true;
      return { kind: "reset" };
    }
    if (method === "POST" && knobs.hangOnWrite) return { kind: "timeout" };

    const productId = /^\/products\/([^/]+)$/.exec(path)?.[1];
    if (method === "GET" && path === "/products") {
      const query = (url.searchParams.get("q") ?? "").toLowerCase();
      return json(200, { products: CATALOGUE.filter((entry) => entry.name.toLowerCase().includes(query)).map(product) });
    }
    if (method === "GET" && productId !== undefined) {
      if (knobs.redirectProduct) return { kind: "answer", status: 302, headers: { location: `${hosts.scheme}//${hosts.cdn}/products/${productId}` }, body: "" };
      const found = CATALOGUE.find((entry) => entry.id === decodeURIComponent(productId));
      return found ? json(200, product(found)) : json(404, { error: "not_found" });
    }
    if (method === "POST" && path === "/cart/items") return addToCart(inbound);
    if (method === "GET" && path === "/orders") {
      if (knobs.scopeChallenge) {
        return json(403, { error: "insufficient_scope" }, { "www-authenticate": `Bearer error="insufficient_scope", scope="${ORDERS_SCOPE}"` });
      }
      return json(401, { error: "unauthorized" }, { "www-authenticate": `Bearer scope="${ORDERS_SCOPE}"` });
    }
    if (method === "GET" && path === "/deals") return json(200, { deals: [] });
    if (method === "GET" && path === "/codes") return json(200, { valid: false });
    if (method === "GET" && path === "/health") return json(200, { ok: true });
    return json(404, { error: "not_found" });
  }

  return { handle, cart };
}
