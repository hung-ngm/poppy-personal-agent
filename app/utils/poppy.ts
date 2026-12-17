import type { PoppyAct } from "#shared/types/poppy";
import type { AuthorizationChallengeState } from "~/composables/chat/useAuthorizationChallenges";
import { signInProvider } from "~/utils/connector";

const ACT_PAGE = /^\/poppy\/(add|sign-in|approve)\/([A-Za-z0-9_-]+)$/;
const ACTS_BY_PAGE: Record<string, PoppyAct> = { "add": "add", "sign-in": "sign_in", "approve": "approval" };

export function poppyActFromUrl(url: string | undefined): { act: PoppyAct; id: string } | undefined {
  if (!url) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  }
  catch {
    return undefined;
  }
  const page = ACT_PAGE.exec(parsed.pathname);
  const act = page && ACTS_BY_PAGE[page[1]!];
  return act ? { act, id: page[2]! } : undefined;
}

export function isPoppyChallenge(challenge: AuthorizationChallengeState): boolean {
  return signInProvider(challenge.name) === "poppy" && poppyActFromUrl(challenge.url) !== undefined;
}

export type PoppyAddDecision = "added" | "declined";

export async function decidePoppyAdd(id: string, decision: PoppyAddDecision): Promise<PoppyAddDecision> {
  const route = decision === "added" ? "confirm" : "decline";
  const response = await $fetch<{ status: PoppyAddDecision }>(`/api/poppy/add/${id}/${route}`, { method: "POST" });
  return response.status;
}
