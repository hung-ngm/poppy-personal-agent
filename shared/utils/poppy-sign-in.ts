import type { PoppySignInErrorCode, PoppySignInState } from "../types/poppy";

const DECLINED = new Set(["access_denied", "cancelled", "no_scope_granted"]);
const REFUSED = new Set(["invalid_client", "unauthorized_client"]);

const MESSAGES: Record<PoppySignInErrorCode, (domain: string) => string> = {
  sign_in_unsupported: (domain) => `${domain} does not offer sign-in to Personal Agents.`,
  sign_in_refused: (domain) => `${domain} refused sign-in from this Personal Agent. Continue signed out.`,
  sign_in_declined: (domain) => `The user declined to sign in to ${domain}. Do not ask again unless the user asks.`,
  sign_in_failed: (domain) => `Sign-in to ${domain} did not finish. The user can try again later.`,
  sign_in_expired: (domain) => `The sign-in link for ${domain} expired before the user used it.`,
  signed_out: (domain) => `The user's ${domain} account is signed out. Sign in again only if the user asks.`,
  account_choice_needed: (domain) => `The user has several ${domain} accounts. Ask which one to use, then pass its id as account.`,
  scope_not_granted: (domain) => `${domain} did not grant the access this request needs.`,
  scope_unknown: (domain) => `${domain} does not offer that access.`,
  company_unavailable: (domain) => `${domain} could not be reached. Try again later.`,
};

export function signInError(code: PoppySignInErrorCode, domain: string): { status: "error"; code: PoppySignInErrorCode; message: string } {
  return { status: "error", code, message: MESSAGES[code](domain) };
}

export function signInOutcome(state: Pick<PoppySignInState, "status" | "errorCode">): PoppySignInErrorCode | null {
  if (state.status === "completed" || state.status === "pending") return null;
  if (state.status === "expired") return "sign_in_expired";
  const code = state.errorCode ?? "";
  if (DECLINED.has(code)) return "sign_in_declined";
  if (REFUSED.has(code)) return "sign_in_refused";
  if (code === "exchange_failed") return "company_unavailable";
  if (code === "sign_in_unsupported") return "sign_in_unsupported";
  return "sign_in_failed";
}
