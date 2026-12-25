import {
  classifyFetchError,
  classifyHttpError,
  dimensionMismatchError,
  ProviderError,
  type ProviderErrorOptions,
  parseRetryAfter,
  providerExcerpt,
} from "./errors.js";
import { endpointFingerprint, normalizeHttpBaseUrl } from "./provider-url.js";
import type { EmbeddingProvider } from "./types.js";

export interface ProviderConfig {
  provider: string;
  apiKey?: string;
  model: string;
  baseUrl?: string;
  /**
   * Looks up the model's native vector size where an earlier run recorded it. Only Ollama calls this, because only
   * Ollama has to be asked for the size: with an answer, no request is sent before the first embed.
   */
  recordedNativeDimensions?: () => number | undefined;
  dimensions?: number;
  /** Aborts the provider's requests. Without one a request waits as long as fetch does. */
  signal?: AbortSignal;
}

interface OpenAIEmbeddingCapability {
  nativeDimensions: number;
  dimensionalSelection: "supported" | "fixed";
}

const OPENAI_MODEL_CAPABILITIES: Record<string, OpenAIEmbeddingCapability> = {
  "text-embedding-3-small": { nativeDimensions: 1536, dimensionalSelection: "supported" },
  "text-embedding-3-large": { nativeDimensions: 3072, dimensionalSelection: "supported" },
  "text-embedding-ada-002": { nativeDimensions: 1536, dimensionalSelection: "fixed" },
};

function supportsProviderSideDimensionalSelection(model: string): boolean {
  return OPENAI_MODEL_CAPABILITIES[model]?.dimensionalSelection !== "fixed";
}

function validateConfiguredDimensions(config: ProviderConfig): void {
  const dimensions = config.dimensions;
  if (dimensions === undefined) return;

  if (!Number.isFinite(dimensions) || !Number.isInteger(dimensions) || dimensions <= 0) {
    throw new ProviderError(
      "Embeddings",
      "EMBEDDING_DIMENSIONS must be a positive integer",
      "Set EMBEDDING_DIMENSIONS to a finite whole number greater than zero",
    );
  }

  if (config.provider === "openai") {
    const capability = OPENAI_MODEL_CAPABILITIES[config.model];
    const nativeDimensions = capability?.nativeDimensions;
    if (nativeDimensions !== undefined && dimensions > nativeDimensions) {
      throw new ProviderError(
        "OpenAI Embeddings",
        `EMBEDDING_DIMENSIONS (${dimensions}) exceeds ${config.model}'s native maximum (${nativeDimensions})`,
        `Use a value <= ${nativeDimensions} or remove EMBEDDING_DIMENSIONS`,
      );
    }
    if (capability?.dimensionalSelection === "fixed" && dimensions !== nativeDimensions) {
      throw new ProviderError(
        "OpenAI Embeddings",
        `EMBEDDING_DIMENSIONS (${dimensions}) does not match ${config.model}'s fixed dimensions (${nativeDimensions})`,
        `Use ${nativeDimensions} or remove EMBEDDING_DIMENSIONS`,
      );
    }
  }
}

/** The request itself succeeded, and the status says so: that sets this apart from a provider that did not answer. */
function invalidEmbeddingResponse(reason: string): ProviderError {
  return new ProviderError(
    "OpenAI Embeddings",
    `Invalid embedding response: ${reason}`,
    "Check that the API base URL, model, and EMBEDDING_DIMENSIONS are correct",
    200,
  );
}

/**
 * OpenAI and Kimi answer 429, like a rate limit, when the account has no credit left or reached its budget. Waiting does
 * not help then, so it is reported as 402. Only on their own hosts: Alibaba documents insufficient_quota for a limit per
 * minute. And only by code: Google words its limits per minute as a used-up quota, too.
 */
const OUT_OF_CREDIT_HOSTS = /^(?:(?:\w+\.)?api\.openai\.com|api\.moonshot\.(?:cn|ai))$/;
const OUT_OF_CREDIT =
  /"(?:insufficient_quota|credit_balance_exhausted|exceeded_current_quota_error|\w+_(?:spend|usage)_limit_exceeded)"/;

async function responseError(
  provider: string,
  resp: Response,
  opts?: ProviderErrorOptions,
  host = "",
): Promise<ProviderError> {
  const body = await resp.text();
  if (resp.status === 429 && OUT_OF_CREDIT_HOSTS.test(host) && OUT_OF_CREDIT.test(body)) {
    return new ProviderError(
      provider,
      "Credit or quota used up (429)",
      "Check the plan and billing of the account",
      402,
    );
  }
  const error = classifyHttpError(provider, resp.status, body, opts);
  error.retryAfterMs = parseRetryAfter(resp.headers?.get("retry-after"));
  const said = providerExcerpt(body, opts?.secrets);
  if (said) error.detail = `${resp.status} ${said}`;
  return error;
}

/**
 * Replaces half an emoji, left where a text was cut, by U+FFFD. llama-server answers 500 to the whole request otherwise.
 * Every supported Node has toWellFormed, the ES2022 type library does not list it.
 */
function wellFormed(text: string): string {
  return (text as string & { toWellFormed(): string }).toWellFormed();
}

function validateVector(vector: unknown, expectedDimensions: number, position: number): number[] {
  if (!Array.isArray(vector)) throw invalidEmbeddingResponse(`entry ${position} is missing an embedding array`);
  if (vector.length !== expectedDimensions) {
    throw invalidEmbeddingResponse(`entry ${position} has ${vector.length} dimensions; expected ${expectedDimensions}`);
  }
  if (!vector.every((value) => typeof value === "number" && Number.isFinite(value))) {
    throw invalidEmbeddingResponse(`entry ${position} contains a non-finite numeric value`);
  }
  return vector;
}

class OpenAIEmbeddings implements EmbeddingProvider {
  private apiKey: string;
  private model: string;
  private baseUrl: string;
  private requestedDimensions?: number;
  private signal?: AbortSignal;
  dimensions: number;

  constructor(config: ProviderConfig, options?: { defaultDimensions?: number; sendDimensions?: boolean }) {
    if (!config.apiKey) throw new Error("EMBEDDING_API_KEY required for OpenAI");
    this.apiKey = config.apiKey;
    this.model = config.model;
    this.signal = config.signal;
    this.baseUrl = normalizeHttpBaseUrl(config.baseUrl || "https://api.openai.com/v1");
    const dimensions =
      config.dimensions ?? OPENAI_MODEL_CAPABILITIES[config.model]?.nativeDimensions ?? options?.defaultDimensions;
    if (!dimensions) {
      throw new ProviderError(
        "OpenAI Embeddings",
        `Unknown embedding dimensions for model ${config.model}; Set EMBEDDING_DIMENSIONS`,
        "Set EMBEDDING_DIMENSIONS to the model's output dimensions",
      );
    }
    this.dimensions = dimensions;
    if (
      config.dimensions !== undefined &&
      options?.sendDimensions !== false &&
      supportsProviderSideDimensionalSelection(config.model)
    ) {
      this.requestedDimensions = config.dimensions;
    }
  }

  async embed(text: string): Promise<number[]> {
    const [result] = await this.embedBatch([text]);
    return result;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    const sanitized = texts.map((t) => {
      if (!t || typeof t !== "string") return " ";
      return wellFormed(t.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "").trim() || " ");
    });
    let resp: Response;
    try {
      resp = await fetch(`${this.baseUrl}/embeddings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          input: sanitized,
          model: this.model,
          ...(this.requestedDimensions === undefined ? {} : { dimensions: this.requestedDimensions }),
        }),
        ...(this.signal && { signal: this.signal }),
      });
    } catch (err: any) {
      throw classifyFetchError("OpenAI Embeddings", err, {
        apiKeyEnvVar: "EMBEDDING_API_KEY",
        secrets: [this.apiKey],
      });
    }
    if (!resp.ok) {
      const opts = { apiKeyEnvVar: "EMBEDDING_API_KEY", secrets: [this.apiKey] };
      throw await responseError("OpenAI Embeddings", resp, opts, new URL(this.baseUrl).hostname);
    }
    let responseBody: any;
    try {
      responseBody = await resp.json();
    } catch (err) {
      // A connection lost halfway through the body is a network error, not a bad answer.
      if (!(err instanceof SyntaxError)) {
        throw classifyFetchError("OpenAI Embeddings", err, { secrets: [this.apiKey] });
      }
      throw invalidEmbeddingResponse("body is not valid JSON");
    }
    if (!Array.isArray(responseBody?.data)) {
      throw invalidEmbeddingResponse("missing data array");
    }
    if (responseBody.data.length !== texts.length) {
      throw invalidEmbeddingResponse(`returned ${responseBody.data.length} vectors for ${texts.length} inputs`);
    }

    const hasIndices = responseBody.data.some((entry: any) => entry?.index !== undefined);
    const ordered = new Array<any>(texts.length);
    if (hasIndices) {
      const seenIndices = new Set<number>();
      for (const entry of responseBody.data) {
        const index = entry?.index;
        if (!Number.isInteger(index) || index < 0 || index >= texts.length || seenIndices.has(index)) {
          throw invalidEmbeddingResponse("response indices are missing, duplicated, or out of range");
        }
        seenIndices.add(index);
        ordered[index] = entry;
      }
    } else {
      ordered.splice(0, ordered.length, ...responseBody.data);
    }
    return ordered.map((entry, index) => validateVector(entry?.embedding, this.dimensions, index));
  }
}

class KimiEmbeddings implements EmbeddingProvider {
  private inner: OpenAIEmbeddings;
  dimensions = 1024;

  constructor(config: ProviderConfig) {
    this.inner = new OpenAIEmbeddings(
      {
        provider: config.provider,
        apiKey: config.apiKey,
        model: config.model,
        baseUrl: "https://api.moonshot.cn/v1",
        signal: config.signal,
      },
      { defaultDimensions: 1024, sendDimensions: false },
    );
  }

  embed(text: string) {
    return this.inner.embed(text);
  }
  embedBatch(texts: string[]) {
    return this.inner.embedBatch(texts);
  }
}

class OllamaEmbeddings implements EmbeddingProvider {
  private model: string;
  private baseUrl: string;
  private signal?: AbortSignal;
  dimensions = 0; // set by init()
  private initialized = false;

  constructor(config: ProviderConfig) {
    this.model = config.model || "nomic-embed-text";
    this.signal = config.signal;
    this.baseUrl = normalizeHttpBaseUrl(config.baseUrl || "http://localhost:11434");
  }

  get nativeDimensions(): number {
    return this.dimensions;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    const probe = await this.embed("dimension probe");
    this.dimensions = probe.length;
    this.initialized = true;
  }

  async embed(text: string): Promise<number[]> {
    const [result] = await this.embedBatch([text]);
    return result;
  }

  async embedBatch(input: string[]): Promise<number[][]> {
    const texts = input.map(wellFormed);
    let resp: Response;
    try {
      resp = await fetch(`${this.baseUrl}/api/embed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: this.model, input: texts }),
        ...(this.signal && { signal: this.signal }),
      });
    } catch (err: any) {
      throw classifyFetchError("Ollama", err);
    }
    if (!resp.ok) throw await responseError("Ollama", resp);
    const data = (await resp.json()) as any;
    if (!data.embeddings || !Array.isArray(data.embeddings)) {
      throw new ProviderError(
        "Ollama",
        "Unexpected response format (missing embeddings array)",
        "Check that Ollama is up to date and the model supports embeddings",
        resp.status,
      );
    }
    if (data.embeddings.length !== texts.length) {
      throw new ProviderError(
        "Ollama",
        `Invalid embedding response: returned ${data.embeddings.length} vectors for ${texts.length} inputs`,
        "Check that Ollama is up to date and the model supports embeddings",
        resp.status,
      );
    }
    const expectedDimensions = this.dimensions || data.embeddings[0]?.length;
    if (!Number.isInteger(expectedDimensions) || expectedDimensions <= 0) {
      throw new ProviderError(
        "Ollama",
        "Invalid embedding response: vector dimensions are missing",
        "Check that Ollama is up to date and the model supports embeddings",
        resp.status,
      );
    }
    if (
      !data.embeddings.every(
        (vector: unknown) =>
          Array.isArray(vector) &&
          vector.length === expectedDimensions &&
          vector.every((value) => typeof value === "number" && Number.isFinite(value)),
      )
    ) {
      throw new ProviderError(
        "Ollama",
        "Invalid embedding response: vectors contain invalid values or dimensions",
        "Check that Ollama is up to date and the model supports embeddings",
        resp.status,
      );
    }
    if (!this.initialized) {
      this.dimensions = expectedDimensions;
      this.initialized = true;
    }
    return data.embeddings;
  }
}

class VoyageEmbeddings implements EmbeddingProvider {
  private apiKey: string;
  private model: string;
  private signal?: AbortSignal;
  dimensions = 1024;

  constructor(config: ProviderConfig) {
    if (!config.apiKey) throw new Error("EMBEDDING_API_KEY required for VoyageAI");
    this.apiKey = config.apiKey;
    this.model = config.model || "voyage-2";
    this.signal = config.signal;
  }

  async embed(text: string): Promise<number[]> {
    const [result] = await this.embedBatch([text]);
    return result;
  }

  async embedBatch(input: string[]): Promise<number[][]> {
    const texts = input.map(wellFormed);
    let resp: Response;
    try {
      resp = await fetch("https://api.voyageai.com/v1/embeddings", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({ input: texts, model: this.model }),
        ...(this.signal && { signal: this.signal }),
      });
    } catch (err: any) {
      throw classifyFetchError("VoyageAI", err, { apiKeyEnvVar: "EMBEDDING_API_KEY" });
    }
    if (!resp.ok) {
      throw await responseError("VoyageAI", resp, { apiKeyEnvVar: "EMBEDDING_API_KEY", secrets: [this.apiKey] });
    }
    const data = (await resp.json()) as any;
    if (!data.data || !Array.isArray(data.data)) {
      throw new ProviderError(
        "VoyageAI",
        "Unexpected response format (missing data array)",
        "Check the API key and model name are correct",
        resp.status,
      );
    }
    if (this.dimensions === 0 || this.dimensions === 1024) {
      this.dimensions = data.data[0].embedding.length;
    }
    return data.data.map((d: any) => d.embedding);
  }
}

class JinaEmbeddings implements EmbeddingProvider {
  private inner: OpenAIEmbeddings;
  dimensions = 1024;

  constructor(config: ProviderConfig) {
    this.inner = new OpenAIEmbeddings(
      {
        provider: config.provider,
        apiKey: config.apiKey,
        baseUrl: "https://api.jina.ai/v1",
        model: config.model || "jina-embeddings-v3",
        signal: config.signal,
      },
      { defaultDimensions: 1024, sendDimensions: false },
    );
  }

  embed(text: string) {
    return this.inner.embed(text);
  }
  embedBatch(texts: string[]) {
    return this.inner.embedBatch(texts);
  }
}

/**
 * Puts the size probe off to the first embed, for a caller that has the size on record and may never embed. The probe
 * then still comes before any vector is handed out, so a model that changed under the same name cannot add vectors of
 * another size to the database.
 */
function probeOnFirstEmbed(provider: OllamaEmbeddings, recorded: number): EmbeddingProvider {
  const probe = async () => {
    await provider.init();
    if (provider.dimensions !== recorded) throw dimensionMismatchError(recorded, provider.dimensions);
  };
  return {
    dimensions: recorded,
    nativeDimensions: recorded,
    embed: async (text) => {
      await probe();
      return provider.embed(text);
    },
    embedBatch: async (texts) => {
      await probe();
      return provider.embedBatch(texts);
    },
  };
}

function withLocalDimensions(provider: EmbeddingProvider, dimensions?: number): EmbeddingProvider {
  if (dimensions === undefined || dimensions === provider.dimensions) return provider;
  if (dimensions > provider.dimensions) {
    throw new Error(
      `EMBEDDING_DIMENSIONS (${dimensions}) exceeds model's native dimensions (${provider.dimensions}). ` +
        `use a value <= ${provider.dimensions} or remove EMBEDDING_DIMENSIONS.`,
    );
  }
  return {
    dimensions,
    nativeDimensions: provider.nativeDimensions,
    embed: async (text) => (await provider.embed(text)).slice(0, dimensions),
    embedBatch: async (texts) => (await provider.embedBatch(texts)).map((vector) => vector.slice(0, dimensions)),
  };
}

export async function createEmbeddingProvider(config: ProviderConfig): Promise<EmbeddingProvider> {
  validateConfiguredDimensions(config);
  switch (config.provider) {
    case "openai":
      return new OpenAIEmbeddings(config);
    case "kimi":
      return withLocalDimensions(new KimiEmbeddings(config), config.dimensions);
    case "ollama": {
      const provider = new OllamaEmbeddings(config);
      const recorded = config.recordedNativeDimensions?.();
      if (recorded !== undefined) return withLocalDimensions(probeOnFirstEmbed(provider, recorded), config.dimensions);
      await provider.init();
      return withLocalDimensions(provider, config.dimensions);
    }
    case "voyageai":
      return withLocalDimensions(new VoyageEmbeddings(config), config.dimensions);
    case "jina":
      return withLocalDimensions(new JinaEmbeddings(config), config.dimensions);
    default:
      throw new Error(`Unknown embedding provider: ${config.provider}`);
  }
}

// Bump whenever prepareEmbeddingText's output format changes. It's folded into
// the embedding config hash so a format change invalidates cached embeddings and
// the scan warns to re-embed, instead of silently mixing old and new text vectors.
// v1: "Pull Request:"/"Issue:" type prefix. v2: no prefix.
// v3: per-model task prefix (see TASK_PREFIXES). Models with no entry emit
// byte-identical text to v2, but the version still bumps: the model name alone
// cannot distinguish vectors cached before a prefix existed for that model.
export const EMBEDDING_TEXT_VERSION = 3;

/**
 * Task instructions some models are trained to receive. Omitting the prompt on
 * a model that expects one measurably degrades it, so benchmarking such a model
 * without this would under-report it and wrongly favour the incumbent.
 *
 * Keyed by ollama slug with the `:tag` stripped. Deliberately an allowlist: an
 * unknown model gets no prefix, because inventing an instruction format a model
 * was not trained on is worse than sending none.
 *
 * Clustering rather than retrieval: this pipeline compares items to each other
 * to find duplicates. It has no query/document asymmetry.
 */
const TASK_PREFIXES: Readonly<Record<string, string>> = Object.freeze({
  // https://ai.google.dev/gemma/docs/embeddinggemma — prompt set includes
  // "task: clustering | query: " for grouping semantically similar text.
  embeddinggemma: "task: clustering | query: ",
});

/** Ollama slugs carry a `:tag` (embeddinggemma:300m); the prompt is a property
 * of the model family, not the quantisation. */
export function taskPrefixFor(model?: string): string {
  if (!model) return "";
  return TASK_PREFIXES[model.split(":")[0].trim().toLowerCase()] ?? "";
}

export type EmbeddingVectorGeneration = "native" | "provider-selected-v1" | "local-truncation-v1";

export function embeddingVectorGeneration(
  provider: string,
  model: string,
  configuredDimensions?: number,
): EmbeddingVectorGeneration {
  if (configuredDimensions === undefined) return "native";
  if (provider !== "openai") return "local-truncation-v1";
  if (!supportsProviderSideDimensionalSelection(model)) return "native";

  const nativeDimensions = OPENAI_MODEL_CAPABILITIES[model]?.nativeDimensions;
  return nativeDimensions !== undefined && configuredDimensions >= nativeDimensions ? "native" : "provider-selected-v1";
}

export function embeddingConfigHash(
  provider: string,
  model: string,
  dimensions: number,
  baseUrl?: string,
  vectorGeneration: EmbeddingVectorGeneration = "native",
): string {
  const legacyHash = `${provider}:${model}:${dimensions}:t${EMBEDDING_TEXT_VERSION}`;
  const endpointHash = baseUrl ? `${legacyHash}:e${endpointFingerprint(baseUrl)}` : legacyHash;

  // Native output and legacy local truncation retain their established hash.
  // Provider-selected reduction is a different vector space and must opt into a versioned identity.
  return vectorGeneration === "provider-selected-v1" ? `${endpointHash}:v${vectorGeneration}` : endpointHash;
}

export function effectiveEmbeddingConfigHash(
  config: Pick<ProviderConfig, "provider" | "model" | "baseUrl" | "dimensions">,
  dimensions: number,
): string {
  return embeddingConfigHash(
    config.provider,
    config.model,
    dimensions,
    config.baseUrl,
    embeddingVectorGeneration(config.provider, config.model, config.dimensions),
  );
}

export function prepareEmbeddingText(item: { title: string; body: string; type: string }, model?: string): string {
  // No type prefix. A leading "Pull Request:" / "Issue:" token systematically
  // pushes an issue away from its own fix PR in embedding space, which fragments
  // a single bug across separate clusters. Only takes effect after a re-embed.
  const title = (item.title || "Untitled").trim();
  const body = (item.body || "").trim().slice(0, 2000);
  const text = body ? `${title}\n\n${body}` : title;
  // Model-specific task instruction, empty for models that do not use one.
  return `${taskPrefixFor(model)}${text}`;
}
