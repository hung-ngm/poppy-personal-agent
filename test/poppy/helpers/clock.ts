export type FakeClock = {
  now(): number;
  sleep(ms: number): Promise<void>;
  advance(ms: number): void;
};

export const CLOCK_START = Date.UTC(2026, 11, 15, 12, 0, 0);

export function fakeClock(start = CLOCK_START): FakeClock {
  let time = start;
  return {
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
    advance: (ms) => {
      time += ms;
    },
  };
}
