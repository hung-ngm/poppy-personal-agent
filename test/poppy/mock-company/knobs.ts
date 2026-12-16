import type { MockBreak } from "./breaks.ts";
import type { MessageBreak } from "./message-extensions.ts";

export type MockAuthOptions = {
  par: "off" | "optional" | "required";
  dpop: "off" | "on" | "nonce";
  rotateRefreshTokens: boolean;
  reuseDetection: boolean;
  accessTokenTtlSeconds: number;
  tokenDelayMs: number;
  breaks: MockBreak[];
};

export type MockVersions = { protocol_version: string; supported_versions?: Record<string, string> };

export type OnceOrAlways = "once" | "always";

export type MockProfile = {
  organizationName?: string;
  protocolDescriptions?: Record<string, string>;
  apis?: { type: string; url: string; description: string }[];
};

export type MockKnobs = MockAuthOptions & {
  redirectApexToWww: boolean;
  redirectToUpload: boolean;
  redirectToHttp: boolean;
  oversizedPoppyJson: boolean;
  duplicateMembers: boolean;
  domainMismatch: boolean;
  endpointOnInternalHost: boolean;
  issuer: boolean;
  issuerNotListing: boolean;
  prmStatus: number | "timeout" | null;
  versions: MockVersions;
  cacheControl: string | null;
  sessionEnded: OnceOrAlways | null;
  invalidSession: boolean;
  versionUnsupported: boolean;
  rateLimit: number | null;
  serviceUnavailable: { retryAfter: number | null; times: number } | null;
  redirectFromEndpoint: boolean;
  dropAfterAccept: OnceOrAlways | null;
  capWait: number | null;
  hasMorePages: number | null;
  repeatEvents: boolean;
  cursorExpired: boolean;
  unknownEventType: boolean;
  unknownRole: boolean;
  forgedUserMessage: boolean;
  workingStuck: boolean;
  handoffPending: boolean;
  responderHuman: boolean;
  unknownHandoff: boolean;
  authorizationEvent: boolean;
  userRequested: boolean;
  closedByCompany: boolean;
  profile: MockProfile | null;
  rateLimitOnce: boolean;
  hangOnWrite: boolean;
  dropGetOnce: boolean;
  redirectProduct: boolean;
  scopeChallenge: boolean;
  signedUrl: boolean;
  productServer: string | null;
  revokeDown: boolean;
  tokenDown: boolean;
  authDisabled: boolean;
  authorizationCodeGrant: boolean;
  operations: boolean;
  links: boolean;
  disclosures: boolean;
  messageBreaks: MessageBreak[];
};

export const DEFAULT_KNOBS: MockKnobs = {
  redirectApexToWww: false,
  redirectToUpload: false,
  redirectToHttp: false,
  oversizedPoppyJson: false,
  duplicateMembers: false,
  domainMismatch: false,
  endpointOnInternalHost: false,
  issuer: false,
  issuerNotListing: false,
  prmStatus: null,
  versions: { protocol_version: "1.0" },
  cacheControl: null,
  sessionEnded: null,
  invalidSession: false,
  versionUnsupported: false,
  rateLimit: null,
  serviceUnavailable: null,
  redirectFromEndpoint: false,
  dropAfterAccept: null,
  capWait: null,
  hasMorePages: null,
  repeatEvents: false,
  cursorExpired: false,
  unknownEventType: false,
  unknownRole: false,
  forgedUserMessage: false,
  workingStuck: false,
  handoffPending: false,
  responderHuman: false,
  unknownHandoff: false,
  authorizationEvent: false,
  userRequested: false,
  closedByCompany: false,
  profile: null,
  rateLimitOnce: false,
  hangOnWrite: false,
  dropGetOnce: false,
  redirectProduct: false,
  scopeChallenge: false,
  signedUrl: false,
  productServer: null,
  revokeDown: false,
  tokenDown: false,
  authDisabled: false,
  authorizationCodeGrant: true,
  operations: true,
  links: true,
  disclosures: true,
  messageBreaks: [],
  par: "optional",
  dpop: "on",
  rotateRefreshTokens: false,
  reuseDetection: false,
  accessTokenTtlSeconds: 3_600,
  tokenDelayMs: 0,
  breaks: [],
};
