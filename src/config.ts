import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** Output formats Mistral's speech endpoint can return. */
export const SPEECH_FORMATS = ["pcm", "wav", "mp3", "flac", "opus"] as const;
export type SpeechFormat = (typeof SPEECH_FORMATS)[number];

/** An OpenAI-compatible chat-completions endpoint. */
export type LlmProvider = { baseUrl: string; apiKey: string };

export type Config = {
  port: number;
  mistralApiKey: string;
  authToken: string;
  /** Longest lifetime `POST /v1/tokens` may grant a session token. */
  sessionTokenMaxTtlSec: number;
  /** Allowed browser origins, or "*" to disable the check (dev only). */
  allowedOrigins: string[] | "*";
  batchModel: string;
  realtimeModel: string;
  ttsModel: string;
  /** Default preset/saved voice, or "" to let Mistral pick its default. */
  ttsVoice: string;
  /** Default output audio format when the request omits one. */
  ttsFormat: SpeechFormat;
  /** Max characters accepted per synthesis request. */
  maxTtsChars: number;
  maxUploadBytes: number;
  maxSessions: number;
  maxSessionMs: number;
  idleTimeoutMs: number;
  defaultTargetDelayMs: number;
  mistralBaseUrl: string;
  mistralWsUrl: string;
  /**
   * LLM endpoints for /v1/converse, by name. "default" always exists (Mistral
   * unless LLM_BASE_URL says otherwise); "openrouter" exists when
   * OPENROUTER_API_KEY is set; others come from
   * LLM_PROVIDER_<NAME>_BASE_URL / _API_KEY.
   */
  llmProviders: Record<string, LlmProvider>;
  /** Provider and model used when a conversation doesn't ask for one. */
  llmDefaultProvider: string;
  llmModel: string;
  /** What a client may pick per conversation besides the default; "*" = anything. */
  llmAllowedModels: "*" | { provider: string; model: string }[];
  /**
   * Decision ("System One") model access: OpenRouter's Decisions API by
   * default. An empty key disables /v1/decide and the conversation's fast
   * decisions (it then relies on simple rules).
   */
  deciderUrl: string;
  deciderApiKey: string;
  deciderModel: string;
  /** A conversation waits at most this long for a decision before using its rule of thumb. */
  deciderTimeoutMs: number;
  /**
   * How /v1/converse speaks: "realtime" streams the reply's text into
   * Mistral's speech WebSocket as it is written (falls back to "http" when
   * that fails); "http" makes one speech request per sentence.
   */
  converseTts: "realtime" | "http";
  /** Sample encoding of Mistral's raw `pcm` speech output ("auto" detects it). */
  ttsPcmEncoding: "auto" | "s16le" | "f32le";
  /** After a turn ends, wait this long for late transcript text before answering. */
  converseSettleMs: number;
  /** Gladia API key; "" disables the /v1/gladia/* endpoints. */
  gladiaApiKey: string;
  gladiaBaseUrl: string;
  /**
   * Pre-recorded model. "solaria-1" (default): 100+ languages, best on
   * clean/formal/read speech, also the only one available live. "solaria-3":
   * best on noisy/production audio, but async-only and restricted to a
   * single language among en/fr/de/es/it (see SOLARIA_3_LANGUAGES).
   */
  gladiaBulkModel: "solaria-1" | "solaria-3";
  /** Live model override, or "" to let Gladia pick its default (solaria-1; the only model live supports as of writing). */
  gladiaLiveModel: string;
  /** Region for live sessions ("eu-west", "us-west"), or "" for Gladia's default. */
  gladiaRegion: string;
  /** Bulk transcription polling cadence and cap. */
  gladiaPollIntervalMs: number;
  gladiaPollTimeoutMs: number;
  /**
   * Hosts `source_url` may point to for /v1/media/*. Empty disables the
   * media module (routes answer 503 media_disabled).
   */
  mediaAllowedSourceHosts: string[];
  /** Per-job scratch directories live under here (purged at startup). */
  mediaWorkDir: string;
  mediaMaxSourceBytes: number;
  mediaMaxDurationSec: number;
  mediaMaxConcurrentJobs: number;
  mediaJobTtlMs: number;
  /** Timeout of each ffmpeg / ffprobe invocation (SIGKILL). */
  mediaFfmpegTimeoutMs: number;
  /** silencedetect noise floor, in dB (negative). */
  mediaSilenceNoiseDb: number;
  /** silencedetect minimum silence duration, in seconds. */
  mediaSilenceMinSec: number;
  /** Half-width of the window searched for a silence around each target cut. */
  mediaSilenceWindowSec: number;
  /** A trailing part shorter than this is merged into the previous one. */
  mediaMinLastPartSec: number;
};

function intEnv(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid ${name}: expected a positive integer, got "${raw}"`);
  }
  return value;
}

function positiveFloatEnv(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid ${name}: expected a positive number, got "${raw}"`);
  }
  return value;
}

/** dB thresholds are negative, which `intEnv` rejects. */
function negativeIntEnv(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value >= 0) {
    throw new Error(`Invalid ${name}: expected a negative integer (e.g. -35), got "${raw}"`);
  }
  return value;
}

/** Accepts bare hosts ("files.example.com") or pasted URLs ("https://files.example.com/"). */
function parseHostList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      if (!entry.includes("://")) return entry.replace(/\/.*$/, "").toLowerCase();
      try {
        return new URL(entry).host;
      } catch {
        throw new Error(`Invalid MEDIA_ALLOWED_SOURCE_HOSTS entry "${entry}"`);
      }
    });
}

const PROVIDER_ENV = /^LLM_PROVIDER_([A-Z0-9_]+)_BASE_URL$/;
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/**
 * `model` (default provider) or `provider:model`. Model ids can contain ":"
 * themselves (e.g. "llama3:8b"): only a known provider name counts as a prefix.
 */
function parseModelRef(
  entry: string,
  providers: Record<string, LlmProvider>,
): { provider: string; model: string } {
  const colon = entry.indexOf(":");
  const prefix = colon > 0 ? entry.slice(0, colon).toLowerCase() : "";
  if (prefix && providers[prefix]) return { provider: prefix, model: entry.slice(colon + 1) };
  return { provider: "default", model: entry };
}

function loadLlmProviders(
  env: Record<string, string | undefined>,
): Record<string, LlmProvider> {
  const providers: Record<string, LlmProvider> = {
    default: {
      baseUrl: (env["LLM_BASE_URL"] || `${env["MISTRAL_BASE_URL"] || "https://api.mistral.ai"}/v1`).replace(/\/$/, ""),
      apiKey: env["LLM_API_KEY"] || env["MISTRAL_API_KEY"] || "",
    },
  };
  if (env["OPENROUTER_API_KEY"]) {
    providers["openrouter"] = { baseUrl: OPENROUTER_BASE_URL, apiKey: env["OPENROUTER_API_KEY"] };
  }
  for (const [key, value] of Object.entries(env)) {
    const match = PROVIDER_ENV.exec(key);
    if (!match || !value) continue;
    const name = (match[1] as string).toLowerCase();
    const apiKey = env[`LLM_PROVIDER_${match[1]}_API_KEY`];
    if (!apiKey) throw new Error(`${key} is set but LLM_PROVIDER_${match[1]}_API_KEY is missing`);
    providers[name] = { baseUrl: value.replace(/\/$/, ""), apiKey };
  }
  return providers;
}

/** Entries are `model` (default provider) or `provider:model`; `*` allows anything. */
function parseAllowedModels(
  raw: string | undefined,
  providers: Record<string, LlmProvider>,
): "*" | { provider: string; model: string }[] {
  if (!raw) return [];
  if (raw.trim() === "*") return "*";
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => parseModelRef(entry, providers));
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const missing = ["MISTRAL_API_KEY", "AUTH_TOKEN", "ALLOWED_ORIGINS"].filter((k) => !env[k]);
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }

  const ttsFormat = (env["TTS_FORMAT"] || "pcm").toLowerCase();
  if (!(SPEECH_FORMATS as readonly string[]).includes(ttsFormat)) {
    throw new Error(`Invalid TTS_FORMAT "${ttsFormat}": use one of ${SPEECH_FORMATS.join(", ")}`);
  }

  const gladiaBulkModel = env["GLADIA_BULK_MODEL"] || "solaria-1";
  if (gladiaBulkModel !== "solaria-1" && gladiaBulkModel !== "solaria-3") {
    throw new Error(`Invalid GLADIA_BULK_MODEL "${gladiaBulkModel}": use "solaria-1" or "solaria-3"`);
  }

  const authToken = env["AUTH_TOKEN"] as string;
  if (authToken.length < 32) {
    console.warn("[config] AUTH_TOKEN is shorter than 32 characters; use e.g. `openssl rand -hex 32`");
  }

  const rawOrigins = env["ALLOWED_ORIGINS"] as string;
  let allowedOrigins: string[] | "*";
  if (rawOrigins.trim() === "*") {
    console.warn("[config] ALLOWED_ORIGINS=* disables the origin check; do not use in production");
    allowedOrigins = "*";
  } else {
    allowedOrigins = rawOrigins
      .split(",")
      .map((s) => s.trim().replace(/\/$/, ""))
      .filter(Boolean);
    if (allowedOrigins.length === 0) {
      throw new Error("ALLOWED_ORIGINS must list at least one origin, or be `*`");
    }
  }

  const llmProviders = loadLlmProviders(env);
  // The voice needs a fast first word more than depth: a small direct model
  // by default. An OpenRouter key adds the `openrouter` provider (and the
  // decision model) without changing this; pick another model with LLM_MODEL.
  const defaultLlm = parseModelRef(env["LLM_MODEL"] || "mistral-small-latest", llmProviders);

  const converseTts = env["CONVERSE_TTS"] || "realtime";
  if (converseTts !== "realtime" && converseTts !== "http") {
    throw new Error(`Invalid CONVERSE_TTS "${converseTts}": use "realtime" or "http"`);
  }
  const ttsPcmEncoding = env["TTS_PCM_ENCODING"] || "auto";
  if (ttsPcmEncoding !== "auto" && ttsPcmEncoding !== "s16le" && ttsPcmEncoding !== "f32le") {
    throw new Error(`Invalid TTS_PCM_ENCODING "${ttsPcmEncoding}": use "auto", "s16le" or "f32le"`);
  }

  return {
    port: intEnv(env, "PORT", 3000),
    mistralApiKey: env["MISTRAL_API_KEY"] as string,
    authToken,
    sessionTokenMaxTtlSec: intEnv(env, "SESSION_TOKEN_MAX_TTL_SEC", 60 * 60),
    allowedOrigins,
    batchModel: env["BATCH_MODEL"] || "voxtral-mini-transcribe-3-0",
    realtimeModel: env["REALTIME_MODEL"] || "voxtral-mini-transcribe-realtime-3-0",
    // Set here only, no environment variable: a stale one on the host would
    // silently override it. A request can still pass `model` to /v1/speak.
    ttsModel: "voxtral-mini-tts-3-1",
    // Mistral's preset "Marie - Neutral" (`fr_marie_neutral`), used for every
    // language. Set here only, like the model; a client can still pick a voice.
    ttsVoice: "5a271406-039d-46fe-835b-fbbb00eaf08d",
    ttsFormat: ttsFormat as SpeechFormat,
    maxTtsChars: intEnv(env, "MAX_TTS_CHARS", 8000),
    maxUploadBytes: intEnv(env, "MAX_UPLOAD_BYTES", 25 * 1024 * 1024),
    maxSessions: intEnv(env, "MAX_SESSIONS", 20),
    maxSessionMs: intEnv(env, "MAX_SESSION_MS", 30 * 60 * 1000),
    idleTimeoutMs: intEnv(env, "IDLE_TIMEOUT_MS", 60 * 1000),
    defaultTargetDelayMs: intEnv(env, "DEFAULT_TARGET_DELAY_MS", 480),
    mistralBaseUrl: env["MISTRAL_BASE_URL"] || "https://api.mistral.ai",
    mistralWsUrl: env["MISTRAL_WS_URL"] || "wss://api.mistral.ai",
    llmProviders,
    llmDefaultProvider: defaultLlm.provider,
    llmModel: defaultLlm.model,
    llmAllowedModels: parseAllowedModels(env["LLM_MODELS"], llmProviders),
    deciderUrl: env["DECIDER_URL"] || "https://openrouter.ai/api/alpha/decisions",
    deciderApiKey: env["DECIDER_API_KEY"] || env["OPENROUTER_API_KEY"] || "",
    deciderModel: env["DECIDER_MODEL"] || "typesafe/jev-1.13",
    deciderTimeoutMs: intEnv(env, "DECIDER_TIMEOUT_MS", 400),
    converseTts,
    ttsPcmEncoding,
    converseSettleMs: intEnv(env, "CONVERSE_SETTLE_MS", 150),
    gladiaApiKey: env["GLADIA_API_KEY"] || "",
    gladiaBaseUrl: (env["GLADIA_BASE_URL"] || "https://api.gladia.io").replace(/\/$/, ""),
    gladiaBulkModel,
    gladiaLiveModel: env["GLADIA_LIVE_MODEL"] || "",
    gladiaRegion: env["GLADIA_REGION"] || "",
    gladiaPollIntervalMs: intEnv(env, "GLADIA_POLL_INTERVAL_MS", 1000),
    gladiaPollTimeoutMs: intEnv(env, "GLADIA_POLL_TIMEOUT_MS", 5 * 60 * 1000),
    mediaAllowedSourceHosts: parseHostList(env["MEDIA_ALLOWED_SOURCE_HOSTS"]),
    mediaWorkDir: resolve(env["MEDIA_WORK_DIR"] || join(tmpdir(), "media-jobs")),
    mediaMaxSourceBytes: intEnv(env, "MEDIA_MAX_SOURCE_BYTES", 600 * 1024 * 1024),
    mediaMaxDurationSec: intEnv(env, "MEDIA_MAX_DURATION_SEC", 8 * 3600),
    mediaMaxConcurrentJobs: intEnv(env, "MEDIA_MAX_CONCURRENT_JOBS", 2),
    mediaJobTtlMs: intEnv(env, "MEDIA_JOB_TTL_MS", 60 * 60 * 1000),
    mediaFfmpegTimeoutMs: intEnv(env, "MEDIA_FFMPEG_TIMEOUT_MS", 15 * 60 * 1000),
    mediaSilenceNoiseDb: negativeIntEnv(env, "MEDIA_SILENCE_NOISE_DB", -35),
    mediaSilenceMinSec: positiveFloatEnv(env, "MEDIA_SILENCE_MIN_SEC", 0.4),
    mediaSilenceWindowSec: intEnv(env, "MEDIA_SILENCE_WINDOW_SEC", 60),
    mediaMinLastPartSec: intEnv(env, "MEDIA_MIN_LAST_PART_SEC", 30),
  };
}
