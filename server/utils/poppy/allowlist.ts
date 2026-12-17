import { normalizeDomain } from "./discovery";

const PASTED_WRAPPING = /^https?:\/\/|\/$|\.$/gi;
const NOT_A_HOST = /[/?#@*%\\[\]\s]/;

export function normalizeProposedDomain(input: string): string | null {
  const bare = input.trim().replace(PASTED_WRAPPING, "");
  if (bare === "" || NOT_A_HOST.test(bare) || bare.split(".").includes("")) return null;
  let url: URL;
  try {
    url = new URL(`https://${bare}`);
  }
  catch {
    return null;
  }
  if (url.port === "" && bare.includes(":")) return null;
  return normalizeDomain(url.host) === url.host ? url.host : null;
}
