import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { matchGlob, normalizeRelPath, toPosix } from "./glob.ts";
import type { Tier } from "./models.ts";

export const SUPPORTED_LLM_PROTOCOLS = ["system_one", "openai_chat"] as const;
export type LlmProtocol = (typeof SUPPORTED_LLM_PROTOCOLS)[number];

export interface TierConfig {
  readonly tier: Tier;
  readonly name: string;
  readonly pathPattern: string;
  readonly description: string;
}

export interface KeywordRule {
  readonly pattern: string;
  readonly definedIn: string;
  readonly description: string;
}

export interface EvidenceConfig {
  readonly enabled: boolean;
  readonly artifactExtensions: readonly string[];
  readonly ignoreArtifactRefs: readonly string[];
}

export interface InvariantRule {
  readonly id: string;
  readonly forbidden: readonly string[];
  readonly scope: readonly string[];
  readonly exclude: readonly string[];
  readonly canonical: string;
  readonly reason: string;
}

export interface ConsistencyConfig {
  readonly enabled: boolean;
  readonly symbolPatterns: readonly string[];
  readonly extraScanGlobs: readonly string[];
  readonly invariants: readonly InvariantRule[];
}

export interface IdentifierConfig {
  readonly enabled: boolean;
  readonly patterns: Readonly<Record<string, string>>;
  readonly candidatePattern: string;
  readonly rangeNotation: string;
  readonly scanGlobs: readonly string[];
  readonly testDefinitionGlobs: readonly string[];
  readonly benchmarkDefinitionGlobs: readonly string[];
  readonly formalDefinitionGlobs: readonly string[];
  readonly gotchaDefinitionGlobs: readonly string[];
  readonly adrDefinitionGlobs: readonly string[];
}

export interface ObligationConfig {
  readonly enabled: boolean;
  readonly requireAssessment: boolean;
  readonly requireJudge: boolean;
  readonly riskThreshold: number;
  readonly requireFullCoverage: boolean;
  readonly forbiddenBackends: readonly string[];
}

export interface WitVerificationConfig {
  readonly witDirName: string;
  readonly tag: string;
}

export interface BenchmarkVerificationConfig {
  readonly benchmarkDirName: string;
  readonly tag: string;
}

export interface LlmBackendConfig {
  readonly apiKeyEnv: string;
  readonly endpoint: string;
  readonly model: string;
  readonly requiresApiKey: boolean;
  readonly contextWindowTokens: number | null;
  readonly protocol: LlmProtocol;
  readonly timeoutSeconds: number;
  readonly extraBody: Readonly<Record<string, unknown>>;
}

export interface LlmCheckRule {
  readonly id: string;
  readonly name: string;
  readonly mode: readonly string[];
  readonly enabled: boolean;
  readonly severity: string;
  readonly prompt: string;
  readonly promptFile: string;
}

export interface LlmJudgeConfig {
  readonly tag: string;
  readonly defaultBackend: string;
  readonly backends: Readonly<Record<string, LlmBackendConfig>>;
  readonly sectionCharBudget: number;
  readonly errorScoreThreshold: number;
  readonly checks: readonly LlmCheckRule[];
}

export interface ProjectConfig {
  readonly name: string;
  readonly docsRoot: string;
  readonly cacheDb: string;
  readonly excludePatterns: readonly string[];
}

export interface Config {
  readonly version: string;
  readonly project: ProjectConfig;
  readonly tiers: readonly TierConfig[];
  readonly keywords: Readonly<Record<string, KeywordRule>>;
  readonly keywordRegistrySources: Readonly<Record<string, string | null>>;
  readonly witVerification: WitVerificationConfig;
  readonly benchmarkVerification: BenchmarkVerificationConfig;
  readonly llmJudge: LlmJudgeConfig;
  readonly evidence: EvidenceConfig;
  readonly obligation: ObligationConfig;
  readonly consistency: ConsistencyConfig;
  readonly identifiers: IdentifierConfig;
  readonly configDir: string;
}

// ---------------------------------------------------------------------------
// Strict boundary parsers (no unchecked casts)
// ---------------------------------------------------------------------------
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined || value === null) {
    return {};
  }
  if (!isRecord(value)) {
    throw new Error(`Expected mapping for '${label}'`);
  }
  return value;
}

function readString(obj: Record<string, unknown>, key: string, fallback: string): string {
  const v = obj[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "string") return String(v);
  return v;
}

function readBool(obj: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const v = obj[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "boolean") {
    throw new Error(`Expected boolean for '${key}'`);
  }
  return v;
}

function readInt(obj: Record<string, unknown>, key: string, fallback: number): number {
  const v = obj[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v)) {
    throw new Error(`Expected integer for '${key}'`);
  }
  return v;
}

function readNumber(obj: Record<string, unknown>, key: string, fallback: number): number {
  const v = obj[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "number" || Number.isNaN(v)) {
    throw new Error(`Expected number for '${key}'`);
  }
  return v;
}

function readStringArray(
  obj: Record<string, unknown>,
  key: string,
  fallback: readonly string[],
): string[] {
  const v = obj[key];
  if (v === undefined || v === null) return [...fallback];
  if (!Array.isArray(v) || !v.every((item) => typeof item === "string")) {
    throw new Error(`Expected string array for '${key}'`);
  }
  return [...v];
}

function readStringMap(
  obj: Record<string, unknown>,
  key: string,
  fallback: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const v = obj[key];
  if (v === undefined || v === null) return { ...fallback };
  if (!isRecord(v)) {
    throw new Error(`Expected mapping for '${key}'`);
  }
  const out: Record<string, string> = {};
  for (const [k, item] of Object.entries(v)) {
    if (typeof item !== "string") {
      throw new Error(`Expected string value for '${key}.${k}'`);
    }
    out[k] = item;
  }
  return out;
}

function parseTierValue(raw: unknown): Tier {
  if (typeof raw === "number" && Number.isInteger(raw)) return raw;
  if (typeof raw === "string") {
    if (raw === "meta") return "meta";
    if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10);
  }
  return null;
}

function parseBackend(name: string, raw: unknown): LlmBackendConfig {
  const obj = asRecord(raw, `llm_judge.backends.${name}`);
  const protocolRaw = readString(obj, "protocol", "system_one");
  if (protocolRaw !== "system_one" && protocolRaw !== "openai_chat") {
    throw new Error(
      `llm_judge.backends.${name}.protocol must be one of ${SUPPORTED_LLM_PROTOCOLS.join(", ")}, got '${protocolRaw}'`,
    );
  }
  const timeoutSeconds = readInt(obj, "timeout_seconds", 90);
  if (timeoutSeconds < 1) {
    throw new Error(`llm_judge.backends.${name}.timeout_seconds must be a positive integer`);
  }
  const ctxRaw = obj.context_window_tokens;
  let contextWindowTokens: number | null = null;
  if (ctxRaw !== undefined && ctxRaw !== null) {
    if (typeof ctxRaw !== "number" || !Number.isInteger(ctxRaw) || ctxRaw < 1) {
      throw new Error(`llm_judge.backends.${name}.context_window_tokens must be a positive integer`);
    }
    contextWindowTokens = ctxRaw;
  }
  const extraBodyRaw = obj.extra_body;
  if (extraBodyRaw !== undefined && extraBodyRaw !== null && !isRecord(extraBodyRaw)) {
    throw new Error(`llm_judge.backends.${name}.extra_body must be a mapping`);
  }
  return {
    apiKeyEnv: readString(obj, "api_key_env", ""),
    endpoint: readString(obj, "endpoint", ""),
    model: readString(obj, "model", ""),
    requiresApiKey: readBool(obj, "requires_api_key", true),
    contextWindowTokens,
    protocol: protocolRaw,
    timeoutSeconds,
    extraBody: isRecord(extraBodyRaw) ? extraBodyRaw : {},
  };
}

function parseInvariants(raw: unknown): InvariantRule[] {
  if (!Array.isArray(raw)) return [];
  const out: InvariantRule[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    out.push({
      id: readString(item, "id", "invariant"),
      forbidden: readStringArray(item, "forbidden", []),
      scope: readStringArray(item, "scope", ["**/*"]),
      exclude: readStringArray(item, "exclude", []),
      canonical: readString(item, "canonical", ""),
      reason: readString(item, "reason", ""),
    });
  }
  return out;
}

const DEFAULT_EXCLUDES = ["**/FORMAT.md", "FORMAT.md"] as const;
const DEFAULT_ARTIFACT_EXTENSIONS = [
  "py",
  "md",
  "wit",
  "lean",
  "tla",
  "json",
  "cfg",
  "yaml",
  "yml",
] as const;

export function defaultConfig(configDir: string = process.cwd()): Config {
  return {
    version: "1.0",
    project: {
      name: "Spec Project",
      docsRoot: "docs",
      cacheDb: ".spec-integrator/doc_cache.db",
      excludePatterns: [...DEFAULT_EXCLUDES],
    },
    tiers: [],
    keywords: {},
    keywordRegistrySources: {},
    witVerification: { witDirName: "wit", tag: "{VERIFY_WIT}" },
    benchmarkVerification: { benchmarkDirName: "benchmarks", tag: "{VERIFY_BENCHMARK}" },
    llmJudge: {
      tag: "{VERIFY_LLM}",
      defaultBackend: "local",
      backends: {},
      sectionCharBudget: 8000,
      errorScoreThreshold: 0.7,
      checks: [],
    },
    evidence: {
      enabled: true,
      artifactExtensions: [...DEFAULT_ARTIFACT_EXTENSIONS],
      ignoreArtifactRefs: [],
    },
    obligation: {
      enabled: true,
      requireAssessment: true,
      requireJudge: true,
      riskThreshold: 4,
      requireFullCoverage: true,
      forbiddenBackends: ["mock"],
    },
    consistency: {
      enabled: true,
      symbolPatterns: [String.raw`\b[A-Z0-9_]+_(?:CONF|CONFIG|MAX|MIN|SIZE|BASE|LIMIT)\b`],
      extraScanGlobs: ["inc/**/*.hxx", "inc/*.hxx", "src/**/*.hxx"],
      invariants: [],
    },
    identifiers: {
      enabled: false,
      patterns: {},
      candidatePattern: "",
      rangeNotation: "..",
      scanGlobs: [],
      testDefinitionGlobs: [],
      benchmarkDefinitionGlobs: [],
      formalDefinitionGlobs: [],
      gotchaDefinitionGlobs: [],
      adrDefinitionGlobs: [],
    },
    configDir: path.resolve(configDir),
  };
}

export function loadConfig(configPath: string): Config {
  const resolved = path.resolve(configPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Config file not found: ${resolved}`);
  }
  const parsed: unknown = YAML.parse(fs.readFileSync(resolved, "utf8"));
  const data = asRecord(parsed, resolved);
  const configDir = path.dirname(resolved);
  const base = defaultConfig(configDir);

  const projRaw = asRecord(data.project, "project");
  const customExcludes = readStringArray(projRaw, "exclude_patterns", []);
  const excludePatterns = [...new Set([...DEFAULT_EXCLUDES, ...customExcludes])];

  const tiers: TierConfig[] = [];
  if (Array.isArray(data.tiers)) {
    for (const rawTier of data.tiers) {
      if (!isRecord(rawTier)) continue;
      tiers.push({
        tier: parseTierValue(rawTier.tier),
        name: readString(rawTier, "name", ""),
        pathPattern: readString(rawTier, "path_pattern", ""),
        description: readString(rawTier, "description", ""),
      });
    }
  }

  const keywords: Record<string, KeywordRule> = {};
  const keywordsRaw = asRecord(data.keywords, "keywords");
  for (const [k, rawRule] of Object.entries(keywordsRaw)) {
    const r = asRecord(rawRule, `keywords.${k}`);
    keywords[k] = {
      pattern: readString(r, "pattern", ""),
      definedIn: readString(r, "defined_in", ""),
      description: readString(r, "description", ""),
    };
  }

  const llmRaw = asRecord(data.llm_judge, "llm_judge");
  const backendsRaw = asRecord(llmRaw.backends, "llm_judge.backends");
  const backends: Record<string, LlmBackendConfig> = {};
  for (const [name, rawBackend] of Object.entries(backendsRaw)) {
    backends[name] = parseBackend(name, rawBackend);
  }
  const checks: LlmCheckRule[] = [];
  if (Array.isArray(llmRaw.checks)) {
    for (const rawCheck of llmRaw.checks) {
      if (!isRecord(rawCheck)) continue;
      const id = readString(rawCheck, "id", "");
      if (!id) continue;
      const modeRaw = rawCheck.mode;
      const mode =
        typeof modeRaw === "string"
          ? [modeRaw]
          : readStringArray(rawCheck, "mode", ["single", "link_pair"]);
      checks.push({
        id,
        name: readString(rawCheck, "name", ""),
        mode,
        enabled: readBool(rawCheck, "enabled", true),
        severity: readString(rawCheck, "severity", "ERROR"),
        prompt: readString(rawCheck, "prompt", ""),
        promptFile: readString(rawCheck, "prompt_file", ""),
      });
    }
  }
  const errorScoreThreshold = readNumber(llmRaw, "error_score_threshold", 0.7);
  if (errorScoreThreshold < 0 || errorScoreThreshold > 1) {
    throw new Error("llm_judge.error_score_threshold must be between 0 and 1");
  }

  const csRaw = asRecord(data.consistency, "consistency");
  const invariants = parseInvariants(csRaw.invariants);
  const invFile = readString(csRaw, "invariants_file", "");
  if (invFile) {
    const invPath = path.isAbsolute(invFile) ? invFile : path.join(configDir, invFile);
    if (fs.existsSync(invPath)) {
      const extra = asRecord(YAML.parse(fs.readFileSync(invPath, "utf8")), invPath);
      invariants.push(...parseInvariants(extra.invariants));
    }
  }

  const witRaw = asRecord(data.wit_verification, "wit_verification");
  const benchRaw = asRecord(data.benchmark_verification, "benchmark_verification");
  const evRaw = asRecord(data.evidence, "evidence");
  const obligRaw = asRecord(data.obligation, "obligation");
  const idRaw = asRecord(data.identifiers, "identifiers");

  return {
    version: readString(data, "version", "1.0"),
    project: {
      name: readString(projRaw, "name", base.project.name),
      docsRoot: readString(projRaw, "docs_root", base.project.docsRoot),
      cacheDb: readString(projRaw, "cache_db", base.project.cacheDb),
      excludePatterns,
    },
    tiers,
    keywords,
    keywordRegistrySources: {},
    witVerification: {
      witDirName: readString(witRaw, "wit_dir_name", "wit"),
      tag: readString(witRaw, "tag", "{VERIFY_WIT}"),
    },
    benchmarkVerification: {
      benchmarkDirName: readString(benchRaw, "benchmark_dir_name", "benchmarks"),
      tag: readString(benchRaw, "tag", "{VERIFY_BENCHMARK}"),
    },
    llmJudge: {
      tag: readString(llmRaw, "tag", "{VERIFY_LLM}"),
      defaultBackend: readString(llmRaw, "default_backend", "local"),
      backends,
      sectionCharBudget: readInt(llmRaw, "section_char_budget", 8000),
      errorScoreThreshold,
      checks,
    },
    evidence: {
      enabled: readBool(evRaw, "enabled", true),
      artifactExtensions: readStringArray(evRaw, "artifact_extensions", DEFAULT_ARTIFACT_EXTENSIONS),
      ignoreArtifactRefs: readStringArray(evRaw, "ignore_artifact_refs", []),
    },
    obligation: {
      enabled: readBool(obligRaw, "enabled", true),
      requireAssessment: readBool(obligRaw, "require_assessment", true),
      requireJudge: readBool(obligRaw, "require_judge", true),
      riskThreshold: readInt(obligRaw, "risk_threshold", 4),
      requireFullCoverage: readBool(obligRaw, "require_full_coverage", true),
      forbiddenBackends: readStringArray(obligRaw, "forbidden_backends", ["mock"]),
    },
    consistency: {
      enabled: readBool(csRaw, "enabled", true),
      symbolPatterns: readStringArray(csRaw, "symbol_patterns", base.consistency.symbolPatterns),
      extraScanGlobs: readStringArray(csRaw, "extra_scan_globs", base.consistency.extraScanGlobs),
      invariants,
    },
    identifiers: {
      enabled: readBool(idRaw, "enabled", false),
      patterns: readStringMap(idRaw, "patterns"),
      candidatePattern: readString(idRaw, "candidate_pattern", ""),
      rangeNotation: readString(idRaw, "range_notation", ".."),
      scanGlobs: readStringArray(idRaw, "scan_globs", []),
      testDefinitionGlobs: readStringArray(idRaw, "test_definition_globs", []),
      benchmarkDefinitionGlobs: readStringArray(idRaw, "benchmark_definition_globs", []),
      formalDefinitionGlobs: readStringArray(idRaw, "formal_definition_globs", []),
      gotchaDefinitionGlobs: readStringArray(idRaw, "gotcha_definition_globs", []),
      adrDefinitionGlobs: readStringArray(idRaw, "adr_definition_globs", []),
    },
    configDir,
  };
}

export function getDocsDir(config: Config): string {
  return path.resolve(config.configDir, config.project.docsRoot);
}

export function getDbPath(config: Config): string {
  const override = process.env.SPEC_INTEGRATOR_DB_PATH;
  if (override) return path.resolve(override);
  return path.isAbsolute(config.project.cacheDb)
    ? config.project.cacheDb
    : path.resolve(config.configDir, config.project.cacheDb);
}

export function getPromptText(config: Config, rule: LlmCheckRule): string {
  if (rule.promptFile) {
    return fs.readFileSync(path.resolve(config.configDir, rule.promptFile), "utf8").trim();
  }
  return rule.prompt.trim();
}

export function regexMatchPath(pattern: string, relPath: string): boolean {
  if (!pattern) return false;
  const norm = normalizeRelPath(relPath);
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch {
    return false;
  }
  if (re.test(norm)) return true;
  if (!norm.startsWith("docs/")) {
    return re.test(`docs/${norm}`);
  }
  return re.test(norm.slice(5));
}

export function getTierForPath(config: Config, relPath: string): Tier {
  for (const t of config.tiers) {
    if (regexMatchPath(t.pathPattern, relPath)) {
      return t.tier;
    }
  }
  return null;
}

export function isExcluded(config: Config, filePath: string, docsRoot?: string): boolean {
  const pStr = normalizeRelPath(filePath);
  const pRel = docsRoot
    ? (() => {
        const rel = toPosix(path.relative(docsRoot, filePath));
        return rel.startsWith("..") ? pStr : normalizeRelPath(rel);
      })()
    : pStr;
  const fileName = path.posix.basename(pStr);
  for (const pat of config.project.excludePatterns) {
    const normPat = normalizeRelPath(pat);
    if (fileName === normPat || normPat === `**/${fileName}`) {
      return true;
    }
    if (
      matchGlob(pRel, normPat) ||
      matchGlob(pStr, normPat) ||
      matchGlob(fileName, normPat)
    ) {
      return true;
    }
    if (regexMatchPath(normPat, pRel) || regexMatchPath(normPat, pStr)) {
      return true;
    }
  }
  return false;
}

export function isKeywordDefinition(
  config: Config,
  keyword: string,
  filePath: string,
  declaredDefinitions?: readonly string[],
): boolean {
  if (declaredDefinitions !== undefined) {
    return declaredDefinitions.includes(keyword);
  }
  if (Object.keys(config.keywordRegistrySources).length > 0) {
    const indexed = config.keywordRegistrySources[keyword];
    if (!indexed) return false;
    const rel = path.isAbsolute(filePath)
      ? toPosix(path.relative(getDocsDir(config), path.resolve(filePath)))
      : normalizeRelPath(filePath).replace(/^docs\//, "");
    return rel === indexed;
  }
  for (const rule of Object.values(config.keywords)) {
    try {
      if (new RegExp(rule.pattern).test(keyword) && regexMatchPath(rule.definedIn, filePath)) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}
