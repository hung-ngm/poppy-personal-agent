import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    "origin": { type: "string" },
    "expect-poppy": { type: "string" },
    "other-host": { type: "string" },
  },
});

const expectPoppy = values["expect-poppy"];
let origin;
try {
  origin = new URL(values.origin ?? "").origin;
}
catch {
  origin = undefined;
}
if (!origin || (expectPoppy !== "on" && expectPoppy !== "off")) {
  process.stderr.write("usage: poppy:prod-check --origin <origin> --expect-poppy on|off [--other-host <host>]\n");
  process.exit(2);
}

let failed = false;

function report(pass, label, detail) {
  if (!pass) failed = true;
  process.stdout.write(`${pass ? "PASS" : "FAIL"} ${label}: ${detail}\n`);
}

async function get(url, { follow }) {
  let current = url;
  for (let hop = 0; hop <= 5; hop++) {
    const response = await fetch(current, { redirect: "manual", headers: { "user-agent": "poppy-prod-check" } });
    const location = response.headers.get("location");
    if (!follow || response.status < 300 || response.status >= 400 || !location) return { response, url: current };
    const next = new URL(location, current);
    if (next.origin !== new URL(url).origin) return { response, url: current };
    await response.body?.cancel();
    current = next.href;
  }
  throw new Error("too many redirects");
}

async function check(label, url, test, { follow = false } = {}) {
  try {
    const { response, url: finalUrl } = await get(url, { follow });
    const [pass, detail] = await test(response, finalUrl);
    report(pass, label, detail);
  }
  catch (error) {
    report(false, label, `request failed (${error instanceof Error ? error.name : "error"})`);
  }
}

const status = (expected) => async (response, finalUrl) => {
  await response.body?.cancel();
  const where = finalUrl === undefined ? "" : ` at ${new URL(finalUrl).pathname}`;
  return [response.status === expected, `status ${response.status}${where}, expected ${expected}`];
};

const notFoundNoStore = async (response) => {
  await response.body?.cancel();
  const cacheControl = response.headers.get("cache-control") ?? "none";
  return [
    response.status === 404 && cacheControl === "no-store",
    `status ${response.status}, cache-control ${cacheControl}, expected 404 and no-store`,
  ];
};

async function readJson(response) {
  try {
    return await response.json();
  }
  catch {
    return undefined;
  }
}

await check("GET /", `${origin}/`, status(200), { follow: true });
await check("GET /login", `${origin}/login`, status(200), { follow: true });

if (expectPoppy === "off") {
  await check("Poppy off, GET /poppy/agent.json", `${origin}/poppy/agent.json`, notFoundNoStore);
  await check("Poppy off, GET /poppy/jwks.json", `${origin}/poppy/jwks.json`, notFoundNoStore);
}
else {
  const clientId = `${origin}/poppy/agent.json`;
  await check("Poppy on, GET /poppy/agent.json", clientId, async (response) => {
    const document = response.status === 200 ? await readJson(response) : undefined;
    const matches = document?.client_id === clientId;
    return [matches, `status ${response.status}, client_id ${matches ? "equals" : "does not equal"} the fetched URL`];
  });
  await check("Poppy on, GET /poppy/jwks.json", `${origin}/poppy/jwks.json`, async (response) => {
    const document = response.status === 200 ? await readJson(response) : undefined;
    const count = Array.isArray(document?.keys) ? document.keys.length : 0;
    return [count > 0, `status ${response.status}, ${count} key(s)`];
  });
  const otherHost = values["other-host"];
  if (otherHost) {
    for (const path of ["/poppy/agent.json", "/poppy/jwks.json"]) {
      await check(`Other host, GET ${path}`, `https://${otherHost}${path}`, status(404));
    }
  }
}

process.exit(failed ? 1 : 0);
