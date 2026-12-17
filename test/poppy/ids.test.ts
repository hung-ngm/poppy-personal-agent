import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { idempotencyKeyFor, newCompanyUserId, newLocalId, PROTOCOL_ID, randomToken, requestIdFor } from "../../server/utils/poppy/ids";

const key = new Uint8Array(randomBytes(32));
const call = { eveSessionId: "eve_session_1", callId: "call_1" };
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("ids", () => {
  it("makes 10,000 distinct Company User IDs in the id alphabet", () => {
    const ids = Array.from({ length: 10_000 }, () => newCompanyUserId());
    expect(new Set(ids).size).toBe(10_000);
    for (const id of ids) {
      expect(id).toMatch(/^usr_[A-Za-z0-9_-]{22}$/);
      expect(id).toMatch(PROTOCOL_ID);
    }
  });

  it("makes random tokens and local ids of 22 random characters", () => {
    expect(randomToken()).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(newLocalId("pss")).toMatch(/^pss_[A-Za-z0-9_-]{22}$/);
    expect(newLocalId("pss")).not.toBe(newLocalId("pss"));
  });

  it("derives one request id per call and purpose", () => {
    const message = requestIdFor(key, call, "message");
    expect(message).toMatch(/^msg_[A-Za-z0-9_-]{22}$/);
    expect(requestIdFor(key, { ...call }, "message")).toBe(message);
    expect(requestIdFor(key, call, "close")).toMatch(/^cls_[A-Za-z0-9_-]{22}$/);

    const others = [
      requestIdFor(key, { ...call, callId: "call_2" }, "message"),
      requestIdFor(key, { ...call, eveSessionId: "eve_session_2" }, "message"),
      requestIdFor(new Uint8Array(randomBytes(32)), call, "message"),
    ];
    expect(new Set([message, ...others]).size).toBe(4);
    for (const id of [message, ...others]) expect(id).toMatch(PROTOCOL_ID);
  });

  it("derives a stable version 4 UUID per call for the Idempotency-Key", () => {
    const idempotencyKey = idempotencyKeyFor(key, call);
    expect(idempotencyKey).toMatch(UUID_V4);
    expect(idempotencyKeyFor(key, { ...call })).toBe(idempotencyKey);
    expect(idempotencyKeyFor(key, { ...call, callId: "call_2" })).not.toBe(idempotencyKey);
    for (let index = 0; index < 200; index++) {
      expect(idempotencyKeyFor(key, { ...call, callId: `call_${index}` })).toMatch(UUID_V4);
    }
  });
});
