import type { Config } from "../config.ts";
import type {
  ItemSubgraph,
  KeywordRiskAssessment,
  ParsedDocument,
  ParsedSection,
  RiskAssessmentReport,
} from "../models.ts";
import {
  getBackendLabel,
  getBackendProtocol,
  submitChecksheet,
  type Checksheet,
  type ScoreQuestionSpec,
} from "./llm_backend.ts";

const NIMBLE_RISK_REQUEST_BUDGET_BYTES = 56 * 1024;
const NIMBLE_DEFAULT_CONTEXT_TOKENS = 32768;
const NIMBLE_CONTEXT_BUDGET_BASELINE_TOKENS = 8192;
const NIMBLE_RISK_SECTION_CHAR_BUDGET = 500;
const NIMBLE_CONTEXT_SECTIONS_PER_KIND = 4;

export function truncateText(text: string, maxChars: number | null): string {
  if (maxChars === null || text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n[TRUNCATED: ${omitted} characters omitted]`;
}

function findSection(
  sectionId: string,
  documents: readonly ParsedDocument[],
): { doc: ParsedDocument; sec: ParsedSection } | null {
  for (const doc of documents) {
    for (const sec of doc.sections) {
      if (sec.sectionId === sectionId) return { doc, sec };
    }
  }
  return null;
}

function retrieveSectionContent(
  sectionId: string,
  documents: readonly ParsedDocument[],
  maxChars: number,
): string {
  const hit = findSection(sectionId, documents);
  if (!hit) return `(Section ${sectionId} not found)`;
  return truncateText(hit.sec.bodyText, maxChars);
}

function sampleSectionIds(ids: readonly string[]): string[] {
  if (ids.length <= NIMBLE_CONTEXT_SECTIONS_PER_KIND) return [...ids];
  const indices = new Set<number>();
  for (let i = 0; i < NIMBLE_CONTEXT_SECTIONS_PER_KIND; i += 1) {
    indices.add(Math.round((i * (ids.length - 1)) / (NIMBLE_CONTEXT_SECTIONS_PER_KIND - 1)));
  }
  return [...indices].sort((a, b) => a - b).map((idx) => ids[idx]!);
}

function riskQuestions(): Record<string, ScoreQuestionSpec> {
  return {
    complexity: {
      type: "score",
      instructions:
        "Rate the inherent implementation complexity of this requirement or design keyword using its definition and referencing sections.",
      criteria: [
        "Very low: local, straightforward behavior with few states.",
        "Low: limited interactions and uncomplicated implementation.",
        "Moderate: several interacting behaviors or notable constraints.",
        "High: large state space, asynchronous behavior, ownership transfer, cache lifecycle, or low-level hardware interaction.",
        "Very high: several high-complexity factors combine or require extensive coordination.",
      ],
    },
    design_risk: {
      type: "score",
      instructions:
        "Rate the inherent design risk using the definition and referencing sections. Consider deadlocks, races, memory corruption, starvation, failure handling, and ambiguous assumptions.",
      criteria: [
        "Very low: behavior is explicit and has few consequential failure modes.",
        "Low: limited failure exposure with clear handling.",
        "Moderate: meaningful failure modes or assumptions require verification.",
        "High: substantial risk of deadlock, race, corruption, starvation, or missing recovery.",
        "Very high: multiple severe failure modes or critical unresolved assumptions.",
      ],
    },
  };
}

function fitLocalRiskContext(
  config: Config,
  keyword: string,
  model: string | undefined,
  definitionIds: readonly string[],
  referenceIds: readonly string[],
  documents: readonly ParsedDocument[],
  questions: Readonly<Record<string, ScoreQuestionSpec>>,
): { state: Record<string, unknown>; contextNote: string } {
  const bCfg = config.llmJudge.backends.local;
  const selectedModel = model ?? (bCfg?.model || "nimble-v3:9b-q4_K_M");
  const defIds = sampleSectionIds(definitionIds);
  const refIds = sampleSectionIds(referenceIds);
  const ctxTokens = bCfg?.contextWindowTokens ?? NIMBLE_DEFAULT_CONTEXT_TOKENS;
  const ctxBudget = Math.floor(
    (NIMBLE_RISK_SECTION_CHAR_BUDGET * ctxTokens) / NIMBLE_CONTEXT_BUDGET_BASELINE_TOKENS,
  );
  const configured = config.llmJudge.sectionCharBudget;
  let limit = configured > 0 ? Math.min(ctxBudget, configured) : ctxBudget;

  while (limit > 0) {
    const defTexts = defIds.map((id) => retrieveSectionContent(id, documents, limit));
    const refTexts = refIds.map((id) => retrieveSectionContent(id, documents, limit));
    const truncated = [...defTexts, ...refTexts].some((t) => t.includes("[TRUNCATED:"));
    const omitted = defIds.length < definitionIds.length || refIds.length < referenceIds.length;
    const contextNote =
      omitted || truncated
        ? `Context was limited to fit Local's ${ctxTokens.toLocaleString()}-token context and 64 KiB request body: included ${defIds.length}/${definitionIds.length} definition sections and ${refIds.length}/${referenceIds.length} referencing sections; each capped at ${limit} chars.`
        : "";
    const state: Record<string, unknown> = {
      keyword: `{${keyword}}`,
      reference_count: referenceIds.length,
      definition_sections: defTexts.length > 0 ? defTexts : ["(No explicit definition section)"],
      referencing_sections: refTexts.length > 0 ? refTexts : ["(No referencing sections)"],
    };
    if (contextNote) state.context_limit_note = contextNote;
    const bodyBytes = Buffer.byteLength(
      JSON.stringify({ model: selectedModel, state, questions }),
      "utf8",
    );
    if (bodyBytes <= NIMBLE_RISK_REQUEST_BUDGET_BYTES) {
      return { state, contextNote };
    }
    if (limit === 1) break;
    limit = Math.max(1, limit - 100);
  }
  throw new Error("Risk-assessment checksheet cannot be reduced below Local's request limit.");
}

export async function assessSubgraphs(params: {
  config: Config;
  subgraphs: readonly ItemSubgraph[];
  documents: readonly ParsedDocument[];
  backend?: string;
  model?: string;
  maxKeywords?: number;
  exhaustive?: boolean;
  minReferences?: number;
}): Promise<RiskAssessmentReport> {
  const { config, subgraphs, documents, model, maxKeywords = 15, exhaustive = false, minReferences = 0 } = params;
  const selectedBackend = params.backend ?? config.llmJudge.defaultBackend;
  const protocol = getBackendProtocol(config, selectedBackend);
  const candidates = subgraphs.filter((sg) => sg.referencedIn.length >= minReferences);
  const targets = exhaustive || maxKeywords <= 0 ? candidates : candidates.slice(0, maxKeywords);

  const report: RiskAssessmentReport = { assessments: [], totalEvaluated: 0, highRiskCount: 0 };
  console.log(
    `Assessing complexity & design risk for ${targets.length} keyword(s) using Backend: '${selectedBackend}'...`,
  );

  for (let i = 0; i < targets.length; i += 1) {
    const sg = targets[i]!;
    const keyword = sg.itemLabel.replace(/^\{|\}$/g, "");
    console.log(`  [${i + 1}/${targets.length}] Assessing '${sg.itemLabel}'...`);
    const repId = sg.definedIn[0] ?? sg.referencedIn[0];
    const hit = repId ? findSection(repId, documents) : null;
    const coveredFiles = [
      ...new Set(
        [...sg.definedIn, ...sg.referencedIn]
          .map((sid) => sid.replace(/^sec:/, "").split("#", 1)[0] ?? "")
          .filter(Boolean),
      ),
    ];

    if (protocol === "mock") {
      const a: KeywordRiskAssessment = {
        itemId: sg.itemId,
        keyword,
        filePath: hit?.doc.filePath ?? "",
        tier: hit?.doc.tier ?? "?",
        complexityScore: 3,
        riskScore: 3,
        line: hit?.sec.lineStart ?? 1,
        coveredFiles,
        summary: `Mock evaluation for '{${keyword}}'.`,
        reason: "",
      };
      report.assessments.push(a);
      if (a.riskScore >= config.obligation.riskThreshold) report.highRiskCount += 1;
      continue;
    }

    const questions = riskQuestions();
    const label = getBackendLabel(selectedBackend);
    let state: Record<string, unknown>;
    let contextNote = "";
    if (selectedBackend === "local") {
      const fitted = fitLocalRiskContext(
        config,
        keyword,
        model,
        sg.definedIn,
        sg.referencedIn,
        documents,
        questions,
      );
      state = fitted.state;
      contextNote = fitted.contextNote;
    } else {
      const cap =
        config.llmJudge.sectionCharBudget > 0
          ? Math.min(2000, config.llmJudge.sectionCharBudget)
          : 2000;
      const defTexts = sg.definedIn.map((id) => retrieveSectionContent(id, documents, cap));
      const refTexts = sg.referencedIn.map((id) => retrieveSectionContent(id, documents, cap));
      state = {
        keyword: `{${keyword}}`,
        reference_count: sg.referencedIn.length,
        definition_sections: defTexts.length > 0 ? defTexts : ["(No explicit definition section)"],
        referencing_sections: refTexts.length > 0 ? refTexts : ["(No referencing sections)"],
      };
    }

    const sheet: Checksheet = { name: "risk_assessment", state, questions };
    const answers = await submitChecksheet(config, sheet, selectedBackend, model);
    const compAns = answers.complexity;
    const riskAns = answers.design_risk;
    if (!compAns || compAns.type !== "score" || !riskAns || riskAns.type !== "score") {
      throw new Error(`${label} returned invalid score answers for '{${keyword}}'`);
    }
    const complexityScore = Math.min(5, Math.max(1, Math.round(compAns.score) + 1));
    const riskScore = Math.min(5, Math.max(1, Math.round(riskAns.score) + 1));
    const reason =
      protocol === "openai_chat"
        ? compAns.reason === riskAns.reason
          ? compAns.reason
          : `complexity: ${compAns.reason} | design_risk: ${riskAns.reason}`
        : "";
    let summary = `${label} structured scores: complexity ${compAns.score.toFixed(2)}/4, design risk ${riskAns.score.toFixed(2)}/4.`;
    if (protocol !== "openai_chat") {
      summary += " The decision backend does not provide a text rationale.";
    }
    if (contextNote) summary += ` ${contextNote}`;

    report.assessments.push({
      itemId: sg.itemId,
      keyword,
      filePath: hit?.doc.filePath ?? "",
      tier: hit?.doc.tier ?? "?",
      complexityScore,
      riskScore,
      line: hit?.sec.lineStart ?? 1,
      coveredFiles,
      summary,
      reason,
    });
    if (riskScore >= config.obligation.riskThreshold) report.highRiskCount += 1;
  }

  report.totalEvaluated = report.assessments.length;
  return report;
}
