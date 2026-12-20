import { vi } from "vitest";

/**
 * Run a case whose subject is a wait, with every timer it meets running ten
 * times faster than the clock on the wall.
 *
 * The panel polls the running game every three seconds, Auto-load backs off
 * for four, and a case about either has to sit through them: a handful of such
 * cases were most of what the component suite cost. Each one could fake its
 * timers and advance them by hand, which means restating at every step how
 * long the code under test is going to wait, and getting one of those wrong
 * proves something else. This keeps the case as written. Timers, `Date` and
 * `performance` are faked, and a real interval moves them on fifty
 * milliseconds every five, so whatever the case and the code wait for, and
 * whatever `waitFor` gives up after, keeps its proportion to everything else.
 * Promises are left alone, so the order in which work settles is the real one.
 * The interval only fires once the event loop is free, so a slow host or a
 * long render moves the clock less rather than spending a wait's budget.
 */
export function onFastClock<A extends unknown[]>(run: (...args: A) => Promise<void>): (...args: A) => Promise<void> {
  return async (...args: A) => {
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
    const pump = realSetInterval(() => vi.advanceTimersByTime(50), 5);
    try {
      await run(...args);
    } finally {
      realClearInterval(pump);
      vi.useRealTimers();
    }
  };
}
