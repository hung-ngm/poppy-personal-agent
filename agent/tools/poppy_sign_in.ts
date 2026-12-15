import { defineTool } from "eve/tools";
import { z } from "zod";
import type { PoppyAccountSummary, PoppySignInErrorCode, PoppySignInState, PoppyToolResult } from "../../shared/types/poppy.js";
import { notLinkedResult, poppyCallScope, readPoppySignIn, requestPoppySignIn } from "../lib/poppy-internal.js";
import { awaitUser } from "../lib/poppy-wait.js";

const POPPY_SIGN_IN_DESCRIPTION = "Ask the user to sign in to an Added Company on that Company's own page, "
  + "so later Poppy calls can use their account there. "
  + "Pass the scopes the task needs, for example orders:read. "
  + "The call waits while the user signs in or declines, then returns the account. "
  + "If the wait ends first, it returns needs_user with the page link to give the user. "
  + "Never ask the user for a password, a one-time code, or a token: the user types those only on the Company's page. "
  + "For an account that is signed out, call this tool only after the user asked to sign in again.";

const DECLINED = new Set(["access_denied", "cancelled", "no_scope_granted"]);
const REFUSED = new Set(["invalid_client", "unauthorized_client"]);

const MESSAGES: Record<Exclude<PoppySignInErrorCode, "signed_out" | "account_choice_needed" | "scope_not_granted" | "scope_unknown" | "sign_in_unsupported">, (domain: string) => string> = {
  sign_in_declined: (domain) => `The user declined to sign in to ${domain}. Do not ask again unless the user asks.`,
  sign_in_refused: (domain) => `${domain} refused sign-in from this Personal Agent. Continue signed out.`,
  sign_in_failed: (domain) => `Sign-in to ${domain} did not finish. The user can try again later.`,
  sign_in_expired: (domain) => `The sign-in link for ${domain} expired before the user used it.`,
  company_unavailable: (domain) => `${domain} could not be reached. Try again later.`,
};

function settledResult(company: string, state: PoppySignInState): PoppyToolResult<PoppyAccountSummary> | undefined {
  if (state.status === "completed" && state.account) return { status: "ok", company, data: state.account, companyText: [] };
  if (state.status === "pending") return undefined;
  const code = state.status === "expired"
    ? "sign_in_expired"
    : DECLINED.has(state.errorCode ?? "")
      ? "sign_in_declined"
      : REFUSED.has(state.errorCode ?? "")
        ? "sign_in_refused"
        : state.errorCode === "exchange_failed" ? "company_unavailable" : "sign_in_failed";
  return { status: "error", code, message: MESSAGES[code](company) };
}

export default defineTool({
  description: POPPY_SIGN_IN_DESCRIPTION,
  inputSchema: z.object({
    company: z.string().min(1).max(253).describe("Domain of the Added Company, as poppy_companies lists it."),
    scopes: z.array(z.string().min(1).max(200)).min(1).max(20).describe("Scopes the task needs, as the Company's API lists them."),
    account: z.string().max(64).optional()
      .describe("An account id from poppy_companies to sign in again or extend, or new for another account. Leave it out otherwise."),
  }),
  async execute(input, ctx): Promise<PoppyToolResult<PoppyAccountSummary>> {
    const scope = poppyCallScope(ctx);
    if (!scope) return notLinkedResult();

    const answer = await requestPoppySignIn(scope, input);
    if (answer.status !== "park") return answer;

    const waited = await awaitUser(ctx, { act: "sign_in", id: answer.signInId, url: answer.url });
    if (waited !== "settled") return waited;

    const state = await readPoppySignIn(scope.userId, answer.signInId);
    if ("status" in state && state.status === "error") return state;
    return settledResult(input.company, state as PoppySignInState) ?? { status: "needs_user", act: "sign_in", url: answer.url };
  },
});
