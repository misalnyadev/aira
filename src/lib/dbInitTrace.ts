// Fixed labels and timings only: do not log SQL, connection strings, values or errors.
export async function traceDbInitStep<T>(label: string, operation: () => Promise<T>): Promise<T> {
  const start = Date.now();
  const timer = setTimeout(() => console.info(`[db-init] ${label} still running after 2000ms`), 2000);
  try {
    return await operation();
  } finally {
    clearTimeout(timer);
    const elapsed = Date.now() - start;
    if (elapsed >= 2000) console.info(`[db-init] ${label} ended after ${elapsed}ms`);
  }
}
