import fs from "node:fs";
import path from "node:path";
import { getDbPath, getDocsDir, isExcluded, isKeywordDefinition, type Config } from "./config.ts";
import { DocAuditDB } from "./db.ts";
import {
  runConsistencyChecks,
  runEvidenceChecks,
  runFormatChecks,
  runHierarchyChecks,
  runIdentifierChecks,
  runObligationChecks,
  runTraceabilityChecks,
  runWitChecks,
} from "./gates/index.ts";
import { walkFiles } from "./glob.ts";
import { buildDocGraph, type DocGraph } from "./graph.ts";
import { scanIdentifiers } from "./identifiers.ts";
import type {
  ConsistencySummary,
  ObligationSummary,
  ParsedDocument,
  VerificationIssue,
  WITFileResult,
} from "./models.ts";
import { parseDocumentFile, sha256 } from "./parser.ts";
import { generateMarkdownReport } from "./reporter.ts";

export interface DocumentWorkspace {
  readonly documents: ParsedDocument[];
  readonly graph: DocGraph;
  readonly db: DocAuditDB;
  readonly docsRoot: string;
}

export interface DocumentCheckResult {
  readonly issues: VerificationIssue[];
  readonly witResults: WITFileResult[];
  readonly obligationSummary: ObligationSummary;
  readonly consistencySummary: ConsistencySummary;
}

export function loadWorkspace(
  config: Config,
  options?: { clean?: boolean; filePaths?: readonly string[] },
): DocumentWorkspace {
  const docsRoot = getDocsDir(config);
  if (!fs.existsSync(docsRoot)) {
    throw new Error(`Docs directory not found: ${docsRoot}`);
  }
  const db = new DocAuditDB(getDbPath(config));
  if (options?.clean) {
    db.clearAll();
  }

  const mdFiles =
    options?.filePaths && options.filePaths.length > 0
      ? options.filePaths
          .map((p) => path.resolve(p))
          .filter((p) => fs.existsSync(p) && fs.statSync(p).isFile() && !isExcluded(config, p, docsRoot))
      : walkFiles(docsRoot, (p) => p.endsWith(".md") && !isExcluded(config, p, docsRoot));

  const documents: ParsedDocument[] = [];
  for (const mdFile of mdFiles) {
    const doc = parseDocumentFile(config, mdFile, docsRoot);
    documents.push(doc);
    db.insertDocument(doc.filePath, doc.tier, doc.component, doc.contentHash);
    for (const sec of doc.sections) {
      db.insertSection(
        sec.sectionId,
        doc.filePath,
        sec.heading,
        sec.level,
        sec.lineStart,
        sec.lineEnd,
        sec.bodyText,
        sha256(sec.bodyText),
      );
      for (const kw of new Set(sec.keywords)) {
        const rel = isKeywordDefinition(config, kw, doc.filePath, sec.canonicalDefinitionKeywords)
          ? "defines"
          : "refers_to";
        db.insertKeywordReference(kw, doc.filePath, sec.sectionId, rel, sec.lineStart);
      }
    }
    for (const link of doc.allLinks) {
      db.insertLink(link.sourceFile, link.sourceLine, link.targetPath, link.targetAnchor, 1);
    }
  }

  if (config.identifiers.enabled) {
    const scan = scanIdentifiers(config);
    db.replaceIdentifierIndex(scan.definitions, scan.references);
  }
  const graph = buildDocGraph(config, documents);
  return { documents, graph, db, docsRoot };
}

export async function checkDocuments(
  config: Config,
  workspace: DocumentWorkspace,
  reportPath: string,
): Promise<DocumentCheckResult> {
  const docMap = new Map(workspace.documents.map((d) => [d.filePath, d]));
  const issues: VerificationIssue[] = [];

  issues.push(...(await runFormatChecks(config, workspace.documents, docMap, workspace.docsRoot)));
  issues.push(...runTraceabilityChecks(config, workspace.documents));
  issues.push(...runHierarchyChecks(config, workspace.documents, workspace.graph));

  const { issues: witIssues, results: witResults } = runWitChecks(
    config,
    workspace.documents,
    workspace.docsRoot,
  );
  issues.push(...witIssues);
  for (const r of witResults) {
    workspace.db.insertWitFile(
      r.component,
      r.witFile,
      r.status,
      r.details,
      r.definedInterfaces,
      r.definedWorlds,
    );
  }

  issues.push(...runEvidenceChecks(config, workspace.documents, workspace.docsRoot));

  const { issues: obligIssues, summary: obligationSummary } = runObligationChecks(
    config,
    workspace.documents,
    docMap,
    workspace.graph,
    workspace.db,
  );
  issues.push(...obligIssues);

  const { issues: consistIssues, summary: consistencySummary } = runConsistencyChecks(
    config,
    workspace.documents,
  );
  issues.push(...consistIssues);

  if (config.identifiers.enabled) {
    issues.push(...runIdentifierChecks(config, workspace.db));
  }

  workspace.db.replaceVerificationIssues(issues);
  generateMarkdownReport({
    config,
    documents: workspace.documents,
    graph: workspace.graph,
    issues,
    witResults,
    outPath: reportPath,
    obligationSummary,
    consistencySummary,
    db: workspace.db,
  });

  return { issues, witResults, obligationSummary, consistencySummary };
}

export function formatDocuments(
  config: Config,
  filePaths?: readonly string[],
): { changed: number; examined: number } {
  const docsRoot = getDocsDir(config);
  const targets =
    filePaths && filePaths.length > 0
      ? filePaths.map((p) => path.resolve(p)).filter((p) => fs.existsSync(p) && fs.statSync(p).isFile())
      : walkFiles(docsRoot, (p) => p.endsWith(".md") && !isExcluded(config, p, docsRoot));

  let changed = 0;
  for (const filePath of targets) {
    const content = fs.readFileSync(filePath, "utf8");
    const lines = content.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const normalized = lines.length > 0 ? `${lines.map((l) => l.replace(/[ \t]+$/, "")).join("\n")}\n` : "";
    if (normalized !== content) {
      fs.writeFileSync(filePath, normalized, "utf8");
      changed += 1;
    }
  }
  return { changed, examined: targets.length };
}
