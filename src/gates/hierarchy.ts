import { isKeywordDefinition, type Config } from "../config.ts";
import type { DocGraph } from "../graph.ts";
import type { ParsedDocument, Tier, VerificationIssue } from "../models.ts";

function getKeywordDefTier(
  config: Config,
  documents: readonly ParsedDocument[],
  keyword: string,
): Tier {
  for (const doc of documents) {
    if (
      doc.sections.some((s) =>
        isKeywordDefinition(config, keyword, doc.filePath, s.canonicalDefinitionKeywords),
      )
    ) {
      return doc.tier;
    }
  }
  return null;
}

export function runHierarchyChecks(
  config: Config,
  documents: readonly ParsedDocument[],
  graph: DocGraph,
): VerificationIssue[] {
  const issues: VerificationIssue[] = [];
  for (const edge of graph.edges) {
    const src = graph.nodes.get(edge.source);
    const tgt = graph.nodes.get(edge.target);
    if (!src || !tgt) continue;
    if (typeof src.tier !== "number") continue;

    if (edge.relation === "links_to" && (tgt.type === "file" || tgt.type === "section")) {
      if (typeof tgt.tier === "number" && src.tier < tgt.tier) {
        issues.push({
          gate: "Hierarchy",
          severity: "ERROR",
          filePath: src.filePath,
          line: src.line,
          ruleCode: "HIERARCHY-REVERSE-DEPENDENCY",
          message: `Encapsulation violation: Upper Tier ${src.tier} directly links to Lower Tier ${tgt.tier} ('${tgt.label}').`,
        });
      }
    } else if (edge.relation === "refers_to" && tgt.type === "item") {
      const kwName = tgt.label.replace(/^\{|\}$/g, "");
      if (kwName.startsWith("META_") || kwName.startsWith("GLOBAL_")) continue;
      const defTier = getKeywordDefTier(config, documents, kwName);
      if (typeof defTier === "number" && src.tier < defTier) {
        issues.push({
          gate: "Hierarchy",
          severity: "ERROR",
          filePath: src.filePath,
          line: src.line,
          ruleCode: "HIERARCHY-REVERSE-KEYWORD-REF",
          message: `Encapsulation violation: Upper Tier ${src.tier} references Lower Tier ${defTier} keyword '{${kwName}}'.`,
        });
      }
    }
  }
  return issues;
}
