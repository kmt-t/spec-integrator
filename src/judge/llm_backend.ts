import type { Config, LlmBackendConfig, LlmProtocol } from "../config.ts";

const RETRIES = 3;
const RETRY_SLEEP_MS = 2000;
const SYSTEM_ONE_BACKENDS = new Set(["cloud_decision", "local"]);
const BACKEND_LABELS: Readonly<Record<string, string>> = {
  cloud_decision: "Cloud Decision",
  local: "Local",
};
const BACKEND_DEFAULT_MODELS: Readonly<Record<string, string>> = {
  cloud_decision: "perplexity/pplx-decider-v1.3:free",
  local: "nimble-v3:9b-q4_K_M",
};

export interface ChoiceQuestionSpec {
  readonly type: "choice";
  readonly instructions: string;
  readonly criteria: Readonly<Record<string, string>>;
}

export interface ScoreQuestionSpec {
  readonly type: "score";
  readonly instructions: string;
  readonly criteria: readonly string[];
}

export type QuestionSpec = ChoiceQuestionSpec | ScoreQuestionSpec;

export interface Checksheet {
  readonly name: string;
  readonly state: Readonly<Record<string, unknown>>;
  readonly questions: Readonly<Record<string, QuestionSpec>>;
}

export interface ChoiceAnswer {
  readonly type: "choice";
  readonly choice: string;
  readonly confidence: number;
  readonly reason: string;
}

export interface ScoreAnswer {
  readonly type: "score";
  readonly score: number;
  readonly reason: string;
}

export type NormalizedAnswer = ChoiceAnswer | ScoreAnswer;

export class LLMBackendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LLMBackendError";
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveBackendConfig(config: Config, backend: string): LlmBackendConfig {
  const configured = config.llmJudge.backends[backend];
  if (configured) return configured;
  if (backend === "cloud_decision") {
    return {
      apiKeyEnv: "OPENROUTER_API_KEY",
      endpoint: "https://openrouter.ai/api/alpha/decisions",
      model: BACKEND_DEFAULT_MODELS.cloud_decision!,
      requiresApiKey: true,
      contextWindowTokens: null,
      protocol: "system_one",
      timeoutSeconds: 90,
      extraBody: {},
    };
  }
  if (SYSTEM_ONE_BACKENDS.has(backend)) {
    throw new Error(`System One backend '${backend}' is not configured.`);
  }
  throw new Error(`Unsupported checksheet backend: '${backend}'`);
}

export function getBackendProtocol(config: Config, backend: string): LlmProtocol | "mock" {
  if (backend === "mock") return "mock";
  return resolveBackendConfig(config, backend).protocol;
}

export function getBackendLabel(backend: string): string {
  return BACKEND_LABELS[backend] ?? backend;
}

function extractJsonObject(rawContent: string): Record<string, unknown> {
  let cleaned = rawContent.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(cleaned);
  if (fenceMatch?.[1]) {
    cleaned = fenceMatch[1].trim();
  }
  try {
    const parsed: unknown = JSON.parse(cleaned);
    if (isRecord(parsed)) return parsed;
  } catch {
    // Fallback: locate the first top-level JSON object brace pair.
  }
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const parsed: unknown = JSON.parse(cleaned.slice(start, end + 1));
    if (isRecord(parsed)) return parsed;
  }
  throw new Error("OpenAI chat response did not contain a JSON object");
}

function normalizeAnswers(
  raw: unknown,
  questions: Readonly<Record<string, QuestionSpec>>,
  label: string,
  requireReason: boolean,
): Record<string, NormalizedAnswer> {
  if (!isRecord(raw) || !isRecord(raw.answers)) {
    throw new Error(`${label} response JSON has no 'answers' object`);
  }
  const rawAnswers = raw.answers;
  const normalized: Record<string, NormalizedAnswer> = {};
  for (const [qId, spec] of Object.entries(questions)) {
    const ans = rawAnswers[qId];
    if (!isRecord(ans)) {
      throw new Error(`${label} response is missing answer object for '${qId}'`);
    }
    const rawReason = ans.reason;
    const reason = typeof rawReason === "string" ? rawReason.trim() : "";
    if (requireReason && !reason) {
      throw new Error(`${label} response must provide a non-empty 'reason' for '${qId}'`);
    }
    if (spec.type === "choice") {
      const choice = ans.choice;
      if (typeof choice !== "string" || !(choice in spec.criteria)) {
        throw new Error(`${label} returned invalid choice ${JSON.stringify(choice)} for '${qId}'`);
      }
      const conf = ans.confidence;
      if (typeof conf !== "number" || Number.isNaN(conf) || conf < 0 || conf > 1) {
        throw new Error(`${label} returned invalid confidence for '${qId}'`);
      }
      normalized[qId] = {
        type: "choice",
        choice,
        confidence: conf,
        reason: requireReason ? reason : "",
      };
    } else {
      const score = ans.score;
      if (typeof score !== "number" || Number.isNaN(score) || score < 0 || score > 4) {
        throw new Error(`${label} returned invalid score for '${qId}'`);
      }
      normalized[qId] = {
        type: "score",
        score,
        reason: requireReason ? reason : "",
      };
    }
  }
  return normalized;
}

function buildOpenAiMessages(
  state: Readonly<Record<string, unknown>>,
  questions: Readonly<Record<string, QuestionSpec>>,
): Array<{ role: "system" | "user"; content: string }> {
  const systemPrompt =
    "You are a strict specification review judge. Evaluate ONLY using the provided JSON `state` " +
    "and answer EVERY question in `questions`.\n" +
    "Respond with a single valid JSON object ONLY (no prose outside JSON, no markdown code fences) " +
    "matching this schema:\n" +
    "{\n" +
    '  "answers": {\n' +
    '    "<question_id>": {\n' +
    '      // For type "choice": include "choice" (exact key from criteria), ' +
    '"confidence" (float 0.0 to 1.0), and "reason" (non-empty concise rationale citing evidence in state).\n' +
    '      // For type "score": include "score" (float 0.0 to 4.0 matching the 5-level criteria 0..4), ' +
    'and "reason" (non-empty concise rationale citing evidence in state).\n' +
    "    }\n" +
    "  }\n" +
    "}\n" +
    "Every question ID in `questions` must be present in `answers`, and every answer must include a " +
    "non-empty `reason` string.";
  return [
    { role: "system", content: systemPrompt },
    { role: "user", content: JSON.stringify({ state, questions }, null, 2) },
  ];
}

async function postWithRetry(
  endpoint: string,
  headers: Record<string, string>,
  payload: unknown,
  timeoutSeconds: number,
  label: string,
): Promise<unknown> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < RETRIES; attempt += 1) {
    try {
      const resp = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutSeconds * 1000),
      });
      if (resp.status !== 200) {
        const body = await resp.text();
        if (resp.status >= 400 && resp.status < 500 && resp.status !== 429) {
          throw new LLMBackendError(`${label} API returned status ${resp.status}: ${body}`);
        }
        throw new Error(`${label} API returned status ${resp.status}: ${body}`);
      }
      return await resp.json();
    } catch (err) {
      if (err instanceof LLMBackendError) throw err;
      lastErr = err;
      if (attempt < RETRIES - 1) {
        await sleep(RETRY_SLEEP_MS);
      }
    }
  }
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new LLMBackendError(`Failed to call ${label} API after ${RETRIES} attempts: ${msg}`);
}

export async function submitChecksheet(
  config: Config,
  sheet: Checksheet,
  backend: string,
  model?: string,
): Promise<Record<string, NormalizedAnswer>> {
  const bConfig = resolveBackendConfig(config, backend);
  const label = getBackendLabel(backend);
  const headers: Record<string, string> = { "Content-Type": "application/json" };

  if (bConfig.protocol === "system_one") {
    const apiKeyEnv = bConfig.apiKeyEnv || "OPENROUTER_API_KEY";
    const apiKey = bConfig.requiresApiKey ? (process.env[apiKeyEnv] ?? "") : "";
    if (bConfig.requiresApiKey && !apiKey) {
      throw new Error(`API key environment variable '${apiKeyEnv}' is not set for '${backend}'.`);
    }
    const selectedModel = model ?? (bConfig.model || BACKEND_DEFAULT_MODELS[backend] || "");
    const endpoint =
      bConfig.endpoint || (backend === "cloud_decision" ? "https://openrouter.ai/api/alpha/decisions" : "");
    if (!endpoint) {
      throw new Error(`System One endpoint is not configured for '${backend}'.`);
    }
    if (bConfig.requiresApiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
      headers["HTTP-Referer"] = "https://github.com/spec-integrator";
      headers["X-Title"] = `${config.project.name} Spec Integrator`;
    }
    const payload = { model: selectedModel, state: sheet.state, questions: sheet.questions };
    const data = await postWithRetry(endpoint, headers, payload, bConfig.timeoutSeconds, label);
    return normalizeAnswers(data, sheet.questions, label, false);
  }

  const apiKeyEnv = bConfig.apiKeyEnv || "OPENAI_API_KEY";
  const apiKey = bConfig.requiresApiKey ? (process.env[apiKeyEnv] ?? "") : "";
  if (bConfig.requiresApiKey && !apiKey) {
    throw new Error(`API key environment variable '${apiKeyEnv}' is not set for '${backend}'.`);
  }
  const selectedModel = model ?? bConfig.model;
  if (!selectedModel) {
    throw new Error(`Model is not configured for OpenAI chat backend '${backend}'.`);
  }
  if (!bConfig.endpoint) {
    throw new Error(`OpenAI chat endpoint is not configured for '${backend}'.`);
  }
  if (bConfig.requiresApiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  const payload = {
    ...bConfig.extraBody,
    model: selectedModel,
    messages: buildOpenAiMessages(sheet.state, sheet.questions),
    temperature: 0.0,
    response_format: { type: "json_object" },
  };
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < RETRIES; attempt += 1) {
    try {
      const data = await postWithRetry(
        bConfig.endpoint,
        headers,
        payload,
        bConfig.timeoutSeconds,
        label,
      );
      if (!isRecord(data) || !Array.isArray(data.choices) || data.choices.length === 0) {
        throw new Error(`${label} API response has no 'choices' entries`);
      }
      const first = data.choices[0];
      const msg = isRecord(first) && isRecord(first.message) ? first.message : null;
      const content = msg && typeof msg.content === "string" ? msg.content : "";
      if (!content.trim()) {
        throw new Error(`${label} API response message content is empty`);
      }
      const parsed = extractJsonObject(content);
      return normalizeAnswers(parsed, sheet.questions, label, true);
    } catch (err) {
      if (err instanceof LLMBackendError) throw err;
      lastErr = err;
      if (attempt < RETRIES - 1) {
        await sleep(RETRY_SLEEP_MS);
      }
    }
  }
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new LLMBackendError(`Failed to call ${label} API after ${RETRIES} attempts: ${msg}`);
}
