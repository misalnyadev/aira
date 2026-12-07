/** An opt-in local queue check failed before a provider request was sent. */
export class ProviderPreflightError extends Error {
  constructor(readonly claimLost: boolean) {
    super("Provider request preflight failed.");
  }
}

export async function checkProviderPreflight(check?: () => Promise<boolean>): Promise<void> {
  if (!check) return;
  let active: boolean;
  try { active = await check(); }
  catch (error) {
    if (error instanceof ProviderPreflightError) throw error;
    throw new ProviderPreflightError(false);
  }
  if (!active) throw new ProviderPreflightError(true);
}
