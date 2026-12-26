export interface IRoutineBody {
  name: string;
  body: string;
}

const mentions = (text: string, name: string): boolean =>
  new RegExp(`(?<![\\w$])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`, "i").test(text);

/**
 * Finds the routines named in the given code, and the ones those name in turn. Databases keep the
 * text of a routine but not what it calls, so this can include one too many, never one too few.
 */
export const findMentionedRoutines = <T extends IRoutineBody>(code: string[], routines: T[]): T[] => {
  const found = new Set<T>();
  const unread = [...code];
  for (let text = unread.pop(); text !== undefined; text = unread.pop()) {
    for (const routine of routines) {
      if (found.has(routine) || !mentions(text, routine.name)) continue;
      found.add(routine);
      unread.push(routine.body);
    }
  }
  return routines.filter((routine) => found.has(routine));
};
