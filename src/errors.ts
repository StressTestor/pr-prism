import chalk from "chalk";

export class ProviderError extends Error {
  constructor(
    public provider: string,
    public reason: string,
    public remedy: string,
    public statusCode?: number,
  ) {
    super(`${provider}: ${reason}`);
    this.name = "ProviderError";
  }

  format(): string {
    return [chalk.red(`✗ ${this.provider}: ${this.reason}`), chalk.dim(`  → ${this.remedy}`)].join("\n");
  }
}

interface ProviderErrorOptions {
  apiKeyEnvVar?: string;
  secrets?: Array<string | undefined>;
}

function redactSecrets(value: string, secrets: Array<string | undefined> = []): string {
  let sanitized = value;
  for (const secret of secrets) {
    if (secret) sanitized = sanitized.split(secret).join("[REDACTED]");
  }
  return sanitized;
}

export function classifyFetchError(provider: string, err: any, opts?: ProviderErrorOptions): ProviderError {
  const msg = redactSecrets(err?.message || String(err), opts?.secrets);
  const code = err?.code || err?.cause?.code;

  // Network errors
  if (code === "ECONNREFUSED") {
    if (provider.toLowerCase() === "ollama") {
      return new ProviderError(provider, "Connection refused", "Start Ollama with: ollama serve");
    }
    return new ProviderError(provider, "Connection refused", `Check that ${provider} is running and reachable`);
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || msg.includes("getaddrinfo")) {
    return new ProviderError(provider, `Cannot reach ${provider}`, "Check your internet connection");
  }
  if (code === "ETIMEDOUT" || code === "ESOCKETTIMEDOUT" || msg.includes("timeout")) {
    return new ProviderError(
      provider,
      `Request to ${provider} timed out`,
      "Check your internet connection or try again",
    );
  }

  // Preserve project-standard errors while still redacting configured secrets.
  if (err instanceof ProviderError) {
    if (!opts?.secrets?.some(Boolean)) return err;
    return new ProviderError(
      err.provider,
      redactSecrets(err.reason, opts?.secrets),
      redactSecrets(err.remedy, opts?.secrets),
      err.statusCode,
    );
  }

  return new ProviderError(provider, msg, "Check your configuration and try again");
}

export function formatZodError(error: unknown): string {
  if (error && typeof error === "object" && "issues" in error) {
    const issues = (error as any).issues;
    if (Array.isArray(issues)) {
      return issues
        .map((i: any) => {
          const path = i.path?.join(".") || "root";
          return `  ${path}: ${i.message}`;
        })
        .join("\n");
    }
  }
  return String(error);
}

export function classifyHttpError(
  provider: string,
  status: number,
  body: string,
  opts?: ProviderErrorOptions,
): ProviderError {
  const envVar = opts?.apiKeyEnvVar || "API key";
  const sanitizedBody = redactSecrets(body, opts?.secrets);

  switch (status) {
    case 401:
      return new ProviderError(provider, "Invalid API key", `Check ${envVar} in your .env`, status);
    case 403: {
      if (provider === "GitHub") {
        if (sanitizedBody.includes("scope") || sanitizedBody.includes("permission")) {
          return new ProviderError(
            provider,
            "Token lacks required scopes",
            "Needs `repo` for private repos, `public_repo` for public. Generate at https://github.com/settings/tokens",
            status,
          );
        }
        return new ProviderError(
          provider,
          "Token invalid or expired",
          "Generate a new PAT at https://github.com/settings/tokens",
          status,
        );
      }
      return new ProviderError(provider, `Forbidden (403)`, `Check ${envVar} permissions`, status);
    }
    case 404:
      if (provider === "Ollama") {
        const modelMatch = sanitizedBody.match(/model ['"]?([^'"]+)['"]?/i);
        const model = modelMatch?.[1] || "the requested model";
        return new ProviderError(provider, `Model not found: ${model}`, `Pull it with: ollama pull ${model}`, status);
      }
      return new ProviderError(
        provider,
        `Not found (404): ${sanitizedBody.slice(0, 100)}`,
        "Check your configuration",
        status,
      );
    case 429:
      return new ProviderError(provider, "Rate limited", "Waiting before retry...", status);
    case 500:
    case 502:
    case 503:
      return new ProviderError(
        provider,
        `Server error (${status})`,
        `${provider} may be down. Try again later`,
        status,
      );
    default:
      return new ProviderError(
        provider,
        `Returned ${status}: ${sanitizedBody.slice(0, 200)}`,
        "Check your .env configuration",
        status,
      );
  }
}
