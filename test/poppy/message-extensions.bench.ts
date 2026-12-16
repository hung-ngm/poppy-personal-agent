import { afterAll, bench, describe } from "vitest";
import { disclosureCompanyText, linksCompanyText, readMessageExtensions } from "../../server/utils/poppy/message-extensions";
import { SUPPORTED_EXTENSIONS } from "../../server/utils/poppy/versions";

const WARMUP_SAMPLES = 10;
const P95_BUDGET_MS = 1;
const LINKS = 30;
const DISCLOSURES = 20;
const DISCLOSURE_CHARS = 300;

const company = { name: "Mock Company", domain: "mock.test" };
const message = {
  id: "msg_bench",
  role: "company",
  author: { type: "agent" },
  text: "Here is everything about your order.",
  extensions: {
    links: {
      items: Array.from({ length: LINKS }, (_, index) => ({
        url: index % 3 === 0 ? `https://carrier.example/track/${index}?token=abc#top` : `https://mock.test/orders/ord_${index}/tracking`,
        title: `Tracking \u202Efor order\n ord_${index}`,
      })),
    },
    disclosures: {
      items: Array.from({ length: DISCLOSURES }, (_, index) => ({ text: `${index}. ${"Contains peanuts. ".repeat(20)}`.slice(0, DISCLOSURE_CHARS) })),
    },
  },
};

const samples: number[] = [];

function p95(values: number[]): number {
  const sorted = values.slice(WARMUP_SAMPLES).sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? Number.NaN;
}

afterAll(() => {
  const value = p95(samples);
  console.log(`p95 read-and-fence: ${value.toFixed(3)} ms over ${samples.length - WARMUP_SAMPLES} samples (budget ${P95_BUDGET_MS} ms)`);
  if (!(value <= P95_BUDGET_MS)) throw new Error(`p95 over budget: read-and-fence ${value.toFixed(3)} ms`);
});

describe("message extensions", () => {
  bench("read-and-fence", () => {
    const started = performance.now();
    const read = readMessageExtensions(message, SUPPORTED_EXTENSIONS, company.domain);
    const fenced = [...disclosureCompanyText(company, read.disclosures), linksCompanyText(company, read.links)];
    samples.push(performance.now() - started);
    if (read.links.length !== 12 || read.disclosures.length !== DISCLOSURES || fenced.length !== DISCLOSURES + 1) {
      throw new Error(`unexpected read ${read.links.length} links, ${read.disclosures.length} disclosures`);
    }
  }, { time: 2_000 });
});
