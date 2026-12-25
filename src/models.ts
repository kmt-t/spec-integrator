export type Tier = number | "meta" | null;

export type Severity = "ERROR" | "WARNING" | "INFO";

export type GateName =
  | "Format"
  | "Traceability"
  | "Hierarchy"
  | "WIT"
  | "Evidence"
  | "Obligation"
  | "Consistency"
  | "Identifier";

export interface VerificationIssue {
  readonly gate: GateName;
  readonly severity: Severity;
  readonly filePath: string;
  readonly line: number;
  readonly ruleCode: string;
  readonly message: string;
}

export interface ParsedLink {
  readonly sourceFile: string;
  readonly sourceLine: number;
  readonly text: string;
  readonly targetPath: string;
  readonly targetAnchor: string;
}

export interface ParsedSection {
  readonly sectionId: string;
  readonly filePath: string;
  readonly heading: string;
  readonly level: number;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly bodyText: string;
  readonly keywords: readonly string[];
  readonly tags: readonly string[];
  readonly links: readonly ParsedLink[];
  readonly definitionKeywords: readonly string[];
  readonly canonicalDefinitionKeywords: readonly string[];
  readonly referenceKeywords: readonly string[];
}

export interface ParsedDocument {
  readonly filePath: string;
  readonly fullPath: string;
  readonly tier: Tier;
  readonly component: string;
  readonly content: string;
  readonly contentHash: string;
  readonly sections: readonly ParsedSection[];
  readonly allKeywords: readonly string[];
  readonly allTags: readonly string[];
  readonly allLinks: readonly ParsedLink[];
  readonly evidence: Readonly<Record<string, readonly string[]>>;
}

export interface IdentifierDefinition {
  readonly family: string;
  readonly identifier: string;
  readonly normalizedId: string;
  readonly definitionKind: string;
  readonly filePath: string;
  readonly sectionId: string | null;
  readonly line: number;
  readonly columnNumber: number;
  readonly sourceHash: string;
}

export interface IdentifierReference {
  readonly family: string;
  readonly identifier: string;
  readonly rawText: string;
  readonly referenceKind: string;
  readonly filePath: string;
  readonly sectionId: string | null;
  readonly line: number;
  readonly columnNumber: number;
  readonly rangeEnd: string | null;
  readonly rangeNotation: string | null;
  readonly expandedIds: readonly string[];
}

export interface WITFileResult {
  readonly component: string;
  readonly witFile: string;
  readonly status: "PASS" | "FAIL" | "NOT_FOUND";
  readonly details: string;
  readonly definedInterfaces: readonly string[];
  readonly definedWorlds: readonly string[];
}

export interface SymbolDrift {
  readonly symbol: string;
  readonly values: Record<string, string[]>;
}

export interface ConsistencySummary {
  invariantsChecked: number;
  symbolsTracked: number;
  driftingSymbols: SymbolDrift[];
}

export interface SkippedObligation {
  readonly keyword: string;
  readonly filePath: string;
  readonly riskScore: number;
  readonly missingTags: readonly string[];
}

export interface ObligationSummary {
  assessedDocuments: number;
  staleDocuments: string[];
  unassessedDocuments: string[];
  demanded: number;
  discharged: number;
  skipped: SkippedObligation[];
  judgeMissing: string[];
  documentJudgeMissing: string[];
  keywordsTotal: number;
  keywordsAssessed: number;
}

export interface JudgeEvaluation {
  readonly checkId: string;
  readonly classification: string;
  readonly confidence: number;
  readonly location: string;
  readonly severity: Severity | null;
  readonly reason: string;
}

export interface JudgeIssue {
  readonly severity: Severity | null;
  readonly checkId: string;
  location: string;
  readonly classification: string;
  readonly confidence: number;
  readonly reason: string;
  readonly description: string;
}

export type JudgeStatus = "PASS" | "WARN" | "FAIL" | "SKIPPED";

export interface JudgeResult {
  readonly itemId: string;
  readonly itemLabel: string;
  readonly status: JudgeStatus;
  readonly summary: string;
  readonly issues: JudgeIssue[];
  readonly coveredFiles: readonly string[];
  readonly evaluations: readonly JudgeEvaluation[];
  readonly reason: string;
}

export interface KeywordRiskAssessment {
  readonly itemId: string;
  readonly keyword: string;
  readonly filePath: string;
  readonly tier: Tier | "?";
  readonly complexityScore: number;
  readonly riskScore: number;
  readonly line: number;
  readonly coveredFiles: readonly string[];
  readonly summary: string;
  readonly reason: string;
}

export interface RiskAssessmentReport {
  readonly assessments: KeywordRiskAssessment[];
  totalEvaluated: number;
  highRiskCount: number;
}

export interface ItemSubgraph {
  readonly itemId: string;
  readonly itemLabel: string;
  readonly definedIn: readonly string[];
  readonly referencedIn: readonly string[];
  readonly totalNodes: number;
}

export interface KeywordGroup {
  readonly groupId: string;
  readonly keyword: string;
  readonly filePaths: readonly string[];
  readonly sectionIds: readonly string[];
  readonly totalSections: number;
  readonly totalDocs: number;
}
