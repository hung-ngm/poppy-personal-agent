export const VIOLATIONS = {
  "discovery.poppy_header": {
    rule: "A discovery request carries Poppy-Session or any Poppy-* header.",
    source: "spec 1.0:419",
  },
} as const satisfies Record<string, { rule: string; source: string }>;

export type ViolationId = keyof typeof VIOLATIONS;

export const VIOLATION_IDS = Object.keys(VIOLATIONS) as ViolationId[];

export type Violation = { id: ViolationId; request: number; detail: string };
