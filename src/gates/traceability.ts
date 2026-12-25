import { readObligations } from "../link_obligations.ts";
import { isKeywordDefinition, type Config } from "../config.ts";
import type { ParsedDocument, ParsedSection, VerificationIssue } from "../models.ts";

export function runTraceabilityChecks(
  config: Config,
  documents: readonly ParsedDocument[],
): VerificationIssue[] {
  const issues: VerificationIssue[] = [];
  const definitions = new Map<string, Array<{ doc: ParsedDocument; section: ParsedSection }>>();

  for (const doc of documents) {
    for (const section of doc.sections) {
      for (const message of readObligations(section).errors) {
        issues.push({
          gate: "Traceability", severity: "ERROR", ruleCode: "TRACE-INVALID-OBLIGATION",
          filePath: doc.filePath, line: section.lineStart, message,
        });
      }
      const candidates = new Set([...section.canonicalDefinitionKeywords, ...section.definitionKeywords]);
      for (const kw of candidates) {
        if (isKeywordDefinition(config, kw, doc.filePath, section.canonicalDefinitionKeywords)) {
          let list = definitions.get(kw);
          if (!list) {
            list = [];
            definitions.set(kw, list);
          }
          list.push({ doc, section });
        }
      }
    }
  }

  for (const [kw, indexed] of Object.entries(config.keywordRegistrySources).sort()) {
    if (indexed === null) {
      issues.push({
        gate: "Traceability",
        severity: "ERROR",
        filePath: "architecture/document_structure.md",
        line: 1,
        ruleCode: "TRACE-INVALID-INDEX-LOCATION",
        message: `Legacy keyword source for '{${kw}}' does not resolve to one path. Replace it with an in-document definition declaration.`,
      });
      continue;
    }
    const sourceDoc = documents.find((d) => d.filePath === indexed);
    const hasInline =
      sourceDoc !== undefined &&
      sourceDoc.sections.some(
        (s) =>
          s.canonicalDefinitionKeywords.includes(kw) ||
          (s.definitionKeywords.includes(kw) && isKeywordDefinition(config, kw, indexed)),
      );
    if (!hasInline) {
      issues.push({
        gate: "Traceability",
        severity: "ERROR",
        filePath: indexed,
        line: 1,
        ruleCode: "TRACE-INDEX-WITHOUT-DEFINITION",
        message: `Legacy keyword source for '{${kw}}' points to '${indexed}', but that document has no in-document definition declaration.`,
      });
    }
  }

  for (const doc of documents) {
    for (const section of doc.sections) {
      for (const kw of section.canonicalDefinitionKeywords) {
        if (!section.definitionKeywords.includes(kw)) {
          issues.push({
            gate: "Traceability",
            severity: "ERROR",
            filePath: doc.filePath,
            line: section.lineStart,
            ruleCode: "TRACE-DEFINITION-WITHOUT-INLINE-MARKER",
            message: `Canonical definition declaration for '{${kw}}' has no matching inline keyword in the section body.`,
          });
        }
      }
    }
  }

  const definedInTier0 = new Set<string>();
  for (const [kw, locs] of definitions.entries()) {
    if (locs.some((l) => l.doc.tier === 0)) definedInTier0.add(kw);
  }

  const referenced = new Set<string>();
  for (const doc of documents) {
    for (const section of doc.sections) {
      for (const kw of section.keywords) {
        if (isKeywordDefinition(config, kw, doc.filePath, section.canonicalDefinitionKeywords)) {
          continue;
        }
        referenced.add(kw);
        if (!definitions.has(kw)) {
          issues.push({
            gate: "Traceability",
            severity: "ERROR",
            filePath: doc.filePath,
            line: section.lineStart,
            ruleCode: "TRACE-UNDEFINED-KEYWORD",
            message: `Undefined keyword referenced: '{${kw}}'. Reason: No canonical definition declaration was found. Check the source section and its definition marker.`,
          });
        }
      }
      const defSet = new Set(section.canonicalDefinitionKeywords);
      for (const kw of section.definitionKeywords) {
        if (isKeywordDefinition(config, kw, doc.filePath, section.canonicalDefinitionKeywords)) {
          defSet.add(kw);
        }
      }
      const overlap = [...new Set(section.referenceKeywords)].filter((kw) => defSet.has(kw)).sort();
      for (const kw of overlap) {
        issues.push({
          gate: "Traceability",
          severity: "ERROR",
          filePath: doc.filePath,
          line: section.lineStart,
          ruleCode: "TRACE-DUPLICATE-DEF-REF",
          message: `Keyword '{${kw}}' is both defined inline and referenced in a traceability comment in section '${section.heading}'. A section must either define the keyword or reference it.`,
        });
      }
    }
  }

  for (const kw of [...definedInTier0].sort()) {
    if (!referenced.has(kw)) {
      const defFile = definitions.get(kw)!.find((l) => l.doc.tier === 0)!.doc.filePath;
      issues.push({
        gate: "Traceability",
        severity: "ERROR",
        filePath: defFile,
        line: 1,
        ruleCode: "TRACE-UNREFERENCED-REQUIREMENT",
        message: `Requirement '{${kw}}' is defined in Tier 0 but never referenced or refined in downstream component specs.`,
      });
    }
  }

  return issues;
}
