export const IMPLEMENTED_VERSIONS = ["1.0"] as const;
export type ImplementedVersion = (typeof IMPLEMENTED_VERSIONS)[number];

export type DeclaredExtension = { name: string; version: string };
export const OPERATIONS_EXTENSION: DeclaredExtension = { name: "operations", version: "3" };
export const LINKS_EXTENSION: DeclaredExtension = { name: "links", version: "1" };
export const DISCLOSURES_EXTENSION: DeclaredExtension = { name: "disclosures", version: "1" };
export const SUPPORTED_EXTENSIONS: readonly DeclaredExtension[] = [OPERATIONS_EXTENSION, LINKS_EXTENSION, DISCLOSURES_EXTENSION];

export type VersionChoice = { documentVersion: string; documentUrl: string | null; send: ImplementedVersion };

const MAJOR_MINOR = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const PRINTABLE_ASCII = /^[\x20-\x7E]*$/;

function parseVersion(version: string): { major: number; minor: number } | undefined {
  const match = MAJOR_MINOR.exec(version);
  return match ? { major: Number(match[1]), minor: Number(match[2]) } : undefined;
}

export function compatible(a: string, b: string): boolean {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right || left.major !== right.major) return false;
  return left.major > 0 || left.minor === right.minor;
}

export function implementedFor(version: string): ImplementedVersion | undefined {
  return IMPLEMENTED_VERSIONS.find((implemented) => compatible(version, implemented));
}

function newer(a: string, b: string): boolean {
  const left = parseVersion(a)!;
  const right = parseVersion(b)!;
  return left.major !== right.major ? left.major > right.major : left.minor > right.minor;
}

export function chooseVersion(doc: { protocol_version: string; supported_versions?: Record<string, string> }): VersionChoice | null {
  const candidates: { version: string; url: string | null }[] = [{ version: doc.protocol_version, url: null }];
  for (const [version, url] of Object.entries(doc.supported_versions ?? {})) {
    if (typeof url === "string" && version !== doc.protocol_version) candidates.push({ version, url });
  }
  let best: (VersionChoice & { version: string }) | null = null;
  for (const { version, url } of candidates) {
    const send = implementedFor(version);
    if (send && (best === null || newer(version, best.version))) {
      best = { version, documentVersion: version, documentUrl: url, send };
    }
  }
  return best && { documentVersion: best.documentVersion, documentUrl: best.documentUrl, send: best.send };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function declaredExtensionsFor(
  listed: unknown,
  supported: readonly DeclaredExtension[] = SUPPORTED_EXTENSIONS,
): DeclaredExtension[] {
  if (!isRecord(listed)) return [];
  return supported.filter(({ name, version }) => {
    const entries = Object.hasOwn(listed, name) ? listed[name] : undefined;
    return Array.isArray(entries) && entries.some((entry) => isRecord(entry) && entry.version === version);
  }).map(({ name, version }) => ({ name, version }));
}

function structuredString(value: string): string {
  if (!PRINTABLE_ASCII.test(value)) throw new RangeError("an RFC 9651 String holds printable ASCII only");
  return `"${value.replace(/[\\"]/g, (character) => `\\${character}`)}"`;
}

export function serializeExtensionsHeader(list: readonly DeclaredExtension[]): string {
  return list.map(({ name, version }) => `${structuredString(name)};v=${structuredString(version)}`).join(", ");
}
