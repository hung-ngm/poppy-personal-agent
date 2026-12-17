export type MockBreak =
  | "wrong_iss"
  | "replayed_code"
  | "replayed_assertion_jti"
  | "changed_dpop_key_at_refresh"
  | "missing_prompt_consent"
  | "redirect_uri_mismatch";

export const MOCK_BREAKS: readonly MockBreak[] = [
  "wrong_iss",
  "replayed_code",
  "replayed_assertion_jti",
  "changed_dpop_key_at_refresh",
  "missing_prompt_consent",
  "redirect_uri_mismatch",
];

export const OTHER_ISSUER_PATH = "/other-issuer";

export const UNREGISTERED_REDIRECT_URI = "https://registered.elsewhere.test/poppy/callback";
