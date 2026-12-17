import { vi } from "vitest";
import { callApi, searchApi } from "../../../server/utils/poppy/api-call";
import { findAddedCompany, listCompaniesForTool, proposeCompany } from "../../../server/utils/poppy/added-companies";
import type { PoppyDeps } from "../../../server/utils/poppy/deps";
import { listOperationsForModel, operationResult } from "../../../server/utils/poppy/operation-view";
import { readSignInState, requestSignIn } from "../../../server/utils/poppy/sign-in";
import { isPoppyCallbackUrl, storeCallbackUrl, waitState } from "../../../server/utils/poppy/waits";
import type { OperationState, PoppyAct, PoppyApiCallInput, PoppyCallScope } from "../../../shared/types/poppy";

export const TEST_INTERNAL_SECRET = "internal-test-secret";

export type InternalCall = { method: string; path: string; query: Record<string, string>; body: Record<string, unknown> | undefined };

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

export function serveInternalApi(deps: PoppyDeps | null): InternalCall[] {
  const calls: InternalCall[] = [];
  vi.stubEnv("INTERNAL_API_SECRET", TEST_INTERNAL_SECRET);
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const call: InternalCall = { method, path: url.pathname, query: Object.fromEntries(url.searchParams), body };
    calls.push(call);
    if (new Headers(init.headers).get("authorization") !== `Bearer ${TEST_INTERNAL_SECRET}`) return json(401, {});
    if (!deps) return json(503, { data: { code: "poppy_not_configured" } });

    const path = url.pathname.replace(/^\/api\/internal\/poppy\//, "");
    const wait = /^waits\/(add|sign_in|approval)\/([^/]+)(\/callback-url)?$/.exec(path);
    if (method === "GET" && path === "companies") return json(200, await listCompaniesForTool(deps, call.query.userId!));
    if (method === "POST" && path === "companies/propose") {
      const { domain, userId, eveSessionId, callId } = body as Record<string, string>;
      return json(200, await proposeCompany(deps, { userId: userId!, eveSessionId: eveSessionId!, callId: callId! }, domain!));
    }
    if (method === "POST" && (path === "api/search" || path === "api/call")) {
      const { userId, eveSessionId, callId, ...input } = body as PoppyCallScope & PoppyApiCallInput;
      const scope = { userId, eveSessionId, callId };
      return json(200, path === "api/search" ? await searchApi(deps, scope, input) : await callApi(deps, scope, input));
    }
    if (method === "POST" && path === "sign-ins") {
      const { userId, eveSessionId, callId, company, scopes, account } = body as PoppyCallScope & { company: string; scopes: string[]; account?: string };
      return json(200, await requestSignIn(deps, { userId, eveSessionId, callId }, { company, scopes, account }));
    }
    const signIn = /^sign-ins\/([^/]+)$/.exec(path);
    if (method === "GET" && signIn) {
      const state = await readSignInState(deps, call.query.userId!, decodeURIComponent(signIn[1]!));
      return state ? json(200, state) : json(404, {});
    }
    if (method === "GET" && path === "operations") {
      const { userId, company, state, limit } = call.query;
      const found = company === undefined ? null : await findAddedCompany(deps, userId!, company);
      if (company !== undefined && !found) return json(200, { status: "error", code: "company_not_added", message: "not added" });
      const query = { userId: userId!, company, state: state as OperationState | undefined, limit: Number(limit ?? 20) };
      const { operations, companyText } = await listOperationsForModel(deps, query, found?.added.id ?? null);
      return json(200, { status: "ok", company: found?.company.domain ?? null, data: { operations }, companyText });
    }
    const result = /^operations\/([^/]+)\/result$/.exec(path);
    if (method === "GET" && result) {
      const answer = await operationResult(deps, call.query.userId!, decodeURIComponent(result[1]!));
      return answer ? json(200, answer) : json(404, {});
    }
    if (method === "GET" && wait && !wait[3]) {
      const state = await waitState(deps, wait[1] as PoppyAct, wait[2]!, call.query.userId!);
      return state ? json(200, state) : json(404, {});
    }
    if (method === "PUT" && wait?.[3]) {
      const input = body as { userId: string; eveSessionId: string; callId: string; callbackUrl: string };
      if (!isPoppyCallbackUrl(deps.config, input.callbackUrl)) return json(400, {});
      const prompt = await storeCallbackUrl(deps, { ...input, act: wait[1] as PoppyAct, id: wait[2]! });
      return prompt ? json(200, prompt) : json(404, {});
    }
    return json(404, {});
  }));
  return calls;
}
