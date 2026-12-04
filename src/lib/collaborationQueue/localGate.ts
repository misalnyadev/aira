/** The experimental API can only use an explicitly opted-in local test database. */
export function localQueueApiEnabled(env: NodeJS.ProcessEnv): boolean {
  if ((env.NODE_ENV !== "development" && env.NODE_ENV !== "test") || env.COLLABORATION_QUEUE_LOCAL_TEST !== "1" || !env.DATABASE_URL) return false;
  try {
    const url = new URL(env.DATABASE_URL);
    return !url.search && !url.hash && (url.protocol === "postgres:" || url.protocol === "postgresql:") &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
      /^\/[a-zA-Z0-9_]*_test$/.test(url.pathname);
  } catch { return false; }
}

/** Mutating local test requests must originate from the same browser origin. */
export function localQueueSameOrigin(requestUrl: string, origin: string | null): boolean {
  if (!origin) return false;
  try { return new URL(requestUrl).origin === new URL(origin).origin; } catch { return false; }
}
