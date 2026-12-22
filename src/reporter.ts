import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.ts";
import type { DocAuditDB } from "./db.ts";
import type { DocGraph } from "./graph.ts";
import type {
  ConsistencySummary,
  GateName,
  ObligationSummary,
  ParsedDocument,
  VerificationIssue,
  WITFileResult,
} from "./models.ts";

const GATE_NAMES: readonly GateName[] = [
  "Format",
  "Traceability",
  "Hierarchy",
  "WIT",
  "Evidence",
  "Obligation",
  "Consistency",
  "Identifier",
];

function gateRevision(): string {
  const pkgRoot = path.resolve(import.meta.dirname, "..", "..");
  try {
    const sha = execFileSync("git", ["-C", pkgRoot, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      timeout: 5000,
    }).trim();
    const dirty = execFileSync("git", ["-C", pkgRoot, "status", "--porcelain"], {
      encoding: "utf8",
      timeout: 5000,
    }).trim();
    const suffix = dirty ? " (UNCOMMITTED CHANGES — result is not reproducible)" : "";
    return `spec-integrator-ts @ ${sha}${suffix}`;
  } catch {
    return "spec-integrator-ts @ unknown revision";
  }
}

export function generateMarkdownReport(params: {
  config: Config;
  documents: readonly ParsedDocument[];
  graph: DocGraph;
  issues: readonly VerificationIssue[];
  witResults: readonly WITFileResult[];
  outPath: string;
  obligationSummary?: ObligationSummary;
  consistencySummary?: ConsistencySummary;
  db?: DocAuditDB;
}): string {
  const {
    config,
    documents,
    graph,
    issues,
    witResults,
    outPath,
    obligationSummary,
    consistencySummary,
    db,
  } = params;

  const lines: string[] = [];
  const totalSections = documents.reduce((acc, d) => acc + d.sections.length, 0);
  const totalKeywords = [...graph.nodes.values()].filter((n) => n.type === "item").length;
  const errors = issues.filter((i) => i.severity === "ERROR");
  const warnings = issues.filter((i) => i.severity === "WARNING");
  const isPassed = errors.length === 0;

  lines.push(`# Spec Verification Report: ${config.project.name}\n`);
  lines.push(
    `**Overall Status**: ${isPassed ? "✅ **ALL GATES PASSED**" : "❌ **VERIFICATION FAILED**"}\n`,
  );
  lines.push(`**Gate runner**: \`${gateRevision()}\`\n`);

  lines.push("## 1. Executive Summary\n");
  lines.push("| Metric | Value |");
  lines.push("| :--- | :--- |");
  lines.push(`| Total Documents | ${documents.length} |`);
  lines.push(`| Total Sections | ${totalSections} |`);
  lines.push(`| Total Keywords / Entities | ${totalKeywords} |`);
  lines.push(`| WIT Interface Files | ${witResults.length} |`);
  if (obligationSummary) {
    lines.push(`| Verification Obligations Demanded | ${obligationSummary.demanded} |`);
    lines.push(`| Verification Obligations Discharged | ${obligationSummary.discharged} |`);
  }
  lines.push(`| Errors | **${errors.length}** |`);
  lines.push(`| Warnings | ${warnings.length} |\n`);

  lines.push("### Quality Gate Status\n");
  lines.push("| Gate | Status | Issues |");
  lines.push("| :--- | :--- | :--- |");
  for (const g of GATE_NAMES) {
    const count = issues.filter((i) => i.gate === g && i.severity === "ERROR").length;
    const status = count === 0 ? "🟢 PASS" : `🔴 FAIL (${count} errors)`;
    lines.push(`| **${g} Gate** | ${status} | ${count} |`);
  }
  lines.push("");

  lines.push("## 2. Issues & Violations\n");
  if (issues.length === 0) {
    lines.push(
      "✨ No issues detected. All specification rules, hierarchy boundaries, Mermaid diagrams, and WIT interfaces are valid.\n",
    );
  } else {
    lines.push("| Severity | Gate | Location | Rule | Message |");
    lines.push("| :--- | :--- | :--- | :--- | :--- |");
    for (const issue of issues) {
      lines.push(
        `| **${issue.severity}** | ${issue.gate} | \`${issue.filePath}:${issue.line}\` | \`${issue.ruleCode}\` | ${issue.message} |`,
      );
    }
    lines.push("");
  }

  if (obligationSummary) {
    lines.push("## 3.5 Verification Obligations (from Risk Assessment)\n");
    const pct =
      obligationSummary.demanded === 0
        ? 100
        : Math.round((obligationSummary.discharged / obligationSummary.demanded) * 100);
    lines.push(
      `- Demanded: **${obligationSummary.demanded}** / Discharged: **${obligationSummary.discharged}** (${pct}%)`,
    );
    if (obligationSummary.staleDocuments.length > 0) {
      lines.push(`- ⚠️ Stale assessments: ${obligationSummary.staleDocuments.length} document(s)`);
    }
    if (obligationSummary.unassessedDocuments.length > 0) {
      lines.push(
        `- ⚠️ Never assessed: ${obligationSummary.unassessedDocuments.length} document(s)`,
      );
    }
    lines.push("");
    if (obligationSummary.skipped.length > 0) {
      lines.push("| Keyword | File | Risk | Missing Verification |");
      lines.push("| :--- | :--- | :---: | :--- |");
      for (const s of obligationSummary.skipped) {
        lines.push(
          `| \`{${s.keyword}}\` | \`${s.filePath}\` | ${s.riskScore}/5 | ${s.missingTags.map((t) => `\`${t}\``).join(", ")} |`,
        );
      }
      lines.push("");
    }
  }

  if (db) {
    const riskRows = db.getRiskAssessments();
    if (riskRows.length > 0) {
      lines.push("### 3.5.1 Risk Assessment Detail\n");
      lines.push("| Keyword | File | Tier | Complexity | Risk | Summary | Reason |");
      lines.push("| :--- | :--- | :---: | :---: | :---: | :--- | :--- |");
      for (const r of riskRows) {
        const reason = r.reason.replaceAll("|", "\\|").replaceAll("\n", " ");
        lines.push(
          `| \`{${r.keyword}}\` | \`${r.filePath}\` | ${r.tier} | ${r.complexityScore}/5 | ${r.riskScore}/5 | ${r.summary} | ${reason} |`,
        );
      }
      lines.push("");
    }
    const judgeRows = db.getJudgeResults();
    if (judgeRows.length > 0) {
      lines.push("### 3.5.2 LLM Judge Verdicts\n");
      lines.push("| Keyword | Status | Summary | Reason |");
      lines.push("| :--- | :---: | :--- | :--- |");
      for (const r of judgeRows) {
        const icon = r.status === "PASS" ? "🟢" : r.status === "WARN" ? "🟠" : "🔴";
        const reason = r.reason.replaceAll("|", "\\|").replaceAll("\n", " ");
        lines.push(`| \`${r.itemLabel}\` | ${icon} ${r.status} | ${r.summary} | ${reason} |`);
      }
      lines.push("");
    }
    const docJudgeRows = db.getDocumentJudgeResults();
    if (docJudgeRows.length > 0) {
      lines.push("### 3.5.3 Whole-Document LLM Judge Verdicts\n");
      lines.push("| Document | Status | Summary | Reason |");
      lines.push("| :--- | :---: | :--- | :--- |");
      for (const r of docJudgeRows) {
        const icon = r.status === "PASS" ? "🟢" : r.status === "WARN" ? "🟠" : "🔴";
        const reason = r.reason.replaceAll("|", "\\|").replaceAll("\n", " ");
        lines.push(`| \`${r.itemLabel}\` | ${icon} ${r.status} | ${r.summary} | ${reason} |`);
      }
      lines.push("");
    }
  }

  if (consistencySummary) {
    lines.push("## 3.6 Change Propagation (Consistency)\n");
    lines.push(
      `- Symbols tracked: **${consistencySummary.symbolsTracked}** / drifting: **${consistencySummary.driftingSymbols.length}**\n`,
    );
    if (consistencySummary.driftingSymbols.length > 0) {
      lines.push("### 3.6.1 Symbols With Conflicting Values\n");
      lines.push("| Symbol | Value | Occurrences |");
      lines.push("| :--- | :--- | :--- |");
      for (const d of consistencySummary.driftingSymbols) {
        for (const [val, locs] of Object.entries(d.values).sort()) {
          const shown = [...new Set(locs)].sort().slice(0, 4).map((l) => `\`${l}\``).join(", ");
          lines.push(`| \`${d.symbol}\` | **${val}** | ${shown} |`);
        }
      }
      lines.push("");
    }
  }

  if (witResults.length > 0) {
    lines.push("## 4. WIT Interface Verification Results\n");
    lines.push("| Component | WIT File | Interfaces / Worlds | Status | Details |");
    lines.push("| :--- | :--- | :--- | :--- | :--- |");
    for (const w of witResults) {
      const st = w.status === "PASS" ? "🟢 PASS" : `🔴 ${w.status}`;
      const ifaces = w.definedInterfaces.join(", ") || "*(None)*";
      const worlds = w.definedWorlds.join(", ");
      const summary = worlds ? `${ifaces} (Worlds: ${worlds})` : ifaces;
      lines.push(`| \`${w.component}\` | \`${w.witFile}\` | \`${summary}\` | ${st} | ${w.details} |`);
    }
  }

  lines.push("## 5. Traceability Matrix\n");
  lines.push("| Item / Requirement | Defined In | Referenced In (Design Specs) | Status |");
  lines.push("| :--- | :--- | :--- | :--- |");
  for (const sg of graph.extractItemSubgraphs()) {
    const defStr =
      sg.definedIn.map((d) => `\`${d.replace(/^sec:/, "")}\``).join("<br>") || "*(None)*";
    const refStr =
      sg.referencedIn.map((r) => `\`${r.replace(/^sec:/, "")}\``).join("<br>") || "*(Unreferenced)*";
    const status =
      sg.definedIn.length > 0 && sg.referencedIn.length > 0
        ? "🟢 Satisfied"
        : sg.referencedIn.length === 0
          ? "🔴 Unreferenced"
          : "🔴 Undefined";
    lines.push(`| \`${sg.itemLabel}\` | ${defStr} | ${refStr} | ${status} |`);
  }
  lines.push("");

  lines.push("## 6. DocGraph Topology (Mermaid)\n");
  lines.push("```mermaid");
  lines.push(graph.toMermaid(120));
  lines.push("```\n");

  const content = lines.join("\n");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, content, "utf8");
  return content;
}
