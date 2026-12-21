/**
 * Rejects configurations with more than one account on the same provider endpoint.
 * Spreading one provider's traffic over several keys to raise its rate or
 * concurrency limit, and moving a rate-limited request onto the next key, is the
 * limit bypass provider terms prohibit (Featherless: "exceeding any rate limits",
 * "bypassing any protective measures"). Accounts on different providers are fine.
 */
export function assertOneAccountPerEndpoint(accounts: Array<{ id: string; endpoint: string }>): void {
  const seen = new Map<string, string>();
  for (const { id, endpoint } of accounts) {
    const origin = new URL(endpoint).origin;
    const other = seen.get(origin);
    if (other !== undefined) {
      throw new Error(
        `Configuration error: accounts "${other}" and "${id}" both use ${origin}. Configure one account per provider endpoint: running several keys against one provider to raise its rate or concurrency limit breaks provider terms. Use a larger plan on that provider instead.`,
      );
    }
    seen.set(origin, id);
  }
}
