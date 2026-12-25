import chalk from "chalk";
import { stripControlChars } from "./sanitize.js";

export class ProviderError extends Error {
  /** How long the provider asked to wait, if it sent a retry-after header. */
  retryAfterMs?: number;
  /** The provider's own words, if it sent any: status and start of the body, safe to print. */
  detail?: string;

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

const REBUILD_VECTORS = "run `prism re-embed` to re-embed with current provider, or `prism reset` to start fresh.";

/** The stored vectors and the configured provider differ in size. */
export function dimensionMismatchError(stored: number, provided: number): Error {
  return new Error(
    `dimension mismatch: database has ${stored}-dim embeddings but provider uses ${provided}. ${REBUILD_VECTORS}`,
  );
}

/** The stored vectors came from another model than the configured one. */
export function embeddingModelChangedError(stored: string, configured: string): Error {
  return new Error(`embedding model changed from ${stored} to ${configured}. ${REBUILD_VECTORS}`);
}

export interface ProviderErrorOptions {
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

// Patterns for credential-shaped substrings in provider error text. Applied on
// top of exact-secret redaction because a provider may echo a key we did not
// configure for this call (another account's, or one embedded in a URL).
const KEY_SHAPED_PATTERNS: Array<[RegExp, string]> = [
  // "Bearer <token>" in echoed headers
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]"],
  // key=value / "key": "value" for credential-named fields
  [
    // \b keeps substrings like max_token= from matching the bare token field.
    /(\b(?:api[_-]?key|apikey|access[_-]?token|token|secret|password|authorization)["']?\s*[:=]\s*["']?)(?!Bearer\b)[^\s"',;}&]+/gi,
    "$1[REDACTED]",
  ],
  // vendor-prefixed keys: sk-, pk-, rk-, gh?_ , xox?-
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, "[REDACTED]"],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, "[REDACTED]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{8,}/g, "[REDACTED]"],
  // long opaque tokens: 32+ unseparated alphanumerics mixing letters and digits.
  // Hyphens are excluded so UUIDs and hyphenated model ids survive. Provider request,
  // message and trace ids (req_/request_/msg_/trace_) and digests written as sha1: or
  // sha256: are diagnostics, not credentials, so they survive too. Bare long hex with
  // no such context is still redacted: it could be a hex api key.
  [
    /\b(?<!sha(?:1|256):)(?!(?:req|request|msg|trace)_)(?=[A-Za-z0-9_]*\d)(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{32,}\b/g,
    "[REDACTED]",
  ],
];

/** Redact credential-shaped substrings from free text. */
export function redactKeyShaped(value: string): string {
  let out = value;
  for (const [pattern, replacement] of KEY_SHAPED_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/**
 * Make provider error text safe to print: drop known secrets, redact anything
 * key-shaped, collapse whitespace and cap the length.
 */
export function sanitizeProviderMessage(
  value: string,
  secrets: Array<string | undefined> = [],
  maxLength = 300,
): string {
  const cleaned = redactKeyShaped(redactSecrets(value, secrets)).replace(/\s+/g, " ").trim();
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 3)}...` : cleaned;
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

/** Provider text for the end of a message: one short line without secrets and control characters. */
export function providerExcerpt(text: string, secrets?: Array<string | undefined>, maxLength = 160): string {
  return sanitizeProviderMessage(stripControlChars(text), secrets, maxLength);
}

/** Reads a retry-after header, which holds either seconds or an HTTP date. */
export function parseRetryAfter(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  const ms = Number.isNaN(seconds) ? Date.parse(value) - Date.now() : seconds * 1000;
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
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
  const sanitizedBody = redactKeyShaped(redactSecrets(body, opts?.secrets));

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
