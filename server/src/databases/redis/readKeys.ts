import Redis from "ioredis";

const SCAN_COUNT = 100;
const NO_EXPIRY = -1;
const KEY_IS_GONE = -2;

export interface IDumpedKey {
  key: Buffer;
  value: Buffer;
  /** Milliseconds left, or -1 for a key that does not expire. */
  ttl: number;
  type: string;
}

export interface IKeyBatch {
  keys: IDumpedKey[];
  /** Share of the database scanned so far, from 0 to 100. */
  progress: number;
}

const getKeyGroup = (key: string): string => (key.includes(":") ? key.split(":")[0] : "ungrouped");

const dumpKeys = async (redis: Redis, names: Buffer[]): Promise<IDumpedKey[]> => {
  const pipeline = redis.pipeline();
  for (const name of names) pipeline.dumpBuffer(name).pttl(name).type(name);
  const results = (await pipeline.exec()) ?? [];

  const keys: IDumpedKey[] = [];
  names.forEach((key, index) => {
    const [dump, ttl, type] = results.slice(index * 3, index * 3 + 3);
    const error = dump[0] ?? ttl[0] ?? type[0];
    if (error) throw new Error(`Could not read key ${key.toString()}: ${error.message}`);
    // The key expired or was deleted after the scan listed it.
    if (dump[1] === null || ttl[1] === KEY_IS_GONE) return;
    keys.push({ key, value: dump[1] as Buffer, ttl: ttl[1] as number, type: type[1] as string });
  });
  return keys;
};

/** Reads the whole database, or the selected key groups. Names stay buffers as they can be binary. */
export async function* readKeys(redis: Redis, selectedGroups?: string[], signal?: AbortSignal): AsyncGenerator<IKeyBatch> {
  const selected = selectedGroups?.length ? new Set(selectedGroups) : null;
  const total = await redis.dbsize();
  let cursor = "0";
  let scanned = 0;
  let hasMatch = false;

  do {
    signal?.throwIfAborted();
    const [next, names] = await redis.scanBuffer(cursor, "COUNT", SCAN_COUNT);
    cursor = next.toString();
    scanned += names.length;
    const wanted = selected ? names.filter((name) => selected.has(getKeyGroup(name.toString()))) : names;
    if (wanted.length === 0) continue;
    hasMatch = true;
    yield {
      keys: await dumpKeys(redis, wanted),
      progress: Math.min(Math.round((scanned / Math.max(total, 1)) * 100), 99),
    };
  } while (cursor !== "0");

  if (selected && !hasMatch) {
    // A selection that matches nothing is stale, usually saved against a different source.
    // Finishing here would report success for a job that moved no data at all.
    throw new Error(
      "None of the selected key groups exist in the source database. Re-open the selection and choose key groups from this source.",
    );
  }
}

/** The expiry in the form RESTORE takes, where 0 means none. */
export const toRestoreTtl = (ttl: number): number => (ttl === NO_EXPIRY ? 0 : Math.max(ttl, 1));
