import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { PoppyConfigError, PoppyNotConfiguredError, PoppySecretError } from "./errors";

const KEK_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const ENVELOPE_VERSION = "v1";

export function parseKek(raw: string): Buffer {
  const kek = Buffer.from(raw, "base64");
  if (kek.length !== KEK_BYTES || kek.toString("base64") !== raw) {
    throw new PoppyConfigError("POPPY_KEK", `must be standard base64 of exactly ${KEK_BYTES} bytes`);
  }
  return kek;
}

let memo: { raw: string; kek: Buffer | undefined } | undefined;

function currentKek(): Buffer {
  const raw = process.env.POPPY_KEK;
  if (!raw?.trim()) throw new PoppyNotConfiguredError();
  if (memo?.raw !== raw) {
    let kek: Buffer | undefined;
    try {
      kek = parseKek(raw);
    }
    catch {
      kek = undefined;
    }
    memo = { raw, kek };
  }
  if (!memo.kek) throw new PoppyNotConfiguredError();
  return memo.kek;
}

function additionalData(context: string): Buffer {
  if (context.length === 0) throw new TypeError("sealed secret context must be non-empty");
  return Buffer.from(`poppy:${ENVELOPE_VERSION}:${context}`, "utf8");
}

export function sealSecret(plaintext: string, context: string): string {
  const aad = additionalData(context);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", currentKek(), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const sealed = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return `${ENVELOPE_VERSION}.${iv.toString("base64url")}.${sealed.toString("base64url")}`;
}

export function openSecret(sealed: string, context: string): string {
  const aad = additionalData(context);
  const kek = currentKek();
  try {
    const [version, ivText, bodyText, ...rest] = sealed.split(".");
    if (version !== ENVELOPE_VERSION || ivText === undefined || bodyText === undefined || rest.length > 0) {
      throw new Error("bad envelope");
    }
    const iv = Buffer.from(ivText, "base64url");
    const body = Buffer.from(bodyText, "base64url");
    if (iv.length !== IV_BYTES || body.length < TAG_BYTES) throw new Error("bad envelope");
    const decipher = createDecipheriv("aes-256-gcm", kek, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
    return Buffer.concat([decipher.update(body.subarray(0, body.length - TAG_BYTES)), decipher.final()]).toString("utf8");
  }
  catch {
    throw new PoppySecretError("cannot open sealed secret");
  }
}

export function deriveSubkey(info: string): Uint8Array {
  if (info.length === 0) throw new TypeError("subkey info must be non-empty");
  return new Uint8Array(hkdfSync("sha256", currentKek(), Buffer.alloc(0), Buffer.from(info, "utf8"), 32));
}
