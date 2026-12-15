import { eq } from "drizzle-orm";
import { poppyAccounts, poppySignIns } from "../../../server/db/schema/poppy";
import type { AccountRow, AddedCompanyRow, SignInRow } from "../../../server/db/schema/poppy";
import type { PoppyDeps } from "../../../server/utils/poppy/deps";
import type { SafeAnswer, SafeFetch, SafeRequest } from "../../../server/utils/poppy/fetch";
import { openSignIn, startSignIn } from "../../../server/utils/poppy/sign-in";
import type { SignInTarget } from "../../../server/utils/poppy/sign-in";
import type { MockCompany } from "../mock-company";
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
};

export async function signInKit(knobs: Partial<MockKnobs> = {}): Promise<SignInKit> {
  const clock = fakeClock();
  let interceptor: Interceptor | undefined;
  const made = await companyWithAgent({ knobs: { issuer: true, ...knobs }, clock });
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
  };
  return kit;
}
