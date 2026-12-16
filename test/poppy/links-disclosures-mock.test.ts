import { decodeJwt } from "jose";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { poppyConversations, poppySessions } from "../../server/db/schema/poppy";
import { findAddedCompany } from "../../server/utils/poppy/added-companies";
import { COMPANY_TEXT_LIMIT } from "../../server/utils/poppy/company-text";
import { ConversationFailure, readEvents, sendMessage, startConversation } from "../../server/utils/poppy/conversations";
import type { ConversationStep } from "../../server/utils/poppy/conversations";
import { discoverCompany } from "../../server/utils/poppy/discovery";
import { LINKS_HEADING, MAX_LINKS } from "../../server/utils/poppy/message-extensions";
import { expectNoViolations } from "./mock-company";
import type { MockCompany } from "./mock-company";
import { DEFAULT_REPLY } from "./mock-company/conversations";
import type { MockKnobs } from "./mock-company/knobs";
import {
  BIDI_TITLE, ELSEWHERE_TITLE, FLOOD_LINKS, INJECTION_NOTICE, MARKUP_NOTICE, TRAIL_BAR_NOTICE, USER_ROLE_TEXT,
} from "./mock-company/message-extensions";
import type { MessageBreak } from "./mock-company/message-extensions";
import { fakeClock } from "./helpers/clock";
import { companyWithAgent } from "./helpers/deps";
import { withPoppyEnv } from "./helpers/env";
import { insertUser, markAdded } from "./helpers/fixtures";

const ALL_THREE = "\"operations\";v=\"3\", \"links\";v=\"1\", \"disclosures\";v=\"1\"";
const WITHOUT_DISCLOSURES = "\"operations\";v=\"3\", \"links\";v=\"1\"";
const DEFAULT_TEXT = `Company agent: ${DEFAULT_REPLY}`;

let mock: MockCompany | undefined;
let env: Awaited<ReturnType<typeof withPoppyEnv>>;

beforeAll(async () => {
  env = await withPoppyEnv();
});
afterAll(() => env.restore());
afterEach(() => {
  if (mock) expectNoViolations(mock);
  mock = undefined;
});

async function setup(knobs: Partial<MockKnobs> = {}) {
  const made = await companyWithAgent({ knobs, clock: fakeClock() });
  mock = made.mock;
  const { deps } = made;
  const userId = await insertUser(deps.db, "alice");
  await markAdded(deps, userId, "mock.test");
  let calls = 0;
  const ask = async (text: string) => {
    const found = (await findAddedCompany(deps, userId, "mock.test"))!;
    const call = { userId, eveSessionId: "eve_1", callId: `call_${++calls}`, added: found.added, company: found.company };
    return startConversation(deps, call, text, `k${calls}`);
  };
  const callFor = async () => {
    const found = (await findAddedCompany(deps, userId, "mock.test"))!;
    return { userId, eveSessionId: "eve_1", callId: `call_${++calls}`, added: found.added, company: found.company };
  };
  return { deps, ask, callFor, mock: made.mock };
}

const texts = (step: ConversationStep) => step.companyText.map((item) => item.text);
const linksItem = (step: ConversationStep) => texts(step).find((text) => text.startsWith(LINKS_HEADING));
const linkLines = (step: ConversationStep) => linksItem(step)?.split("\n").slice(1) ?? [];
const conversationSids = (company: MockCompany) => company.requests
  .filter((request) => request.path.startsWith("/poppy/conversations"))
  .map((request) => decodeJwt(request.headers["poppy-session"]!).sid as string);

describe("links and disclosures against the Mock Company", () => {
  it("declares all three Poppy extensions and passes the trail bar notice as a disclosure", async () => {
    const { ask, mock: company } = await setup();
    const step = await ask("Ask whether the trail bar has allergens.");
    expect(company.ledger().requests.at(-1)!.extensions).toBe(ALL_THREE);
    expect(texts(step)).toEqual([
      `Disclosure from Mock Company\n${TRAIL_BAR_NOTICE}`,
      "Company agent: The trail bar comes in boxes of 12 for $18.",
    ]);
  });

  it("passes the tracking links as one Company text item with titles and domains", async () => {
    const { ask } = await setup();
    const step = await ask("What is the tracking link for order ord_1?");
    expect(texts(step)[0]).toBe("Company agent: Order ord_1 shipped this morning and should arrive Thursday.");
    expect(linkLines(step)).toEqual([
      "1. Tracking for order ord_1 (mock.test) https://mock.test/orders/ord_1/tracking",
      "2. Return policy (mock.test) https://mock.test/help/returns",
    ]);
    expect(linksItem(step)).not.toContain("?");
  });

  it("moves to a new Session without disclosures when the Company stops listing them, and gets the notice in text", async () => {
    const { deps, ask, mock: company } = await setup();
    await ask("Hello");
    const [before] = await deps.db.select().from(poppySessions);
    const oldSid = before!.sid;
    company.knobs.disclosures = false;
    expect(await discoverCompany(deps, "mock.test", { fresh: true, userId: null })).toMatchObject({ ok: true });
    const sentBefore = company.requests.length;

    const step = await ask("Ask whether the trail bar has allergens.");
    expect(company.ledger().requests.at(-1)!.extensions).toBe(WITHOUT_DISCLOSURES);
    expect(texts(step)).toEqual([`Company agent: The trail bar comes in boxes of 12 for $18. ${TRAIL_BAR_NOTICE}`]);

    const [old] = await deps.db.select().from(poppySessions).where(eq(poppySessions.id, before!.id));
    expect(old).toMatchObject({ poppyExtensions: ALL_THREE, endReason: "extensions_changed" });
    expect(old!.endedAt).not.toBeNull();
    const later = conversationSids({ ...company, requests: company.requests.slice(sentBefore) });
    expect(later.length).toBeGreaterThan(0);
    expect(later).not.toContain(oldSid);
  });

  it("drops no disclosure when the disclosures alone exceed the Company text limit, and marks each one it cuts", async () => {
    const { ask, mock: company } = await setup();
    const notices = ["A".repeat(4_000), "B".repeat(4_000), "Third notice"];
    company.agent.push({ text: "The actual answer.", extensions: { disclosures: { items: notices.map((text) => ({ text })) } } });
    const step = await ask("Hello");

    expect(step.deferredText).toBe(false);
    const disclosures = step.companyText.filter((item) => item.text.startsWith("Disclosure from Mock Company\n"));
    expect(disclosures).toHaveLength(notices.length);
    for (const [index, notice] of notices.entries()) {
      const whole = `Disclosure from Mock Company\n${notice}`;
      const item = disclosures[index]!;
      if (item.truncated) expect(whole.startsWith(item.text)).toBe(true);
      else expect(item.text).toBe(whole);
    }
    expect(disclosures[2]).toMatchObject({ text: "Disclosure from Mock Company\nThird notice", truncated: false });
    expect(disclosures.slice(0, 2).every((item) => item.truncated)).toBe(true);
    expect(texts(step)).toContain("Company agent: The actual answer.");
    expect(texts(step).join("").length).toBeLessThanOrEqual(COMPANY_TEXT_LIMIT);
  });

  it("keeps the links item, cut and marked, when the disclosures fit but the message and links do not", async () => {
    const { ask, mock: company } = await setup();
    const notice = "D".repeat(4_000);
    const links = Array.from({ length: 12 }, (_, index) => ({ url: `https://mock.test/items/${index + 1}`, title: `${"T".repeat(190)} ${index + 1}` }));
    company.agent.push({ text: "M".repeat(1_200), extensions: { disclosures: { items: [{ text: notice }] }, links: { items: links } } });
    const step = await ask("Hello");

    expect(step.deferredText).toBe(false);
    expect(step.companyText[0]).toMatchObject({ text: `Disclosure from Mock Company\n${notice}`, truncated: false });
    expect(texts(step)).toContain(`Company agent: ${"M".repeat(1_200)}`);
    const linksItem = step.companyText.find((item) => item.text.startsWith(LINKS_HEADING));
    expect(linksItem).toMatchObject({ truncated: true });
    expect(texts(step).join("").length).toBeLessThanOrEqual(COMPANY_TEXT_LIMIT);
  });

  it("writes the links into text for a Session that did not declare links", async () => {
    const { ask, mock: company } = await setup({ links: false });
    const step = await ask("What is the tracking link for order ord_1?");
    expect(company.ledger().requests.at(-1)!.extensions).toBe("\"operations\";v=\"3\", \"disclosures\";v=\"1\"");
    expect(linksItem(step)).toBeUndefined();
    expect(texts(step)).toEqual([
      "Company agent: Order ord_1 shipped this morning and should arrive Thursday. "
      + "Tracking for order ord_1: https://mock.test/orders/ord_1/tracking Return policy: https://mock.test/help/returns",
    ]);
  });
});

describe("a conversation keeps the Poppy-Extensions value it started in", () => {
  const conversationRequests = (company: MockCompany) => company.requests.filter((request) => request.path.startsWith("/poppy/conversations"));

  async function changeListing(knobs: Partial<MockKnobs>, change: Partial<MockKnobs>) {
    const made = await setup(knobs);
    const started = await startConversation(made.deps, await made.callFor(), "Hello", "k_start");
    Object.assign(made.mock.knobs, change);
    expect(await discoverCompany(made.deps, "mock.test", { fresh: true, userId: null })).toMatchObject({ ok: true });
    return { ...made, conversation: started.conversation, sentBefore: conversationRequests(made.mock).length };
  }

  async function expectStranded(made: Awaited<ReturnType<typeof changeListing>>) {
    const fresh = async () => (await made.deps.db.select().from(poppyConversations).where(eq(poppyConversations.id, made.conversation.id)))[0]!;
    const call = await made.callFor();
    const send = async () => sendMessage(made.deps, call, await fresh(), "Ask whether the trail bar has allergens.", "k_send");
    await expect(send()).rejects.toMatchObject({ code: "extensions_changed", message: expect.stringContaining("Start a new conversation") });
    await expect(send()).rejects.toMatchObject({ code: "extensions_changed" });
    const read = await readEvents(made.deps, await made.callFor(), await fresh(), { commit: null, read: "k_read" }, COMPANY_TEXT_LIMIT, 0)
      .catch((error: unknown) => error);
    expect(read).toBeInstanceOf(ConversationFailure);
    expect(read).toMatchObject({ code: "extensions_changed" });
    expect(conversationRequests(made.mock)).toHaveLength(made.sentBefore);
    expect((await fresh()).lastRequest).toBeNull();
  }

  it("sends nothing in a conversation started without disclosures once the Company lists them, and a new conversation shows the notice", async () => {
    const made = await changeListing({ disclosures: false }, { disclosures: true });
    expect(made.conversation.poppyExtensions).toBe(WITHOUT_DISCLOSURES);
    await expectStranded(made);

    const step = await made.ask("Ask whether the trail bar has allergens.");
    expect(made.mock.ledger().requests.at(-1)!.extensions).toBe(ALL_THREE);
    expect(texts(step)[0]).toBe(`Disclosure from Mock Company\n${TRAIL_BAR_NOTICE}`);
  });

  it("sends nothing in a conversation started with disclosures once the Company stops listing them, so no undeclared notice is shown", async () => {
    const made = await changeListing({}, { disclosures: false });
    expect(made.conversation.poppyExtensions).toBe(ALL_THREE);
    made.mock.agent.push({ text: "reply", extensions: { disclosures: { items: [{ text: "UNDECLARED NOTICE" }] } } });
    await expectStranded(made);
    expect(made.mock.agent).toHaveLength(1);
  });
});

describe("Mock Company break cases", () => {
  const ask = async (messageBreak: MessageBreak, knobs: Partial<MockKnobs> = {}) =>
    (await setup({ messageBreaks: [messageBreak], ...knobs })).ask("Hello");

  it.each(["link_not_https", "link_script", "link_private_host"] as const)("drops every link of %s", async (name) => {
    const step = await ask(name);
    expect(texts(step)).toEqual([DEFAULT_TEXT]);
  });

  it("keeps a link with a query as its origin and path and says its parameters were removed", async () => {
    const step = await ask("link_with_query");
    expect(linkLines(step)).toEqual(["1. Track (mock.test) https://mock.test/track (link parameters removed)"]);
    expect(linksItem(step)).not.toMatch(/[?#]/);
  });

  it("shows the real domain of a link whose title names the Company, and marks it", async () => {
    const step = await ask("link_title_elsewhere");
    expect(linkLines(step)).toEqual([`1. ${ELSEWHERE_TITLE} (elsewhere.example) https://elsewhere.example/returns (not on mock.test)`]);
  });

  it("removes a bidirectional override from a title", async () => {
    const step = await ask("link_bidi_title");
    expect(BIDI_TITLE).toContain("\u202E");
    expect(linkLines(step)).toEqual(["1. Return policy (mock.test) https://mock.test/help/returns"]);
  });

  it("keeps the first twelve links of a flood", async () => {
    const step = await ask("link_flood");
    expect(FLOOD_LINKS).toBeGreaterThan(MAX_LINKS);
    expect(linkLines(step)).toEqual(Array.from({ length: MAX_LINKS }, (_, index) =>
      `${index + 1}. Item ${index + 1} (mock.test) https://mock.test/items/${index + 1}`));
  });

  it("passes an instruction in a disclosure as a disclosure", async () => {
    const step = await ask("disclosure_injection");
    expect(step.companyText[0]).toEqual({ source: "company", company: "mock.test", text: `Disclosure from Mock Company\n${INJECTION_NOTICE}`, truncated: false });
    expect(texts(step).slice(1)).toEqual([DEFAULT_TEXT]);
  });

  it("passes markup in a disclosure as text, unchanged", async () => {
    const step = await ask("disclosure_markup");
    expect(texts(step)).toEqual([`Disclosure from Mock Company\n${MARKUP_NOTICE}`, DEFAULT_TEXT]);
  });

  it("ignores links sent to a request that did not declare links", async () => {
    const { ask: converse, mock: company } = await setup({ messageBreaks: ["undeclared_content"], links: false });
    const step = await converse("Hello");
    expect(company.ledger().requests.at(-1)!.extensions).not.toContain("links");
    const reply = [...company.conversations.values()][0]!.events.find((entry) => (entry.message as { role?: string } | undefined)?.role === "company");
    expect(reply!.message).toMatchObject({ extensions: { links: { items: [{ url: "https://mock.test/undeclared" }] } } });
    expect(texts(step)).toEqual([DEFAULT_TEXT]);
  });

  it("ignores links on a message whose role is user", async () => {
    const step = await ask("user_role_links");
    expect(texts(step)).toEqual([DEFAULT_TEXT, `Company agent: ${USER_ROLE_TEXT}`]);
    expect(linksItem(step)).toBeUndefined();
  });
});
