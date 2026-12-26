import { getDbPath, isKeywordDefinition, type Config } from "../config.ts";
import type { DocAuditDB, JudgeRow } from "../db.ts";
import type { DocGraph } from "../graph.ts";
import type { ObligationSummary, ParsedDocument, ParsedSection, VerificationIssue } from "../models.ts";

function emptySummary(): ObligationSummary {
  return {
    assessedDocuments: 0,
    staleDocuments: [],
    unassessedDocuments: [],
    demanded: 0,
    discharged: 0,
    skipped: [],
    judgeMissing: [],
    documentJudgeMissing: [],
    keywordsTotal: 0,
    keywordsAssessed: 0,
  };
}

function linkPairExists(
  itemId: string,
  sectionsById: ReadonlyMap<string, ParsedSection[]>,
  canonicalDefs: ReadonlyMap<string, Set<string>>,
): boolean {
  const body = itemId.slice("linkpair:".length);
  const colonIdx = body.indexOf(":");
  if (colonIdx <= 0) return false;
  const kw = body.slice(0, colonIdx);
  const edge = body.slice(colonIdx + 1);
  let defId: string;
  let refId: string;
  const arrowSecIdx = edge.indexOf("->sec:");
  if (arrowSecIdx >= 0) {
    defId = edge.slice(0, arrowSecIdx);
    refId = `sec:${edge.slice(arrowSecIdx + "->sec:".length)}`;
  } else {
    const arrowIdx = edge.indexOf("->");
    if (arrowIdx < 0) return false;
    defId = edge.slice(0, arrowIdx);
    refId = edge.slice(arrowIdx + 2);
  }
  const defSet = canonicalDefs.get(kw) ?? new Set<string>();
  if (defId === "missing-definition") {
    if (defSet.size > 0) return false;
  } else if (!defSet.has(defId)) {
    return false;
  }
  const refs = sectionsById.get(refId) ?? [];
  return refs.some((s) => s.referenceKeywords.includes(kw) && !defSet.has(s.sectionId));
}

function isEntryStale(
  coveredFiles: readonly string[],
  docMap: ReadonlyMap<string, ParsedDocument>,
  hashes: Readonly<Record<string, string>>,
): boolean {
  for (const fp of coveredFiles) {
    const doc = docMap.get(fp);
    if (!doc) return true;
    const rec = hashes[fp];
    if (rec !== undefined && rec !== doc.contentHash) return true;
  }
  return false;
}

function collectCurrentFailures(
  config: Config,
  documents: readonly ParsedDocument[],
  docMap: ReadonlyMap<string, ParsedDocument>,
  entries: readonly JudgeRow[],
  hashes: Readonly<Record<string, string>>,
): Map<string, Set<string>> {
  const sectionsById = new Map<string, ParsedSection[]>();
  const canonicalDefs = new Map<string, Set<string>>();
  for (const doc of documents) {
    for (const sec of doc.sections) {
      let arr = sectionsById.get(sec.sectionId);
      if (!arr) {
        arr = [];
        sectionsById.set(sec.sectionId, arr);
      }
      arr.push(sec);
      for (const kw of sec.canonicalDefinitionKeywords) {
        if (isKeywordDefinition(config, kw, doc.filePath, sec.canonicalDefinitionKeywords)) {
          let defs = canonicalDefs.get(kw);
          if (!defs) {
            defs = new Set();
            canonicalDefs.set(kw, defs);
          }
          defs.add(sec.sectionId);
        }
      }
    }
  }

  const failedByFile = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (entry.status !== "FAIL") continue;
    const label = entry.itemLabel;
    if (!label.startsWith("{") || !label.includes("}")) continue;
    const kw = label.slice(1, label.indexOf("}"));
    if (entry.coveredFiles.length === 0) continue;
    if (isEntryStale(entry.coveredFiles, docMap, hashes)) continue;
    if (entry.itemId.startsWith("linkpair:") && !linkPairExists(entry.itemId, sectionsById, canonicalDefs)) {
      continue;
    }
    for (const fp of entry.coveredFiles) {
      let set = failedByFile.get(fp);
      if (!set) {
        set = new Set();
        failedByFile.set(fp, set);
      }
      set.add(kw);
    }
  }
  return failedByFile;
}

export function runObligationChecks(
  config: Config,
  documents: readonly ParsedDocument[],
  docMap: ReadonlyMap<string, ParsedDocument>,
  graph: DocGraph | null,
  db: DocAuditDB | null,
): { issues: VerificationIssue[]; summary: ObligationSummary } {
  const summary = emptySummary();
  if (!config.obligation.enabled) return { issues: [], summary };
  const issues: VerificationIssue[] = [];
  const cfg = config.obligation;
  const dbPath = getDbPath(config);

  if (db === null) {
    if (cfg.requireAssessment) {
      issues.push({
        gate: "Obligation",
        severity: "WARNING",
        filePath: dbPath,
        line: 1,
        ruleCode: "OBLIG-ASSESSMENT-MISSING",
        message:
          "No cache DB available, so no risk assessment can be read. The pipeline cannot claim the specification is verified without first deciding what needs verifying. Run 'spec-integrator risk --exhaustive' before 'check'.",
      });
    }
    return { issues, summary };
  }

  const assessments = db.getRiskAssessments();
  const riskHashes = db.getAssessedDocHashes("risk_assessment");

  if (assessments.length === 0 && Object.keys(riskHashes).length === 0) {
    if (cfg.requireAssessment) {
      issues.push({
        gate: "Obligation",
        severity: "WARNING",
        filePath: dbPath,
        line: 1,
        ruleCode: "OBLIG-ASSESSMENT-MISSING",
        message:
          "No risk assessment found in the cache DB. The pipeline cannot claim the specification is verified without first deciding what needs verifying. Run 'spec-integrator risk --exhaustive' before 'check'.",
      });
    }
  } else {
    const runMeta = db.getRunMetadata("risk_assessment");
    const backend = (runMeta?.backend ?? "").toLowerCase();
    if (!backend) {
      issues.push({
        gate: "Obligation",
        severity: "ERROR",
        filePath: dbPath,
        line: 1,
        ruleCode: "OBLIG-ASSESSMENT-PROVENANCE-UNKNOWN",
        message:
          "The risk assessment records no backend, so its independence from the documents it judges cannot be established. Re-run 'spec-integrator risk --exhaustive' with a tool version that stamps the engine.",
      });
    }
    if (cfg.requireAssessment && backend && cfg.forbiddenBackends.includes(backend)) {
      issues.push({
        gate: "Obligation",
        severity: "ERROR",
        filePath: dbPath,
        line: 1,
        ruleCode: "OBLIG-ASSESSMENT-NOT-INDEPENDENT",
        message: `The risk assessment was produced by the '${backend}' backend, which derives each obligation from the tags the document already carries. Re-run 'spec-integrator risk --backend cloud_decision --exhaustive'.`,
      });
    }

    summary.keywordsAssessed = assessments.length;
    const assessedFiles = new Set(assessments.map((a) => a.filePath).filter(Boolean));
    summary.assessedDocuments = assessedFiles.size;
    for (const doc of documents) {
      const rec = riskHashes[doc.filePath];
      if (rec === undefined) {
        if (!assessedFiles.has(doc.filePath)) summary.unassessedDocuments.push(doc.filePath);
      } else if (rec !== doc.contentHash) {
        summary.staleDocuments.push(doc.filePath);
        issues.push({
          gate: "Obligation",
          severity: "WARNING",
          filePath: doc.filePath,
          line: 1,
          ruleCode: "OBLIG-ASSESSMENT-STALE",
          message:
            "Document changed since it was risk-assessed. The recorded verification obligations may not describe this content — re-run 'spec-integrator risk --exhaustive'.",
        });
      }
    }

    if (cfg.requireAssessment && graph !== null && assessments.length > 0) {
      summary.keywordsTotal = graph.extractItemSubgraphs().length;
      if (cfg.requireFullCoverage && summary.keywordsAssessed < summary.keywordsTotal) {
        issues.push({
          gate: "Obligation",
          severity: "WARNING",
          filePath: dbPath,
          line: 1,
          ruleCode: "OBLIG-ASSESSMENT-PARTIAL",
          message: `Only ${summary.keywordsAssessed} of ${summary.keywordsTotal} keyword(s) were risk-assessed, so the verification obligations of the remainder are unknown. Re-run 'spec-integrator risk --exhaustive'.`,
        });
      }
    }
  }

  // Verification tag check
  const llmTag = config.llmJudge.tag;
  for (const a of assessments) {
    const coveredFiles = a.coveredFiles.length > 0 ? a.coveredFiles : a.filePath ? [a.filePath] : [];
    if (a.riskScore < cfg.riskThreshold || coveredFiles.length === 0) continue;
    summary.demanded += 1;
    const present = coveredFiles.some((f) => docMap.get(f)?.allTags.includes(llmTag) ?? false);
    if (present) {
      summary.discharged += 1;
      continue;
    }
    summary.skipped.push({
      keyword: a.keyword,
      filePath: a.filePath,
      riskScore: a.riskScore,
      missingTags: [llmTag],
    });
    issues.push({
      gate: "Obligation",
      severity: "ERROR",
      filePath: a.filePath || coveredFiles[0] || "unknown",
      line: a.line || 1,
      ruleCode: "OBLIG-VERIFICATION-SKIPPED",
      message: `'{${a.keyword}}' was assessed at risk ${a.riskScore}/5 and requires ${llmTag}, but none of its defining/referencing documents carry that tag, so the verification is never executed. Add the tag and supply the evidence, or record an explicit, justified waiver.`,
    });
  }

  if (!cfg.requireJudge) return { issues, summary };
  const tagged = documents.filter((d) => d.allTags.includes(llmTag));
  if (tagged.length === 0) return { issues, summary };

  // Link-pair judge coverage
  const judgeEntries = db.getJudgeResults();
  const judgeHashes = db.getAssessedDocHashes("judge");
  if (judgeEntries.length === 0) {
    summary.judgeMissing.push(...tagged.map((d) => d.filePath));
    issues.push({
      gate: "Obligation",
      severity: "WARNING",
      filePath: dbPath,
      line: 1,
      ruleCode: "OBLIG-JUDGE-MISSING",
      message: `${tagged.length} document(s) carry '${llmTag}' but the database contains no LLM judge verdict. Run 'spec-integrator llm-judge' to audit the semantic consistency of these specifications.`,
    });
  } else if (Object.keys(judgeHashes).length === 0) {
    issues.push({
      gate: "Obligation",
      severity: "WARNING",
      filePath: dbPath,
      line: 1,
      ruleCode: "OBLIG-JUDGE-UNANCHORED",
      message:
        "The LLM judge verdict records no document hashes, so there is no way to tell which version of the specification it audited. Re-run 'spec-integrator llm-judge' to produce an anchored verdict.",
    });
  } else {
    for (const doc of tagged) {
      const rec = judgeHashes[doc.filePath];
      if (rec !== undefined && rec !== doc.contentHash) {
        issues.push({
          gate: "Obligation",
          severity: "WARNING",
          filePath: doc.filePath,
          line: 1,
          ruleCode: "OBLIG-JUDGE-STALE",
          message: `Document declares '${llmTag}' but has changed since the LLM judge audited it. The stored verdict describes an earlier version of this text — re-run 'spec-integrator llm-judge'.`,
        });
      }
    }
    const covered = new Set<string>();
    for (const e of judgeEntries) {
      for (const fp of e.coveredFiles) covered.add(fp);
    }
    for (const doc of tagged) {
      if (!covered.has(doc.filePath)) {
        summary.judgeMissing.push(doc.filePath);
        issues.push({
          gate: "Obligation",
          severity: "WARNING",
          filePath: doc.filePath,
          line: 1,
          ruleCode: "OBLIG-JUDGE-SKIPPED",
          message: `Document declares '${llmTag}' but does not appear in the LLM judge verdict. Raise --max-keyword-groups so the audit actually covers it.`,
        });
      }
    }
    const failedByFile = collectCurrentFailures(config, documents, docMap, judgeEntries, judgeHashes);
    for (const doc of tagged) {
      if (!covered.has(doc.filePath)) continue;
      const failedKws = failedByFile.get(doc.filePath);
      if (!failedKws) continue;
      const docKws = new Set(doc.allKeywords);
      for (const kw of [...failedKws].filter((k) => docKws.has(k)).sort()) {
        issues.push({
          gate: "Obligation",
          severity: "ERROR",
          filePath: doc.filePath,
          line: 1,
          ruleCode: "OBLIG-JUDGE-FAILED",
          message: `LLM semantic audit reported FAIL for '{${kw}}', which this document cites, in the stored judge verdict.`,
        });
      }
    }
  }

  // Whole-document judge coverage
  const docJudgeEntries = db.getDocumentJudgeResults();
  const docJudgeHashes = db.getAssessedDocHashes("document_judge");
  if (docJudgeEntries.length === 0) {
    summary.documentJudgeMissing.push(...tagged.map((d) => d.filePath));
    issues.push({
      gate: "Obligation",
      severity: "WARNING",
      filePath: dbPath,
      line: 1,
      ruleCode: "OBLIG-DOC-JUDGE-MISSING",
      message: `${tagged.length} document(s) carry '${llmTag}' but the database contains no whole-document LLM judge verdict. Run 'spec-integrator llm-judge' to audit the internal consistency of each document.`,
    });
  } else if (Object.keys(docJudgeHashes).length === 0) {
    issues.push({
      gate: "Obligation",
      severity: "WARNING",
      filePath: dbPath,
      line: 1,
      ruleCode: "OBLIG-DOC-JUDGE-UNANCHORED",
      message:
        "The whole-document LLM judge verdict records no document hashes, so there is no way to tell which version of the specification it audited. Re-run 'spec-integrator llm-judge' to produce an anchored verdict.",
    });
  } else {
    for (const doc of tagged) {
      const rec = docJudgeHashes[doc.filePath];
      if (rec !== undefined && rec !== doc.contentHash) {
        issues.push({
          gate: "Obligation",
          severity: "WARNING",
          filePath: doc.filePath,
          line: 1,
          ruleCode: "OBLIG-DOC-JUDGE-STALE",
          message: `Document declares '${llmTag}' but has changed since the whole-document LLM judge audited it. The stored verdict describes an earlier version of this text — re-run 'spec-integrator llm-judge'.`,
        });
      }
    }
    const covered = new Set<string>();
    const failedDocs = new Set<string>();
    for (const e of docJudgeEntries) {
      for (const fp of e.coveredFiles) covered.add(fp);
      if (e.status === "FAIL") failedDocs.add(e.itemId);
    }
    for (const doc of tagged) {
      if (!covered.has(doc.filePath)) {
        summary.documentJudgeMissing.push(doc.filePath);
        issues.push({
          gate: "Obligation",
          severity: "WARNING",
          filePath: doc.filePath,
          line: 1,
          ruleCode: "OBLIG-DOC-JUDGE-SKIPPED",
          message: `Document declares '${llmTag}' but does not appear in the whole-document LLM judge verdict. Raise --max-documents so the audit actually covers it.`,
        });
      } else {
        const rec = docJudgeHashes[doc.filePath];
        if ((rec === undefined || rec === doc.contentHash) && failedDocs.has(doc.filePath)) {
          issues.push({
            gate: "Obligation",
            severity: "ERROR",
            filePath: doc.filePath,
            line: 1,
            ruleCode: "OBLIG-DOC-JUDGE-FAILED",
            message:
              "The whole-document LLM semantic audit reported FAIL for this document in the stored judge verdict.",
          });
        }
      }
    }
  }

  return { issues, summary };
}
