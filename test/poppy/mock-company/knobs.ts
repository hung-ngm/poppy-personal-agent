export type MockVersions = { protocol_version: string; supported_versions?: Record<string, string> };

export type MockKnobs = {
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
};
