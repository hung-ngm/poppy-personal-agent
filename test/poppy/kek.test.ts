import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PoppyNotConfiguredError, PoppySecretError } from "../../server/utils/poppy/errors";
import { deriveSubkey, openSecret, sealSecret } from "../../server/utils/poppy/kek";
import { newKek, withPoppyEnv } from "./helpers/env";

const CONTEXT = "poppy_keys.private_jwk:01J9TEST";
const PLAINTEXT = "a private key worth guarding";

function caught(run: () => unknown): Error {
  try {
    run();
  }
  catch (error) {
    return error as Error;
  }
  throw new Error("expected a throw");
}

let env: Awaited<ReturnType<typeof withPoppyEnv>>;
beforeEach(async () => {
  env = await withPoppyEnv();
});
afterEach(() => env.restore());

describe("deriveSubkey", () => {
  it("returns 32 bytes, the same for the same info and different for another info", () => {
    const first = deriveSubkey("poppy request id v1");
    expect(first).toHaveLength(32);
    expect(deriveSubkey("poppy request id v1")).toEqual(first);
    expect(deriveSubkey("another purpose")).not.toEqual(first);
  });

  it("changes with the KEK", () => {
    const before = deriveSubkey("poppy request id v1");
    process.env.POPPY_KEK = newKek();
    expect(deriveSubkey("poppy request id v1")).not.toEqual(before);
  });
});

describe("sealSecret and openSecret", () => {
  it("round-trip ASCII and multi-byte text", () => {
    expect(openSecret(sealSecret(PLAINTEXT, CONTEXT), CONTEXT)).toBe(PLAINTEXT);
    const multiByte = "clé 🔑 ключ 鍵";
    expect(openSecret(sealSecret(multiByte, CONTEXT), CONTEXT)).toBe(multiByte);
  });

  it("gives two different envelopes for the same plaintext", () => {
    expect(sealSecret(PLAINTEXT, CONTEXT)).not.toBe(sealSecret(PLAINTEXT, CONTEXT));
  });

  it("refuses another context, a flipped byte, a truncated envelope and a v2 prefix", () => {
    const sealed = sealSecret(PLAINTEXT, CONTEXT);
    const [version, iv, body] = sealed.split(".") as [string, string, string];
    const bytes = Buffer.from(body, "base64url");
    bytes[0] = bytes[0]! ^ 0x01;
    const tampered = [
      () => openSecret(sealed, "poppy_keys.private_jwk:01J9OTHER"),
      () => openSecret(`${version}.${iv}.${bytes.toString("base64url")}`, CONTEXT),
      () => openSecret(sealed.slice(0, -4), CONTEXT),
      () => openSecret(`${version}.${iv}`, CONTEXT),
      () => openSecret(`v2.${iv}.${body}`, CONTEXT),
    ];
    for (const open of tampered) expect(caught(open)).toBeInstanceOf(PoppySecretError);
  });

  it("puts neither the plaintext nor the context in an error message", () => {
    const sealed = sealSecret(PLAINTEXT, CONTEXT);
    const message = caught(() => openSecret(sealed, `${CONTEXT}x`)).message;
    expect(message).not.toContain(PLAINTEXT);
    expect(message).not.toContain(CONTEXT);
  });

  it("throws PoppyNotConfiguredError with a 31-byte KEK, a stray character, or no KEK", () => {
    for (const kek of [Buffer.alloc(31, 7).toString("base64"), `${newKek()}!`, undefined]) {
      if (kek === undefined) delete process.env.POPPY_KEK;
      else process.env.POPPY_KEK = kek;
      expect(caught(() => sealSecret(PLAINTEXT, CONTEXT))).toBeInstanceOf(PoppyNotConfiguredError);
      expect(caught(() => deriveSubkey("poppy request id v1"))).toBeInstanceOf(PoppyNotConfiguredError);
    }
  });
});
