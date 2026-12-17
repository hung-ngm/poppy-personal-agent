import { eq } from "drizzle-orm";
import { poppyAccounts, poppyCompanies, poppySignIns } from "../../../server/db/schema/poppy";
import type { AccountRow, AddedCompanyRow, SignInRow } from "../../../server/db/schema/poppy";
import type { PoppyDb, PoppyDeps } from "../../../server/utils/poppy/deps";
import type { SafeAnswer, SafeFetch, SafeRequest } from "../../../server/utils/poppy/fetch";
import { companyRequest } from "../../../server/utils/poppy/engine";
import type { CompanyAnswer } from "../../../server/utils/poppy/engine";
import { finishSignIn, openSignIn, startSignIn } from "../../../server/utils/poppy/sign-in";
import type { SignInTarget } from "../../../server/utils/poppy/sign-in";
import type { MockCompany } from "../mock-company";
import { SHOP_PATH } from "../mock-company/api";
import type { MockAccount } from "../mock-company/authorization-server";
import type { MockKnobs } from "../mock-company/knobs";
import { fakeClock } from "./clock";
import type { FakeClock } from "./clock";
import { companyWithAgent, mockFetch } from "./deps";
import { insertUser, markAdded } from "./fixtures";

export const LOGIN_SESSION = "login-session-alice";

export type Interceptor = (request: SafeRequest, send: SafeFetch) => Promise<SafeAnswer>;

export type SignInKit = {
  mock: MockCompany;
  deps: PoppyDeps;
  clock: FakeClock;
  alice: string;
  added: AddedCompanyRow;
  intercept(fn: Interceptor | undefined): void;
  open(scopes?: string[], target?: SignInTarget, followUp?: { key: string; tool: "poppy_api_call" | "poppy_message" }): Promise<string>;
  start(signInId: string, options?: { loginSessionId?: string; label?: string | null }): Promise<string>;
  approve(url: string, account?: MockAccount, grant?: string[]): Promise<URL>;
  row(signInId: string): Promise<SignInRow>;
  account(accountId: string): Promise<AccountRow>;
  signIn(options?: { scopes?: string[]; account?: MockAccount; label?: string }): Promise<string>;
  orders(accountId?: string, eveSessionId?: string): Promise<CompanyAnswer>;
};

export async function signInKit(knobs: Partial<MockKnobs> = {}, db?: PoppyDb): Promise<SignInKit> {
  const clock = fakeClock();
  let interceptor: Interceptor | undefined;
  const made = await companyWithAgent({ knobs: { issuer: true, ...knobs }, clock, overrides: db === undefined ? {} : { db } });
  const real = mockFetch(made.mock);
  made.deps.fetch = (request) => (interceptor ? interceptor(request, real) : real(request));
  const { deps, mock } = made;
  const alice = await insertUser(deps.db, "alice");
  const added = await markAdded(deps, alice, "mock.test");

  const kit: SignInKit = {
    mock,
    deps,
    clock,
    alice,
    added,
    intercept: (fn) => {
      interceptor = fn;
    },
    async open(scopes = ["orders:read"], target = { kind: "new" }, followUp) {
      const opened = await openSignIn(deps, { userId: alice, addedCompanyId: added.id, scopes, target, source: "challenge", followUp });
      if ("error" in opened) throw new Error(opened.error);
      return opened.signInId;
    },
    async start(signInId, options = {}) {
      const answer = await startSignIn(deps, {
        userId: alice,
        loginSessionId: options.loginSessionId ?? LOGIN_SESSION,
        signInId,
        label: options.label ?? null,
      });
      if (!("authorizationUrl" in answer)) throw new Error(`start answered ${answer.status}`);
      return answer.authorizationUrl;
    },
    async approve(url, account = "personal", grant) {
      return new URL(await mock.auth.approve(url, { decision: "approve", account, grant }));
    },
    async row(signInId) {
      const [row] = await deps.db.select().from(poppySignIns).where(eq(poppySignIns.id, signInId));
      return row!;
    },
    async account(accountId) {
      const [row] = await deps.db.select().from(poppyAccounts).where(eq(poppyAccounts.id, accountId));
      return row!;
    },
    async signIn(options = {}) {
      const id = await kit.open(options.scopes);
      const location = await kit.approve(await kit.start(id, { label: options.label ?? null }), options.account);
      const answer = await finishSignIn(deps, { userId: alice, loginSessionId: LOGIN_SESSION, query: Object.fromEntries(location.searchParams) });
      if (answer.kind !== "page") throw new Error(`the callback answered ${answer.message}`);
      const row = await kit.row(id);
      if (row.status !== "completed" || row.accountId === null) throw new Error(`the sign-in ended ${row.status} ${row.errorCode}`);
      return row.accountId;
    },
    async orders(accountId, eveSessionId = "eve_1") {
      const [company] = await deps.db.select().from(poppyCompanies).where(eq(poppyCompanies.id, added.companyId!));
      const shop = `${mock.hosts.scheme}//${mock.hosts.api}${SHOP_PATH}`;
      return companyRequest(deps, {
        step: "api_call",
        method: "GET",
        url: { base: shop, path: "/orders" },
        resend: "never",
        company: "mock.test",
        userId: alice,
        target: {
          scope: { userId: alice, addedCompanyId: added.id, eveSessionId, accountId: null },
          company: company!,
          companyUserId: added.companyUserId!,
          apiOperation: { serverUrl: shop, pathTemplate: "/orders" },
        },
        ...(accountId === undefined ? {} : { auth: { kind: "account" as const, accountId } }),
      });
    },
  };
  return kit;
}
