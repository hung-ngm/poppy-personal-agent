---
status: proposed
---

# Waits on the User are Eve interactive authorizations, and the record lives in the engine

An Eve tool call must wait while the User approves or signs in on a Nitro page, and the two run in different Vercel services. The tool call waits as an Eve interactive authorization, the mechanism Connect sign-ins already use. The Nitro route that settles the act fetches the callback URL under `/eve/v1/` to wake the call. One table, `poppy_waits`, holds each parked call's callback URL, deadline, and call id, so several calls can watch one record. The Approval or sign-in record lives in the engine's tables and stays valid whether or not a call is waiting on it.

The status is proposed until a prototype confirms the path with a wait that is not an OAuth sign-in, including one redeploy during the wait.

## Considered options

- A workflow webhook URL. In production the URL routes to the `web` service, which does not serve it.
- `resumeHook` called from Nitro. Eve's docs limit `resumeHook` to Eve routes and steps.
- A loop of durable sleeps that polls the internal API. This option works and stays the fallback. It adds the poll interval as latency.

## Consequences

The callback URL is a bearer secret that also appears in the session stream, so the wake carries no authority. The engine decides from its own tables. A message from the app user withdraws a pending wait, and Eve may end the call without running the tool body again. The Eve agent therefore finds open requests through the `poppy_companies` tool on a later turn. After an Approval, the approve route sends the stored request itself, so an Operation never depends on a parked call. A parked call is pinned to the deployment that started it, so the wait is capped at one hour and deployment retention must exceed that cap.
