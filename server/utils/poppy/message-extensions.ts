import { z } from "zod";
import type { CompanyText } from "../../../shared/types/poppy";
import { budgetCompanyText, COMPANY_TEXT_LIMIT, toCompanyText } from "./company-text";
import { DISCLOSURES_EXTENSION, LINKS_EXTENSION } from "./versions";
import type { DeclaredExtension } from "./versions";

export type LinkDisplay = "show" | "show_marked" | "drop";

export type SafeLink = {
  title: string | null;
  domain: string;
  href: string;
  queryRemoved: boolean;
  display: Exclude<LinkDisplay, "drop">;
};
export type Disclosure = { text: string };
export type MessageExtensions = {
  links: SafeLink[];
  disclosures: Disclosure[];
  droppedLinks: number;
  droppedDisclosures: number;
};

export const MAX_LINKS = 12;
export const MAX_TITLE_CHARS = 200;
export const LINKS_HEADING = "Links in this message, each as title, then the domain it goes to";
export const QUERY_REMOVED_NOTE = "(link parameters removed)";

export type CompanyLabel = { name: string; domain: string };


const CONTROLS_AND_OVERRIDES = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu;
const CONTROLS_EXCEPT_LINE_BREAKS = /(?![\t\n])[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu;
const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal"] as const;
const PUNYCODE_LABEL = "xn--";

const contentSchema = z.object({ items: z.array(z.unknown()) });
const linkSchema = z.object({ url: z.string(), title: z.string().optional() });
const disclosureSchema = z.object({ text: z.string() });

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const declares = (declared: readonly DeclaredExtension[], wanted: DeclaredExtension) =>
  declared.some(({ name, version }) => name === wanted.name && version === wanted.version);

export function hostnameOf(domain: string): string {
  try {
    return new URL(`https://${domain}`).hostname;
  }
  catch {
    return domain.toLowerCase();
  }
}

export function linkDisplay(link: { domain: string; title: string | null }, companyDomain: string): LinkDisplay {
  if (link.domain === companyDomain || link.domain.endsWith(`.${companyDomain}`)) return "show";
  if (link.domain.split(".").some((label) => label.startsWith(PUNYCODE_LABEL))) return "drop";
  return "show_marked";
}

function isPrivateHostname(hostname: string): boolean {
  const name = hostname.replace(/\.$/, "");
  return IPV4_LITERAL.test(name)
    || name.startsWith("[")
    || !name.includes(".")
    || PRIVATE_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

export function cleanTitle(title: string | undefined): string | null {
  if (title === undefined) return null;
  const cleaned = title.replace(/\s+/g, " ").replace(CONTROLS_AND_OVERRIDES, "").replace(/ {2,}/g, " ").trim();
  const cut = Array.from(cleaned).slice(0, MAX_TITLE_CHARS).join("").trim();
  return cut === "" ? null : cut;
}

export function cleanDisclosure(text: string): string {
  return text.replace(CONTROLS_EXCEPT_LINE_BREAKS, "").trim();
}

function safeUrl(raw: string, loopbackEntry: string | null): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  }
  catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
  if (loopbackEntry !== null && url.host === loopbackEntry) return url;
  return isPrivateHostname(url.hostname) ? null : url;
}

function readLink(item: unknown, companyHostname: string, loopbackEntry: string | null): SafeLink | null {
  const parsed = linkSchema.safeParse(item);
  if (!parsed.success) return null;
  const url = safeUrl(parsed.data.url, loopbackEntry);
  if (url === null) return null;
  const href = `${url.origin}${url.pathname}`;
  const title = cleanTitle(parsed.data.title);
  const display = linkDisplay({ domain: url.hostname, title }, companyHostname);
  if (display === "drop") return null;
  return { title, domain: url.hostname, href, queryRemoved: url.href !== href, display };
}

function itemsOf(value: unknown): unknown[] | null {
  const parsed = contentSchema.safeParse(value);
  return parsed.success ? parsed.data.items : null;
}

function readLinks(value: unknown, companyHostname: string, loopbackEntry: string | null): Pick<MessageExtensions, "links" | "droppedLinks"> {
  const items = itemsOf(value) ?? [];
  const safe = items.map((item) => readLink(item, companyHostname, loopbackEntry)).filter((link) => link !== null);
  const links = safe.slice(0, MAX_LINKS);
  return { links, droppedLinks: items.length - links.length };
}

function readDisclosures(value: unknown): Pick<MessageExtensions, "disclosures" | "droppedDisclosures"> {
  const items = itemsOf(value) ?? [];
  const disclosures = items.flatMap((item) => {
    const parsed = disclosureSchema.safeParse(item);
    const text = parsed.success ? cleanDisclosure(parsed.data.text) : "";
    return text === "" ? [] : [{ text }];
  });
  return { disclosures, droppedDisclosures: items.length - disclosures.length };
}

export function readMessageExtensions(
  message: unknown,
  declared: readonly DeclaredExtension[],
  companyDomain: string,
  loopbackEntry: string | null = null,
): MessageExtensions {
  if (!isObject(message) || message.role !== "company" || !isObject(message.extensions)) return { links: [], disclosures: [], droppedLinks: 0, droppedDisclosures: 0 };
  const { extensions } = message;
  const companyHostname = hostnameOf(companyDomain);
  return {
    ...(declares(declared, LINKS_EXTENSION) ? readLinks(extensions.links, companyHostname, loopbackEntry) : { links: [], droppedLinks: 0 }),
    ...(declares(declared, DISCLOSURES_EXTENSION) ? readDisclosures(extensions.disclosures) : { disclosures: [], droppedDisclosures: 0 }),
  };
}

export function disclosureCompanyText(company: CompanyLabel, items: readonly Disclosure[]): CompanyText[] {
  return items.map(({ text }) => {
    const [item] = budgetCompanyText([toCompanyText(company.domain, `Disclosure from ${company.name}\n${text}`)], COMPANY_TEXT_LIMIT);
    return item!;
  });
}

function linkLine(company: CompanyLabel, link: SafeLink, number: number): string {
  return [
    `${number}. ${link.title ?? "(no title)"} (${link.domain}) ${link.href}`,
    ...(link.queryRemoved ? [QUERY_REMOVED_NOTE] : []),
    ...(link.display === "show_marked" ? [`(not on ${company.domain})`] : []),
  ].join(" ");
}

export function linksCompanyText(company: CompanyLabel, links: readonly SafeLink[]): CompanyText | null {
  const lines = [LINKS_HEADING];
  let length = LINKS_HEADING.length;
  for (const [index, link] of links.entries()) {
    const line = linkLine(company, link, index + 1);
    if (length + 1 + line.length > COMPANY_TEXT_LIMIT) break;
    lines.push(line);
    length += 1 + line.length;
  }
  if (lines.length === 1) return null;
  return { ...toCompanyText(company.domain, lines.join("\n")), truncated: lines.length - 1 < links.length };
}
