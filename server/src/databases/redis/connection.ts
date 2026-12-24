import Redis from "ioredis";

/**
 * Connects once, and rejects with the underlying reason. A lost connection fails whatever is
 * running instead of being retried: a SCAN cursor is not valid on a restarted server, so
 * carrying on could skip keys without any error.
 */
export const connectToRedis = async (uri: string): Promise<Redis> => {
  const redis = new Redis(uri, { lazyConnect: true, connectTimeout: 10000, retryStrategy: () => null });
  let reason: Error | undefined;
  redis.on("error", (error: Error) => {
    reason = error;
  });
  try {
    await redis.connect();
    await redis.ping();
    return redis;
  } catch (error) {
    redis.disconnect();
    throw reason ?? error;
  }
};

export const verifyConnection = async (uri: string): Promise<boolean> => {
  try {
    const redis = await connectToRedis(uri);
    redis.disconnect();
    return true;
  } catch (error) {
    console.error("Redis connection verification failed:", error);
    return false;
  }
};
