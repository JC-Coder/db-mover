import { setTimeout } from "timers/promises";

const POLL_MS = 200;

/** Whether something written to one server reaches another within the given time. */
export const turnsUp = async (withinMs: number, isThere: () => Promise<boolean>): Promise<boolean> => {
  const deadline = Date.now() + withinMs;
  while (Date.now() < deadline) {
    if (await isThere()) return true;
    await setTimeout(POLL_MS);
  }
  return false;
};
