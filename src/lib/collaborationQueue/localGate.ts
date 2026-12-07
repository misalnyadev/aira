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

/** Match the browser origin against the actual Host header, not Next's bind host. */
export function localQueueSameOrigin(requestUrl: string, origin: string | null, host: string | null, forwardedProto: string | null = null): boolean {
  if (!origin || !host || /[\s/@\\?#]/.test(host)) return false;
  try {
    if (forwardedProto && forwardedProto !== "http" && forwardedProto !== "https") return false;
    const protocol = forwardedProto ? `${forwardedProto}:` : new URL(requestUrl).protocol;
    const parsedOrigin = new URL(origin);
    return parsedOrigin.origin === origin && parsedOrigin.origin === new URL(`${protocol}//${host}`).origin;
  } catch { return false; }
}

/** Additional opt-in for invoking fenced prototypes through existing DELETE routes. */
export function localQueueDeleteRouteExperimentEnabled(env: NodeJS.ProcessEnv): boolean {
  return localQueueApiEnabled(env) && env.COLLABORATION_QUEUE_DELETE_ROUTE_TEST === "1";
}
