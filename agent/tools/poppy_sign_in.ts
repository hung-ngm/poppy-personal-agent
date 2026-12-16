import { defineTool } from "eve/tools";
import { z } from "zod";
import type { PoppyAccountSummary, PoppySignInState, PoppyToolResult } from "../../shared/types/poppy.js";
import { signInError, signInOutcome } from "../../shared/utils/poppy-sign-in.js";
import { notLinkedResult, poppyCallScope, readPoppySignIn, requestPoppySignIn } from "../lib/poppy-internal.js";
import { awaitUser } from "../lib/poppy-wait.js";

const POPPY_SIGN_IN_DESCRIPTION = "Ask the user to sign in to an Added Company on that Company's own page, "
  + "so later Poppy calls can use their account there. "
  + "Pass the scopes the task needs, for example orders:read. "
  + "The call waits while the user signs in or declines, then returns the account. "
  + "If the wait ends first, it returns needs_user with the page link to give the user. "
  + "Never ask the user for a password, a one-time code, or a token: the user types those only on the Company's page. "
  + "After the user signed out of an account, this returns signed_out instead of a sign-in page. "
  + "Set userAskedAgain only when the user asked in this chat to sign in to that Company again.";

function settledResult(company: string, state: PoppySignInState): PoppyToolResult<PoppyAccountSummary> | undefined {
  if (state.status === "completed" && state.account) return { status: "ok", company, data: state.account, companyText: [] };
  const code = signInOutcome(state);
  return code === null ? undefined : signInError(code, company);
}

export default defineTool({
  description: POPPY_SIGN_IN_DESCRIPTION,
  inputSchema: z.object({
    company: z.string().min(1).max(253).describe("Domain of the Added Company, as poppy_companies lists it."),
    scopes: z.array(z.string().min(1).max(200)).min(1).max(20).describe("Scopes the task needs, as the Company's API lists them."),
    account: z.string().max(64).optional()
      .describe("An account id from poppy_companies to sign in again or extend, or new for another account. Leave it out otherwise."),
    userAskedAgain: z.boolean().optional()
      .describe("True only when the user asked in this chat to sign in again after signing out. Leave it out otherwise."),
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
