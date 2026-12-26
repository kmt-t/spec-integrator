#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { getDbPath, loadConfig } from "./config.ts";
import { DocAuditDB } from "./db.ts";
import { nextIdentifier } from "./identifiers.ts";
import { getBackendLabel } from "./judge/llm_backend.ts";
import { assessSubgraphs } from "./judge/risk_assessor.ts";
import {
  getEffectiveChecks,
  reviewKeywordLinkPairs,
  reviewSingleDocument,
} from "./judge/reviewer.ts";
import type { JudgeResult } from "./models.ts";
import { checkDocuments, formatDocuments, loadWorkspace } from "./service.ts";

function printBanner(title: string): void {
  console.log("=".repeat(80));
  console.log(` ${title}`);
  console.log("=".repeat(80));
}

function usage(): void {
  console.log(`spec-integrator (TypeScript)

Usage:
  spec-integrator <command> [options] [files...]

Commands:
  init                 Initialize spec-integrator.yaml configuration
  build                Build document database and DocGraph index
  format-doc           Normalize Markdown whitespace
  next-id <prefix>     Print next identifier serial from fresh source scan
  check-doc            Run all 8 document quality gates (including Mermaid)
  graph                Extract and visualize DocGraph (mermaid/json)
  risk                 Score keyword complexity and design risk via LLM
  llm-single-review    Review documents section-by-section via LLM
  llm-keyword-review   Review keyword definition/reference pairs via LLM
  llm-judge            Run anchored LLM semantic judge for {VERIFY_LLM} docs
  llm-findings         Query persisted LLM review evaluations`);
}

const INIT_TEMPLATE = `version: "1.0"

project:
  name: "My Specification Project"
  docs_root: "docs"
  cache_db: ".spec-integrator/doc_cache.db"

tiers:
  - tier: 0
    name: "Requirements"
    path_pattern: 'requires/.*\\.md'
    description: "System Requirements"
  - tier: 1
    name: "Core"
    path_pattern: 'components/tier1_.*\\.md'
    description: "Core System Components"
  - tier: 2
    name: "Runtime"
    path_pattern: 'components/tier2_.*\\.md'
    description: "Runtime & Execution Engine"
  - tier: 3
    name: "Platform"
    path_pattern: 'components/tier3_.*\\.md'
    description: "Platform Abstraction & Drivers"
  - tier: "meta"
    name: "Architecture & Plans"
    path_pattern: '(architecture|plans)/.*\\.md'
    description: "Architecture & Plans"

llm_judge:
  tag: "{VERIFY_LLM}"
  default_backend: "local"
  backends:
    cloud_decision:
      api_key_env: "OPENROUTER_API_KEY"
      endpoint: "https://openrouter.ai/api/alpha/decisions"
      model: "perplexity/pplx-decider-v1.3:free"
    local:
      endpoint: "http://localhost:11434/v1/systemone"
      model: "nimble-v3:9b-q4_K_M"
      requires_api_key: false
      context_window_tokens: 32768

evidence:
  enabled: true
  ignore_artifact_refs: []

obligation:
  enabled: true
  require_assessment: true
  require_judge: true
  risk_threshold: 4
`;

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "-h" || command === "--help") {
    usage();
    return command ? 0 : 1;
  }

  switch (command) {
    case "init": {
      const target = path.resolve("spec-integrator.yaml");
      if (fs.existsSync(target)) {
        console.error(`[Error] '${target}' already exists.`);
        return 1;
      }
      fs.writeFileSync(target, INIT_TEMPLATE, "utf8");
      console.log(`✔ Created '${target}'.`);
      return 0;
    }

    case "build": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          config: { type: "string", short: "c", default: "spec-integrator.yaml" },
          clean: { type: "boolean", default: false },
        },
      });
      const config = loadConfig(values.config);
      printBanner(`Spec-Integrator: Building Document Database [${config.project.name}]`);
      const ws = loadWorkspace(config, { clean: values.clean, filePaths: positionals });
      console.log(`✔ Parsed ${ws.documents.length} document(s), ${ws.graph.nodes.size} node(s).`);
      ws.db.close();
      console.log(`✔ Database build complete: ${getDbPath(config)}`);
      return 0;
    }

    case "format-doc": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          config: { type: "string", short: "c", default: "spec-integrator.yaml" },
        },
      });
      const config = loadConfig(values.config);
      printBanner("Spec-Integrator: Document Formatter (Markdown)");
      const { changed, examined } = formatDocuments(config, positionals);
      console.log(`✔ Document formatting complete. Normalized ${changed}/${examined} file(s).`);
      return 0;
    }

    case "next-id": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          config: { type: "string", short: "c", default: "spec-integrator.yaml" },
        },
      });
      const prefix = positionals[0];
      if (!prefix) {
        console.error("[Error] next-id requires a prefix argument (e.g. TEST-INT).");
        return 1;
      }
      const config = loadConfig(values.config);
      console.log(nextIdentifier(config, prefix));
      return 0;
    }

    case "check-doc": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          config: { type: "string", short: "c", default: "spec-integrator.yaml" },
          report: { type: "string", short: "r", default: "reports/doc_report.md" },
          clean: { type: "boolean", default: false },
        },
      });
      const config = loadConfig(values.config);
      printBanner(`Spec-Integrator: Document Verification Pipeline [${config.project.name}]`);
      const ws = loadWorkspace(config, { clean: values.clean, filePaths: positionals });
      const result = await checkDocuments(config, ws, path.resolve(values.report));
      ws.db.close();

      const errors = result.issues.filter((i) => i.severity === "ERROR");
      const warnings = result.issues.filter((i) => i.severity === "WARNING");
      const infos = result.issues.filter((i) => i.severity === "INFO");
      console.log("-".repeat(80));
      console.log(
        ` Verification Summary: ${errors.length} Error(s), ${warnings.length} Warning(s), ${infos.length} Info(s)`,
      );
      console.log("-".repeat(80));
      if (warnings.length > 0) {
        console.log("⚠️ QUALITY GATE WARNINGS:");
        for (const w of warnings) {
          console.log(`  [${w.gate}] ${w.filePath}:${w.line} - ${w.message} (${w.ruleCode})`);
        }
      }
      if (infos.length > 0) {
        console.log("ℹ️ QUALITY GATE REPORTS:");
        for (const info of infos) {
          console.log(`  [${info.gate}] ${info.message} (${info.ruleCode})`);
        }
      }
      if (errors.length > 0) {
        console.log("❌ QUALITY GATES FAILED:");
        for (const e of errors) {
          console.log(`  [${e.gate}] ${e.filePath}:${e.line} - ${e.message} (${e.ruleCode})`);
        }
        return 1;
      }
      console.log(
        `✅ ALL QUALITY GATES PASSED (verification obligations discharged: ${result.obligationSummary.discharged}/${result.obligationSummary.demanded}).`,
      );
      return 0;
    }

    case "graph": {
      const { values } = parseArgs({
        args: rest,
        options: {
          config: { type: "string", short: "c", default: "spec-integrator.yaml" },
          format: { type: "string", short: "f", default: "mermaid" },
          out: { type: "string", short: "o" },
        },
      });
      const config = loadConfig(values.config);
      const ws = loadWorkspace(config);
      const content =
        values.format.toLowerCase() === "json"
          ? JSON.stringify(ws.graph.toDict(), null, 2)
          : ws.graph.toMermaid();
      ws.db.close();
      if (values.out) {
        const outPath = path.resolve(values.out);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, content, "utf8");
        console.log(`✔ Graph saved to ${outPath}`);
      } else {
        console.log(content);
      }
      return 0;
    }

    case "risk": {
      const { values } = parseArgs({
        args: rest,
        options: {
          config: { type: "string", short: "c", default: "spec-integrator.yaml" },
          backend: { type: "string" },
          model: { type: "string" },
          "max-keywords": { type: "string", default: "15" },
          exhaustive: { type: "boolean", short: "a", default: false },
          "min-references": { type: "string", default: "0" },
        },
      });
      const config = loadConfig(values.config);
      const ws = loadWorkspace(config);
      const backend = values.backend ?? config.llmJudge.defaultBackend;
      const report = await assessSubgraphs({
        config,
        subgraphs: ws.graph.extractItemSubgraphs(),
        documents: ws.documents,
        backend,
        model: values.model,
        maxKeywords: Number.parseInt(values["max-keywords"], 10),
        exhaustive: values.exhaustive,
        minReferences: Number.parseInt(values["min-references"], 10),
      });
      ws.db.replaceRiskAssessments(report.assessments, backend);
      const hashes: Record<string, string> = {};
      for (const d of ws.documents) hashes[d.filePath] = d.contentHash;
      ws.db.setAssessedDocHashes("risk_assessment", hashes);
      ws.db.close();
      console.log(`Assessment finished. Evaluated ${report.totalEvaluated} keyword(s).`);
      console.log(`  - High risk (>= ${config.obligation.riskThreshold}/5): ${report.highRiskCount}`);
      return 0;
    }

    case "llm-single-review": {
      const { values } = parseArgs({
        args: rest,
        options: {
          config: { type: "string", short: "c", default: "spec-integrator.yaml" },
          file: { type: "string", short: "f" },
          tagged: { type: "boolean", short: "t", default: false },
          all: { type: "boolean", default: false },
          "risk-threshold": { type: "string" },
          check: { type: "string" },
          "list-checks": { type: "boolean", default: false },
          "dry-run": { type: "boolean", default: false },
          backend: { type: "string" },
          model: { type: "string" },
        },
      });
      const config = loadConfig(values.config);
      if (values["list-checks"]) {
        printBanner("Available LLM Single Review Checks");
        for (const c of getEffectiveChecks(config, "single", undefined, true)) {
          console.log(`  [${c.enabled ? "ENABLED " : "DISABLED"}] ${c.id.padEnd(26)} (${c.severity.padEnd(7)}) - ${c.name}`);
        }
        return 0;
      }
      const ws = loadWorkspace(config);
      const backend = values.backend ?? config.llmJudge.defaultBackend;
      const checkIds = values.check ? [values.check] : undefined;
      const riskThreshold = values["risk-threshold"]
        ? Number.parseInt(values["risk-threshold"], 10)
        : config.obligation.riskThreshold;

      let targets = ws.documents;
      if (values.file) {
        const norm = values.file.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/^docs\//, "");
        targets = ws.documents.filter((d) => d.filePath === norm || d.filePath.endsWith(norm));
        if (targets.length === 0) {
          console.error(`[Error] Document not found: ${values.file}`);
          ws.db.close();
          return 1;
        }
      } else if (values.tagged) {
        targets = ws.documents.filter((d) => d.allTags.includes(config.llmJudge.tag));
      } else if (!values.all) {
        console.error("Please specify a document target: --file <path>, --tagged, or --all.");
        ws.db.close();
        return 1;
      }

      const riskMap = new Map(ws.db.getRiskAssessments().map((r) => [r.keyword, r.riskScore]));
      const groups = ws.graph.extractKeywordGroups(1);
      const docResults: JudgeResult[] = [];
      const pairResults = new Map<string, JudgeResult>();
      const reviewedGroupIds = new Set<string>();
      const reviewedKeywords = new Set<string>();
      let hasFailures = false;

      for (const doc of targets) {
        const res = await reviewSingleDocument({
          config,
          doc,
          backend,
          model: values.model,
          checkIds,
          dryRun: values["dry-run"],
        });
        docResults.push(res);
        console.log(`${doc.filePath}: ${res.status} - ${res.summary}`);
        if (res.status === "FAIL") hasFailures = true;

        const highRisk = new Set(doc.allKeywords.filter((k) => (riskMap.get(k) ?? 0) >= riskThreshold));
        for (const group of groups) {
          if (
            group.filePaths.includes(doc.filePath) &&
            group.totalDocs >= 2 &&
            highRisk.has(group.keyword) &&
            !reviewedGroupIds.has(group.groupId)
          ) {
            reviewedGroupIds.add(group.groupId);
            reviewedKeywords.add(group.keyword);
            const prs = await reviewKeywordLinkPairs({
              config,
              group,
              documents: ws.documents,
              backend,
              model: values.model,
              checkIds,
              dryRun: values["dry-run"],
            });
            for (const pr of prs) {
              pairResults.set(pr.itemId, pr);
              if (pr.status === "FAIL") hasFailures = true;
            }
          }
        }
      }

      if (!values["dry-run"]) {
        ws.db.saveJudgeEvaluations("llm-single-review", docResults, backend, {
          replaceAll: values.all,
          replaceKeywords: values.all ? undefined : [...reviewedKeywords].sort(),
        });
        ws.db.saveJudgeEvaluations("llm-single-review-link-pair", [...pairResults.values()], backend, {
          replaceAll: values.all,
        });
      }
      ws.db.close();
      return hasFailures ? 1 : 0;
    }

    case "llm-keyword-review": {
      const { values } = parseArgs({
        args: rest,
        options: {
          config: { type: "string", short: "c", default: "spec-integrator.yaml" },
          keyword: { type: "string" },
          "min-risk": { type: "string" },
          check: { type: "string" },
          "list-checks": { type: "boolean", default: false },
          "dry-run": { type: "boolean", default: false },
          backend: { type: "string" },
          model: { type: "string" },
        },
      });
      const config = loadConfig(values.config);
      if (values["list-checks"]) {
        printBanner("Available LLM Keyword Link-Pair Review Checks");
        for (const c of getEffectiveChecks(config, "link_pair", undefined, true)) {
          console.log(`  [${c.enabled ? "ENABLED " : "DISABLED"}] ${c.id.padEnd(26)} (${c.severity.padEnd(7)}) - ${c.name}`);
        }
        return 0;
      }
      const ws = loadWorkspace(config);
      const backend = values.backend ?? config.llmJudge.defaultBackend;
      const checkIds = values.check ? [values.check] : undefined;
      const minRisk = values["min-risk"]
        ? Number.parseInt(values["min-risk"], 10)
        : config.obligation.riskThreshold;
      const targetKeywords = values.keyword
        ? [values.keyword]
        : ws.db.getRiskAssessments().filter((r) => r.riskScore >= minRisk).map((r) => r.keyword);
      const targetSet = new Set(targetKeywords);
      const targetGroups = ws.graph.extractKeywordGroups(2).filter((g) => targetSet.has(g.keyword));
      const allResults: JudgeResult[] = [];
      let hasFailures = false;
      for (const group of targetGroups) {
        const prs = await reviewKeywordLinkPairs({
          config,
          group,
          documents: ws.documents,
          backend,
          model: values.model,
          checkIds,
          dryRun: values["dry-run"],
        });
        for (const pr of prs) {
          allResults.push(pr);
          console.log(`${pr.itemLabel}: ${pr.status} (${pr.summary.slice(0, 70)})`);
          if (pr.status === "FAIL") hasFailures = true;
        }
      }
      if (!values["dry-run"]) {
        const fullReplace = values.keyword === undefined && values["min-risk"] === undefined;
        ws.db.saveJudgeEvaluations("llm-keyword-review", allResults, backend, {
          replaceAll: fullReplace,
          replaceKeywords: fullReplace ? undefined : targetKeywords,
        });
      }
      ws.db.close();
      return hasFailures ? 1 : 0;
    }

    case "llm-judge": {
      const { values } = parseArgs({
        args: rest,
        options: {
          config: { type: "string", short: "c", default: "spec-integrator.yaml" },
          "max-documents": { type: "string", default: "20" },
          "max-keyword-groups": { type: "string", default: "20" },
          exhaustive: { type: "boolean", short: "a", default: false },
          check: { type: "string" },
          "list-checks": { type: "boolean", default: false },
          "dry-run": { type: "boolean", default: false },
          backend: { type: "string" },
          model: { type: "string" },
        },
      });
      const config = loadConfig(values.config);
      if (values["list-checks"]) {
        printBanner("Available LLM Judge Checks");
        for (const mode of ["single", "link_pair"] as const) {
          console.log(`-- ${mode} --`);
          for (const c of getEffectiveChecks(config, mode, undefined, true)) {
            console.log(`  [${c.enabled ? "ENABLED " : "DISABLED"}] ${c.id.padEnd(26)} (${c.severity.padEnd(7)}) - ${c.name}`);
          }
        }
        return 0;
      }
      const ws = loadWorkspace(config);
      const backend = values.backend ?? config.llmJudge.defaultBackend;
      const checkIds = values.check ? [values.check] : undefined;
      const tagged = ws.documents.filter((d) => d.allTags.includes(config.llmJudge.tag));
      if (tagged.length === 0) {
        console.log(`No documents found tagged with '${config.llmJudge.tag}'.`);
        ws.db.close();
        return 0;
      }
      const maxDocs = Number.parseInt(values["max-documents"], 10);
      const maxGroups = Number.parseInt(values["max-keyword-groups"], 10);
      const docTargets = values.exhaustive || maxDocs <= 0 ? tagged : tagged.slice(0, maxDocs);
      let hasFailures = false;

      const docResults: JudgeResult[] = [];
      const docHashes: Record<string, string> = {};
      for (const doc of docTargets) {
        const res = await reviewSingleDocument({
          config,
          doc,
          backend,
          model: values.model,
          checkIds,
          dryRun: values["dry-run"],
        });
        docResults.push(res);
        docHashes[doc.filePath] = doc.contentHash;
        if (res.status === "FAIL") hasFailures = true;
      }
      if (!values["dry-run"]) {
        ws.db.replaceDocumentJudgeResults(docResults, backend);
        ws.db.saveJudgeEvaluations("llm-judge-document", docResults, backend, { replaceAll: true });
        ws.db.setAssessedDocHashes("document_judge", docHashes);
      }

      const taggedPaths = new Set(tagged.map((d) => d.filePath));
      const relatedGroups = ws.graph
        .extractKeywordGroups(1)
        .filter((g) => g.filePaths.some((fp) => taggedPaths.has(fp)));
      const groupTargets =
        values.exhaustive || maxGroups <= 0 ? relatedGroups : relatedGroups.slice(0, maxGroups);
      const docByPath = new Map(ws.documents.map((d) => [d.filePath, d]));
      const linkResults: JudgeResult[] = [];
      const coveredHashes: Record<string, string> = {};
      for (const group of groupTargets) {
        const prs = await reviewKeywordLinkPairs({
          config,
          group,
          documents: ws.documents,
          backend,
          model: values.model,
          checkIds,
          dryRun: values["dry-run"],
        });
        for (const pr of prs) {
          linkResults.push(pr);
          if (pr.status === "FAIL") hasFailures = true;
        }
        for (const fp of group.filePaths) {
          const d = docByPath.get(fp);
          if (d) coveredHashes[fp] = d.contentHash;
        }
      }
      if (!values["dry-run"]) {
        ws.db.replaceJudgeResults(linkResults, backend);
        ws.db.saveJudgeEvaluations("llm-judge-link-pair", linkResults, backend, { replaceAll: true });
        ws.db.setAssessedDocHashes("judge", coveredHashes);
      }
      ws.db.close();
      return hasFailures ? 1 : 0;
    }

    case "llm-findings": {
      const { values } = parseArgs({
        args: rest,
        options: {
          config: { type: "string", short: "c", default: "spec-integrator.yaml" },
          "min-confidence": { type: "string", default: "0.70" },
          backend: { type: "string" },
          classification: { type: "string", multiple: true },
          "all-outcomes": { type: "boolean", default: false },
          "run-type": { type: "string" },
          limit: { type: "string", default: "200" },
        },
      });
      const minConf = Number.parseFloat(values["min-confidence"]);
      if (Number.isNaN(minConf) || minConf < 0 || minConf > 1) {
        console.error("--min-confidence must be between 0.0 and 1.0.");
        return 2;
      }
      const config = loadConfig(values.config);
      const backend = values.backend ?? config.llmJudge.defaultBackend;
      const db = new DocAuditDB(getDbPath(config));
      const classifications = values["all-outcomes"]
        ? null
        : values.classification && values.classification.length > 0
          ? values.classification
          : ["confirmed_violation", "possible_violation"];
      const limit = Number.parseInt(values.limit, 10);
      const rows = db.getJudgeEvaluations({
        minConfidence: minConf,
        classifications,
        runType: values["run-type"] ?? null,
        limit: limit > 0 ? limit : null,
        backend,
      });
      db.close();

      const label = getBackendLabel(backend);
      const metric = backend === "local" ? "backend score" : "confidence";
      const protocol = config.llmJudge.backends[backend]?.protocol ?? "system_one";
      console.log(
        `LLM review evaluations for ${label} with ${metric} >= ${Math.round(minConf * 100)}%: showing ${rows.length}`,
      );
      if (rows.length === 0) {
        console.log("No matching stored evaluations.");
        return 0;
      }
      if (protocol === "system_one") {
        console.log("Typed decision backends do not store rationale or citations; review each listed section manually.");
      }
      console.log(`| ${metric} | outcome | severity | review | record | check | location | covered files | reason | backend | generated at |`);
      console.log("| ---: | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
      for (const r of rows) {
        const cells = [
          `${Math.round(r.confidence * 100)}%`,
          r.classification,
          r.severity ?? "-",
          r.runType,
          r.itemId,
          r.checkId,
          r.location,
          r.coveredFiles.join(", "),
          r.reason,
          r.backend,
          r.generatedAt,
        ].map((c) => c.replaceAll("|", "\\|").replaceAll("\n", " "));
        console.log(`| ${cells.join(" | ")} |`);
      }
      return 0;
    }

    default:
      console.error(`[Error] Unknown subcommand: ${command}`);
      usage();
      return 1;
  }
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
}
