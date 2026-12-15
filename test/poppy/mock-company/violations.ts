export const SESSION_VIOLATIONS = {
  "session.header_missing": { rule: "A request to a Session destination has no Poppy-Session.", source: "spec 1.0:1195-1196" },
  "session.typ": { rule: "The Session JWT typ is not poppy-session+jwt.", source: "spec 1.0:930-952" },
  "session.alg": { rule: "The Session JWT alg is not ES256.", source: "spec 1.0:930-952" },
  "session.claim_missing": { rule: "A required claim is missing.", source: "spec 1.0:930-952" },
  "session.iss": { rule: "iss is not the client_id.", source: "spec 1.0:930-952" },
  "session.aud": { rule: "aud is not the Company identifier as one string.", source: "spec 1.0:930-952" },
  "session.htm": { rule: "htm is not the request method.", source: "spec 1.0:930-952" },
  "session.htu": { rule: "htu is not the request URL, or it has a query or fragment.", source: "spec 1.0:930-952" },
  "session.iat_window": { rule: "iat is more than 60 seconds from the Mock Company's clock.", source: "spec 1.0:1075-1104" },
  "session.jti_reused": { rule: "A jti arrives twice.", source: "spec 1.0:1106" },
  "session.ath_without_token": { rule: "ath is present with no access token.", source: "spec 1.0:930-952" },
  "session.sub_changed": { rule: "One sid arrives with two sub values.", source: "spec 1.0:930-952" },
  "session.sid_reused": { rule: "An ended sid arrives again.", source: "spec 1.0:1156-1167" },
  "session.kid_thumbprint": { rule: "The header kid is not the thumbprint of cnf.jwk.", source: "spec 1.0:1029-1038" },
  "session.signature": { rule: "The delegated key's signature fails.", source: "spec 1.0:1042-1054" },
  "session.after_delegation_exp": { rule: "iat is after the delegation's exp.", source: "spec 1.0:1040" },
  "session.new_after_invalid": { rule: "A new sid starts for the same request after invalid_session.", source: "spec 1.0:1463" },
  "session.restart_twice": { rule: "A request is sent in a third Session after two session_ended answers.", source: "spec 1.0:1156-1167" },
  "session.to_other_destination": { rule: "A Session header reaches a URL that is not a Session destination.", source: "spec 1.0:887-899" },
  "session.after_redirect": { rule: "A Session header reaches the target of a redirect from a protocol endpoint.", source: "spec 1.0:115-118" },
  "delegation.missing": { rule: "poppy_dlg is missing.", source: "spec 1.0:1029-1038" },
  "delegation.typ": { rule: "The delegation typ is not poppy-delegation+jwt.", source: "spec 1.0:991-1023" },
  "delegation.alg": { rule: "The delegation alg is not ES256 or PS384.", source: "spec 1.0:991-1023" },
  "delegation.kid_unknown": { rule: "The delegation kid is not in the root JWKS.", source: "spec 1.0:991-1023" },
  "delegation.signature": { rule: "The root signature fails.", source: "spec 1.0:1042-1054" },
  "delegation.iss": { rule: "The delegation iss is not the client_id.", source: "spec 1.0:991-1023" },
  "delegation.lifetime": { rule: "exp is more than 24 hours after iat.", source: "spec 1.0:991-1023" },
  "delegation.expired": { rule: "The delegation has expired.", source: "spec 1.0:991-1023" },
  "delegation.private_key": { rule: "cnf.jwk has a private member.", source: "spec 1.0:991-1023" },
  "delegation.user_data": { rule: "The delegation has a claim beyond iss, cnf, iat, exp, and jti.", source: "spec 1.0:991-1023" },
  "key.two_users": { rule: "One delegated key signs for two sub values.", source: "spec 1.0:1063-1071" },
  "version.missing": { rule: "A request with the Session header has no Poppy-Version.", source: "spec 1.0:404-411" },
  "version.changed_in_session": { rule: "Poppy-Version changes within one sid.", source: "spec 1.0:404-411" },
  "version.resend_unchanged": { rule: "A request is sent again after version_unsupported with the same version.", source: "spec 1.0:423-428" },
  "extensions.changed_in_session": { rule: "Poppy-Extensions changes within one sid.", source: "spec 1.0:404-411" },
  "extensions.undeclared": { rule: "Poppy-Extensions names an extension the document does not list.", source: "spec 1.0:404-411" },
  "discovery.poppy_header": { rule: "A discovery request carries Poppy-Session or any Poppy-* header.", source: "spec 1.0:419" },
  "api_document.poppy_header": { rule: "An API description request carries Poppy-Session or any Poppy-* header.", source: "guides 1.0:298-301" },
  "secret.in_url": { rule: "A query string holds a JWT or a request id.", source: "spec 1.0:1197-1199" },
  "retry_after.ignored": { rule: "A request arrives before the Retry-After time.", source: "spec 1.0:1201-1205" },
  "request_id.format": { rule: "A request id breaks the id alphabet or length.", source: "spec 1.0:1548-1553" },
  "request_id.reused": { rule: "A request id arrives again with another path or body.", source: "spec 1.0:1603-1611" },
  "request.not_ordered": { rule: "A POST arrives while an earlier POST on the conversation has no answer.", source: "spec 1.0:1613-1616" },
  "message.empty": { rule: "A message has none of text, data, context, or extensions.", source: "spec 1.0:1655-1656" },
  "message.id_or_role": { rule: "A message carries id or role.", source: "spec 1.0:1655" },
  "message.author_human": { rule: "A P3 message has author.type other than agent.", source: "spec 1.0:1649, 1959-1962" },
  "read.wait_format": { rule: "wait is not a whole number of seconds.", source: "spec 1.0:1826-1845" },
  "read.cursor_invented": { rule: "A cursor arrives that the Mock Company never returned.", source: "spec 1.0:1826-1845" },
  "read.unbounded": { rule: "More than 45 reads arrive for one tool call while working stays true.", source: "02-guides-agents.md:305, 04-pda.md:3853" },
  "close.while_working": { rule: "A close arrives while working is true.", source: "spec 1.0:2150-2158" },
} as const satisfies Record<string, { rule: string; source: string }>;

export const AUTH_VIOLATIONS = {
  "client_assertion.invalid": { rule: "The client assertion is missing, unsigned by a key from jwks_uri, or has the wrong iss, sub or assertion type.", source: "spec 1.0:498-506" },
  "client_assertion.aud": { rule: "The client assertion aud is not the issuer as one string.", source: "spec 1.0:498-506" },
  "client_assertion.lifetime": { rule: "The client assertion lacks iat or exp, or exp is more than 300 seconds after iat.", source: "spec 1.0:507-510" },
  "client_assertion.jti_reused": { rule: "A client assertion jti arrives twice.", source: "spec 1.0:507-510, 05-print-with-poppy.md:222-223" },
  "dpop.invalid": { rule: "A DPoP proof has the wrong typ, alg, signature, htm, htu or iat.", source: "RFC 9449 §4.3" },
  "dpop.jti_reused": { rule: "A DPoP proof jti arrives twice.", source: "RFC 9449 §11.1" },
  "dpop.ath": { rule: "A DPoP proof sent with an access token lacks ath or carries the wrong one.", source: "RFC 9449 §4.3" },
  "authorize.pkce": { rule: "The authorization request lacks code_challenge or uses a method other than S256.", source: "spec 1.0:526-533" },
  "authorize.prompt_missing": { rule: "The authorization request lacks prompt=consent.", source: "spec 1.0:556-562" },
  "authorize.redirect_uri": { rule: "The redirect_uri is not the one the client metadata registers.", source: "spec 1.0:548-550" },
  "authorize.par_required": { rule: "The authorization endpoint is opened without request_uri while PAR is required.", source: "spec 1.0:564-569" },
  "authorize.scope_missing": { rule: "The authorization request has no scope.", source: "spec 1.0:768-774" },
  "token.redirect_uri": { rule: "The code exchange carries another redirect_uri than the authorization request.", source: "RFC 6749 §4.1.3" },
  "token.pkce_mismatch": { rule: "The code_verifier does not match the code_challenge.", source: "RFC 7636 §4.6" },
  "code.replayed": { rule: "An authorization code arrives a second time.", source: "05-print-with-poppy.md:443" },
  "refresh.reused": { rule: "A refresh token that a rotation replaced arrives again.", source: "spec 1.0:634-642" },
  "refresh.key_changed": { rule: "A refresh carries a proof from another key than the lineage's.", source: "spec 1.0:649-660" },
  "revoke.dpop_proof": { rule: "A revocation request carries a DPoP proof.", source: "04-pda.md:425" },
  "revoke.hint": { rule: "A revocation request lacks token_type_hint=refresh_token.", source: "spec 1.0:717-721" },
  "resource.scheme": { rule: "The Authorization scheme does not follow the token's binding.", source: "spec 1.0:662-666" },
  "session.ath": { rule: "A Session JWT on a request with an access token lacks ath or carries the wrong one.", source: "spec 1.0:676, 947-948" },
  "session.two_accounts": { rule: "One Session carries the tokens of two accounts.", source: "spec 1.0:1142-1145" },
} as const satisfies Record<string, { rule: string; source: string }>;

export const VIOLATIONS = { ...SESSION_VIOLATIONS, ...AUTH_VIOLATIONS };

export type ViolationId = keyof typeof VIOLATIONS;

export const VIOLATION_IDS = Object.keys(VIOLATIONS) as ViolationId[];

export const SESSION_VIOLATION_IDS = Object.keys(SESSION_VIOLATIONS) as ViolationId[];

export const AUTH_VIOLATION_IDS = Object.keys(AUTH_VIOLATIONS) as ViolationId[];

export type Violation = { id: ViolationId; request: number; detail: string };
