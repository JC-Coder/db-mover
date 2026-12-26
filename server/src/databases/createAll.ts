export interface ICreation<T> {
  item: T;
  create: () => Promise<void>;
}

export interface ICreationFailure<T> {
  item: T;
  error: unknown;
}

/**
 * Creates things that may need each other in any order, such as a table whose default calls a
 * function that returns another table. Whatever fails is tried again until nothing new succeeds. An
 * error that `isFatal` recognizes, such as a lost connection, is thrown instead.
 */
export const createAll = async <T>(
  creations: Array<ICreation<T>>,
  isFatal: (error: unknown) => boolean = () => false
): Promise<Array<ICreationFailure<T>>> => {
  let pending = creations;
  for (;;) {
    const failures: Array<ICreationFailure<T>> = [];
    const failed: Array<ICreation<T>> = [];
    for (const creation of pending) {
      try {
        await creation.create();
      } catch (error) {
        if (isFatal(error)) throw error;
        failures.push({ item: creation.item, error });
        failed.push(creation);
      }
    }
    if (failed.length === 0 || failed.length === pending.length) return failures;
    pending = failed;
  }
};
