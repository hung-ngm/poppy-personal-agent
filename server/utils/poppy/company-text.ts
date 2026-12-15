import type { CompanyText } from "../../../shared/types/poppy";

export const COMPANY_TEXT_LIMIT = 8_000;

export type CompanyMessage = {
  author?: { type?: unknown; name?: unknown } | null;
  text?: unknown;
  data?: unknown;
};

const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"'`]+/gi;

export function stripUrlQueries(text: string): string {
  return text.replace(URL_IN_TEXT, (url) => url.replace(/[?#].*$/, ""));
}

export function toCompanyText(company: string, text: string): CompanyText {
  return { source: "company", company, text: stripUrlQueries(text), truncated: false };
}

function authorLabel(author: CompanyMessage["author"]): string {
  const label = author?.type === "human" ? "Person at the Company" : "Company agent";
  const name = typeof author?.name === "string" ? author.name.trim() : "";
  return name === "" ? label : `${label} (${name})`;
}

export function messageText(message: CompanyMessage): string {
  const lines = [`${authorLabel(message.author)}:`];
  if (typeof message.text === "string" && message.text !== "") lines[0] += ` ${message.text}`;
  if (message.data !== undefined && message.data !== null) lines.push(JSON.stringify(message.data));
  return lines.join("\n");
}

export function budgetCompanyText(items: readonly CompanyText[], limit: number): (CompanyText | null)[] {
  let left = Math.max(0, limit);
  let open = true;
  return items.map((item, index) => {
    if (open && item.text.length <= left) {
      left -= item.text.length;
      return item;
    }
    const cut = open && index === 0 && left > 0;
    open = false;
    return cut ? { ...item, text: item.text.slice(0, left), truncated: true } : null;
  });
}
