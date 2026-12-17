import { decodeJwt, decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { delegatedKeyFor, SIGNING_MARGIN_S } from "../../server/utils/poppy/keys";
import { htuFor, signSessionJwt } from "../../server/utils/poppy/session-jwt";
import type { SessionJwtClaims } from "../../server/utils/poppy/session-jwt";
import { createMockCompany, expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import { fakeClock } from "./helpers/clock";
import { resolveNoAgent, testDeps } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { insertUser, markAdded } from "./helpers/fixtures";

let env: Awaited<ReturnType<typeof withPoppyEnv>>;
let mock: MockCompany;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(() => expectNoViolations(mock));

async function liveKey() {
  mock = createMockCompany({ resolveAgent: resolveNoAgent });
  const clock = fakeClock();
  const deps = await testDeps(mock, { now: clock.now, sleep: clock.sleep });
  const added = await markAdded(deps, await insertUser(deps.db, "alice"), "mock.test");
  return { deps, added, key: await delegatedKeyFor(deps, added), nowS: Math.floor(clock.now() / 1000) };
}

function claimsFor(sub: string, iat: number): SessionJwtClaims {
  return {
    iss: "https://agent.test/poppy/agent.json",
    aud: "https://mock.test",
    sid: "sid_0123456789abcdefghij",
    sub,
    htm: "POST",
    htu: htuFor("https://api.mock.test/poppy/conversations?wait=20#frag"),
    iat,
    jti: "jti_0123456789abcdefghij",
  };
}

describe("signSessionJwt", () => {
  it("signs the header and claims the spec names, with the delegated key", async () => {
    const { added, key, nowS } = await liveKey();
    const claims = claimsFor(added.companyUserId!, nowS);
    const jwt = signSessionJwt(key, claims);

    expect(decodeProtectedHeader(jwt)).toEqual({
      typ: "poppy-session+jwt",
      alg: "ES256",
      kid: key.thumbprint,
      poppy_dlg: key.delegation,
    });
    expect(decodeJwt(jwt)).toEqual({
      iss: "https://agent.test/poppy/agent.json",
      aud: "https://mock.test",
      sid: "sid_0123456789abcdefghij",
      sub: added.companyUserId,
      htm: "POST",
      htu: "https://api.mock.test/poppy/conversations",
      iat: nowS,
      jti: "jti_0123456789abcdefghij",
    });
    const verified = await jwtVerify(jwt, await importJWK(key.publicJwk, "ES256"), {
      typ: "poppy-session+jwt",
      algorithms: ["ES256"],
      currentDate: new Date(nowS * 1000),
    });
    expect(verified.payload.sub).toBe(added.companyUserId);
  });

  it("refuses to sign within the signing margin of the delegation's exp", async () => {
    const { added, key } = await liveKey();
    expect(() => signSessionJwt(key, claimsFor(added.companyUserId!, key.exp - SIGNING_MARGIN_S - 1))).not.toThrow();
    expect(() => signSessionJwt(key, claimsFor(added.companyUserId!, key.exp - SIGNING_MARGIN_S))).toThrow(RangeError);
    expect(() => signSessionJwt(key, claimsFor(added.companyUserId!, key.exp + 1))).toThrow(RangeError);
  });
});

describe("htuFor", () => {
  it("drops the query and the fragment", () => {
    expect(htuFor("https://api.mock.test/poppy/conversations/c1/events?cursor=e1&wait=25#x"))
      .toBe("https://api.mock.test/poppy/conversations/c1/events");
    expect(htuFor(new URL("http://localhost:4010/poppy/conversations"))).toBe("http://localhost:4010/poppy/conversations");
  });
});
