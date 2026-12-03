// Log only fixed stage names and elapsed time, never request content or credentials.
export async function traceProviderStage<T>(stage: string, operation: () => Promise<T>): Promise<T> {
  const started = Date.now();
  console.info(`[provider-check] ${stage} started`);
  try {
    const result = await operation();
    console.info(`[provider-check] ${stage} completed in ${Date.now() - started}ms`);
    return result;
  } catch (error) {
    console.info(`[provider-check] ${stage} failed after ${Date.now() - started}ms`);
    throw error;
  }
}
