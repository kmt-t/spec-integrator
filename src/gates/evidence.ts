import fs from "node:fs";
import path from "node:path";
import type { Config } from "../config.ts";
import { toPosix } from "../glob.ts";
import type { ParsedDocument, VerificationIssue } from "../models.ts";

const NON_FILE_EVIDENCE_KEYS = new Set(["contract-only"]);
const FENCE_RE = /^\s*(?:```|~~~)/;
const URL_RE = /https?:\/\/\S+/g;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildBasenameCache(dirs: readonly string[]): Set<string> {
  const names = new Set<string>();
  const skip = new Set([".git", "node_modules", "__pycache__", ".venv", ".lake", "build"]);
  const stack = [...dirs];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!skip.has(e.name)) stack.push(path.join(cur, e.name));
      } else if (e.isFile()) {
        names.add(e.name);
      }
    }
  }
  return names;
}

function resolvesRef(
  ref: string,
  doc: ParsedDocument,
  docsRoot: string,
  repoRoot: string,
  basenameCache: ReadonlySet<string>,
): boolean {
  const candidates = [
    path.join(path.dirname(doc.fullPath), ref),
    path.join(docsRoot, ref),
    path.join(repoRoot, ref),
  ];
  if (ref.startsWith("docs/")) {
    candidates.push(path.join(docsRoot, ref.slice(5)));
  }
  if (candidates.some((c) => fs.existsSync(c))) return true;
  return path.posix.basename(toPosix(ref)) === ref && basenameCache.has(ref);
}

export function runEvidenceChecks(
  config: Config,
  documents: readonly ParsedDocument[],
  docsRoot: string,
): VerificationIssue[] {
  if (!config.evidence.enabled) return [];
  const issues: VerificationIssue[] = [];
  const repoRoot = config.configDir;
  const ignore = new Set(config.evidence.ignoreArtifactRefs);
  const exts = config.evidence.artifactExtensions.map(escapeRegExp).join("|");
  const refRe = new RegExp(`(?<![\\w/*<])((?:\\.\\.\\/)*(?:\\.[\\w-]+|[\\w])[\\w./-]*\\.(?:${exts}))\\b`, "g");
  const basenameCache = buildBasenameCache([docsRoot, repoRoot]);
  const benchCfg = config.benchmarkVerification;

  for (const doc of documents) {
    const docDir = path.join(docsRoot, path.posix.dirname(doc.filePath));

    for (const [evType, evPath] of Object.entries(doc.evidence)) {
      if (NON_FILE_EVIDENCE_KEYS.has(evType)) continue;
      const candidates = [
        path.join(docDir, evPath),
        path.join(docsRoot, evPath),
        path.join(repoRoot, evPath),
      ];
      const matched = candidates.find((c) => fs.existsSync(c));
      if (!matched) {
        issues.push({
          gate: "Evidence",
          severity: "ERROR",
          filePath: doc.filePath,
          line: 1,
          ruleCode: "EVID-DECLARED-FILE-MISSING",
          message: `Declared evidence '${evType}: ${evPath}' does not exist on disk. Check the relative path from the document.`,
        });
      } else if (evType === "formal" && matched.endsWith(".lean")) {
        const leanSrc = fs
          .readFileSync(matched, "utf8")
          .replace(/\/-[\s\S]*?-\//g, "")
          .replace(/--[^\n]*/g, "");
        if (/\b(?:sorry|admit|axiom)\b/.test(leanSrc)) {
          issues.push({
            gate: "Evidence",
            severity: "ERROR",
            filePath: doc.filePath,
            line: 1,
            ruleCode: "EVID-LEAN-FORBIDDEN-AXIOM",
            message: `Declared Lean 4 evidence '${evPath}' contains forbidden 'sorry', 'admit', or custom 'axiom'.`,
          });
        }
      }
    }

    if (doc.allTags.includes("{VERIFY_FORMAL}") && !("formal" in doc.evidence)) {
      issues.push({
        gate: "Evidence",
        severity: "ERROR",
        filePath: doc.filePath,
        line: 1,
        ruleCode: "EVID-FORMAL-UNDECLARED",
        message: "Document declares '{VERIFY_FORMAL}' but carries no 'formal:' entry in its '<!-- evidence: ... -->' block.",
      });
    }
    if (doc.allTags.includes("{VERIFY_WIT}") && !("wit" in doc.evidence)) {
      issues.push({
        gate: "Evidence",
        severity: "ERROR",
        filePath: doc.filePath,
        line: 1,
        ruleCode: "EVID-WIT-UNDECLARED",
        message: "Document declares '{VERIFY_WIT}' but carries no 'wit:' entry in its '<!-- evidence: ... -->' block.",
      });
    }
    if (doc.allTags.includes("{VERIFY_BENCHMARK}") && !("benchmark" in doc.evidence)) {
      issues.push({
        gate: "Evidence",
        severity: "ERROR",
        filePath: doc.filePath,
        line: 1,
        ruleCode: "EVID-BENCHMARK-UNDECLARED",
        message: "Document declares '{VERIFY_BENCHMARK}' but carries no 'benchmark:' entry in its '<!-- evidence: ... -->' block.",
      });
    }

    if (doc.allTags.includes(benchCfg.tag)) {
      const benchRef = doc.evidence.benchmark;
      let ok = false;
      if (benchRef) {
        ok = [
          path.join(docDir, benchRef),
          path.join(docsRoot, benchRef),
          path.join(repoRoot, benchRef),
        ].some(
          (c) =>
            (c.endsWith(".py") || c.endsWith(".ts")) &&
            fs.existsSync(c) &&
            fs.statSync(c).isFile(),
        );
      }
      if (!ok) {
        const benchDir = path.join(docDir, benchCfg.benchmarkDirName);
        if (fs.existsSync(benchDir) && fs.statSync(benchDir).isDirectory()) {
          ok = fs.readdirSync(benchDir).some((name) => name.endsWith(".py") || name.endsWith(".ts"));
        }
      }
      if (!ok) {
        issues.push({
          gate: "Evidence",
          severity: "ERROR",
          filePath: doc.filePath,
          line: 1,
          ruleCode: "EVID-BENCHMARK-MISSING",
          message: `Document declares '${benchCfg.tag}' but its benchmark evidence does not resolve to a Python/TypeScript script and no local benchmark script exists under '${path.posix.dirname(doc.filePath)}/${benchCfg.benchmarkDirName}/'. An empirical claim needs a real, runnable measurement, not just the tag.`,
        });
      }
    }

    const lines = doc.content.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    let inCode = false;
    const seen = new Set<string>();
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (FENCE_RE.test(line)) {
        inCode = !inCode;
        continue;
      }
      if (inCode) continue;
      const scrubbed = line.replace(URL_RE, " ");
      for (const m of scrubbed.matchAll(refRe)) {
        const ref = m[1]!;
        if (ignore.has(ref) || ref.startsWith("http") || /[*<>]/.test(ref)) continue;
        const key = `${ref}\0${i + 1}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const linkRe = new RegExp(`\\[\\s*\`?${escapeRegExp(ref)}\`?\\s*\\]\\(([^)#]+)`);
        const linkMatch = linkRe.exec(line);
        if (linkMatch?.[1] && resolvesRef(linkMatch[1].trim(), doc, docsRoot, repoRoot, basenameCache)) {
          continue;
        }
        if (resolvesRef(ref, doc, docsRoot, repoRoot, basenameCache)) {
          continue;
        }
        issues.push({
          gate: "Evidence",
          severity: "ERROR",
          filePath: doc.filePath,
          line: i + 1,
          ruleCode: "EVID-DANGLING-ARTIFACT-REF",
          message: `Referenced artifact '${ref}' does not exist. A specification must not point at a model, report or document that was never created.`,
        });
      }
    }
  }
  return issues;
}
