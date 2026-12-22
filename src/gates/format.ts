import fs from "node:fs";
import path from "node:path";
import type { Config } from "../config.ts";
import { toPosix } from "../glob.ts";
import type { ParsedDocument, VerificationIssue } from "../models.ts";

export function normalizeAnchor(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-");
}

function checkBrokenLinks(
  documents: readonly ParsedDocument[],
  docMap: ReadonlyMap<string, ParsedDocument>,
  docsRoot: string,
  repoRoot: string,
): VerificationIssue[] {
  const issues: VerificationIssue[] = [];
  for (const doc of documents) {
    for (const link of doc.allLinks) {
      if (!link.targetPath) continue;
      const targetRaw = link.targetPath;
      if (targetRaw.startsWith("file:///") && fs.existsSync(targetRaw.slice(8))) {
        continue;
      }
      const normRoot = toPosix(path.posix.normalize(toPosix(targetRaw)));
      const srcDir = path.posix.dirname(doc.filePath);
      const normDoc = toPosix(path.posix.normalize(path.posix.join(srcDir, toPosix(targetRaw))));
      const exists =
        docMap.has(normRoot) ||
        fs.existsSync(path.join(repoRoot, normRoot)) ||
        docMap.has(normDoc) ||
        fs.existsSync(path.join(docsRoot, normDoc)) ||
        fs.existsSync(path.join(repoRoot, normDoc));
      if (!exists) {
        issues.push({
          gate: "Format",
          severity: "ERROR",
          filePath: doc.filePath,
          line: link.sourceLine,
          ruleCode: "FMT-BROKEN-LINK",
          message: `Broken Markdown link: '${link.targetPath}' does not exist.`,
        });
      }
    }
  }
  return issues;
}

function checkBrokenAnchors(
  documents: readonly ParsedDocument[],
  docMap: ReadonlyMap<string, ParsedDocument>,
): VerificationIssue[] {
  const issues: VerificationIssue[] = [];
  for (const doc of documents) {
    for (const link of doc.allLinks) {
      if (!link.targetAnchor) continue;
      let targetFile: string;
      if (!link.targetPath) {
        targetFile = doc.filePath;
      } else {
        const normRoot = toPosix(path.posix.normalize(toPosix(link.targetPath)));
        if (docMap.has(normRoot)) {
          targetFile = normRoot;
        } else {
          const srcDir = path.posix.dirname(doc.filePath);
          targetFile = toPosix(path.posix.normalize(path.posix.join(srcDir, toPosix(link.targetPath))));
        }
      }
      const targetDoc = docMap.get(targetFile);
      if (!targetDoc) continue;
      const anchorNorm = normalizeAnchor(link.targetAnchor);
      const found = targetDoc.sections.some(
        (sec) => normalizeAnchor(sec.heading) === anchorNorm || sec.heading === link.targetAnchor,
      );
      if (!found) {
        issues.push({
          gate: "Format",
          severity: "ERROR",
          filePath: doc.filePath,
          line: link.sourceLine,
          ruleCode: "FMT-BROKEN-ANCHOR",
          message: `Broken anchor: '#${link.targetAnchor}' not found in '${targetFile}'.`,
        });
      }
    }
  }
  return issues;
}

const REPO_PATH_RE =
  /(?<![[(/])\b((?:docs|inc|src|tests|tools|experiments)\/[a-zA-Z0-9_\-./]+\.[a-zA-Z0-9_]+)\b/g;

function targetExistsInRepo(
  normTarget: string,
  docMap: ReadonlyMap<string, ParsedDocument>,
  docsRoot: string,
  repoRoot: string,
): boolean {
  if (fs.existsSync(path.join(repoRoot, normTarget))) return true;
  if (docMap.has(normTarget)) return true;
  if (normTarget.startsWith("docs/") && docMap.has(normTarget.slice(5))) return true;
  const sub = normTarget.startsWith("docs/") ? normTarget.slice(5) : normTarget;
  return fs.existsSync(path.join(docsRoot, sub));
}

function checkFileLinkFormat(
  documents: readonly ParsedDocument[],
  docMap: ReadonlyMap<string, ParsedDocument>,
  docsRoot: string,
  repoRoot: string,
): VerificationIssue[] {
  const issues: VerificationIssue[] = [];
  for (const doc of documents) {
    for (const link of doc.allLinks) {
      if (!link.targetPath) continue;
      const target = link.targetPath.trim();
      if (/^(?:https?:\/\/|mailto:)/.test(target)) continue;
      if (
        target.startsWith("file:") ||
        target.startsWith("/") ||
        target.startsWith("\\") ||
        /^[a-zA-Z]:/.test(target)
      ) {
        issues.push({
          gate: "Format",
          severity: "ERROR",
          filePath: doc.filePath,
          line: link.sourceLine,
          ruleCode: "FMT-FILE-LINK-FORMAT",
          message: `Absolute file link '${target}' forbidden. Use a relative path from the project root.`,
        });
        continue;
      }
      if (target.startsWith("../") || target.startsWith("..\\") || target.includes("/../")) {
        issues.push({
          gate: "Format",
          severity: "ERROR",
          filePath: doc.filePath,
          line: link.sourceLine,
          ruleCode: "FMT-FILE-LINK-FORMAT",
          message: `Document-relative link '${target}' forbidden. Use a relative path from the project root (e.g. 'docs/...', 'inc/...').`,
        });
        continue;
      }
      const normTarget = toPosix(target);
      const srcDocDir = path.dirname(path.join(docsRoot, doc.filePath));
      if (!targetExistsInRepo(normTarget, docMap, docsRoot, repoRoot)) {
        const localCandidate = path.join(srcDocDir, target);
        if (fs.existsSync(localCandidate)) {
          const relToRepo = toPosix(path.relative(repoRoot, localCandidate));
          issues.push({
            gate: "Format",
            severity: "ERROR",
            filePath: doc.filePath,
            line: link.sourceLine,
            ruleCode: "FMT-FILE-LINK-FORMAT",
            message: `Document-local link '${target}' must be specified from the project root (e.g. '${relToRepo}').`,
          });
          continue;
        }
      }
      const expectedBase = path.posix.basename(normTarget);
      const cleanText = link.text.trim().replace(/^`+|`+$/g, "");
      if (
        expectedBase &&
        !(
          cleanText === expectedBase ||
          cleanText.startsWith(`${expectedBase}#`) ||
          cleanText.startsWith(`${expectedBase}:`)
        )
      ) {
        issues.push({
          gate: "Format",
          severity: "ERROR",
          filePath: doc.filePath,
          line: link.sourceLine,
          ruleCode: "FMT-FILE-LINK-FORMAT",
          message: `Link text '${link.text}' must be the filename '${expectedBase}' for target '${target}'.`,
        });
      }
    }

    const lines = doc.content.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    let inCode = false;
    let inHtmlComment = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const stripped = line.trim();
      if (stripped.startsWith("```")) {
        inCode = !inCode;
        continue;
      }
      if (inCode) continue;
      if (inHtmlComment) {
        if (line.includes("-->")) inHtmlComment = false;
        continue;
      }
      if (stripped.startsWith("<!--")) {
        if (!stripped.includes("-->")) inHtmlComment = true;
        continue;
      }
      if (stripped.startsWith("---")) continue;

      const masked = line
        .replace(/\[[^\]]*\]\([^)]*\)/g, (m) => " ".repeat(m.length))
        .replace(/<a\s+[^>]*>/g, (m) => " ".repeat(m.length));
      for (const m of masked.matchAll(REPO_PATH_RE)) {
        const candidate = (m[1] ?? "").replace(/[.,:;)]+$/, "");
        const normCand = toPosix(candidate);
        if (targetExistsInRepo(normCand, docMap, docsRoot, repoRoot)) {
          const base = path.posix.basename(normCand);
          issues.push({
            gate: "Format",
            severity: "ERROR",
            filePath: doc.filePath,
            line: i + 1,
            ruleCode: "FMT-FILE-LINK-FORMAT",
            message: `Unlinked file path '${candidate}' detected. Format as Markdown link with filename: '[${base}](${normCand})'.`,
          });
        }
      }
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Mermaid syntax validation using official mermaid.parse() + jsdom (lazy init)
// ---------------------------------------------------------------------------
interface MermaidRuntime {
  parse(text: string, parseOptions?: { suppressErrors?: boolean }): Promise<unknown>;
}

let cachedMermaidPromise: Promise<MermaidRuntime> | null = null;

async function getMermaid(): Promise<MermaidRuntime> {
  if (cachedMermaidPromise) return cachedMermaidPromise;
  cachedMermaidPromise = (async () => {
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>");
    const g = globalThis as Record<string, unknown>;
    // Node.js 26 exposes `navigator` as a read-only getter; do not overwrite it.
    g.window = dom.window;
    g.document = dom.window.document;
    g.DOMParser = dom.window.DOMParser;
    g.Node = dom.window.Node;
    g.HTMLElement = dom.window.HTMLElement;
    g.SVGElement = dom.window.SVGElement;
    g.Element = dom.window.Element;
    const mod = await import("mermaid");
    const mermaid = mod.default;
    mermaid.initialize({ startOnLoad: false, suppressErrorRendering: true });
    return mermaid;
  })();
  return cachedMermaidPromise;
}

export async function checkMermaidSyntax(documents: readonly ParsedDocument[]): Promise<VerificationIssue[]> {
  const blocks: Array<{ filePath: string; startLine: number; code: string }> = [];
  for (const doc of documents) {
    const lines = doc.content.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    let inMermaid = false;
    let startLine = 0;
    let buf: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!inMermaid && trimmed.startsWith("```mermaid")) {
        inMermaid = true;
        startLine = i + 1;
        buf = [];
        continue;
      }
      if (inMermaid) {
        if (trimmed.startsWith("```")) {
          inMermaid = false;
          blocks.push({ filePath: doc.filePath, startLine, code: buf.join("\n") });
        } else {
          buf.push(line);
        }
      }
    }
    if (inMermaid) {
      blocks.push({ filePath: doc.filePath, startLine, code: buf.join("\n") });
    }
  }
  if (blocks.length === 0) return [];

  let mermaid: MermaidRuntime;
  try {
    mermaid = await getMermaid();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return blocks.map((b) => ({
      gate: "Format",
      severity: "ERROR",
      filePath: b.filePath,
      line: b.startLine,
      ruleCode: "FMT-MERMAID-VALIDATOR-UNAVAILABLE",
      message: `mermaid validator is unavailable, so this Mermaid block cannot be validated: ${msg}`,
    }));
  }

  const issues: VerificationIssue[] = [];
  for (const block of blocks) {
    try {
      await mermaid.parse(block.code, { suppressErrors: false });
    } catch (err) {
      const firstLine = (err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "Syntax error";
      issues.push({
        gate: "Format",
        severity: "ERROR",
        filePath: block.filePath,
        line: block.startLine,
        ruleCode: "FMT-INVALID-MERMAID",
        message: `Mermaid syntax error: ${firstLine}`,
      });
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Levenshtein typo / spelling variance check
// ---------------------------------------------------------------------------
export function levenshteinDistance(s1: string, s2: string): number {
  if (s1 === s2) return 0;
  if (s1.length < s2.length) return levenshteinDistance(s2, s1);
  if (s2.length === 0) return s1.length;
  let prev = Array.from({ length: s2.length + 1 }, (_, i) => i);
  for (let i = 0; i < s1.length; i += 1) {
    const curr: number[] = [i + 1];
    for (let j = 0; j < s2.length; j += 1) {
      const ins = prev[j + 1]! + 1;
      const del = curr[j]! + 1;
      const sub = prev[j]! + (s1[i] === s2[j] ? 0 : 1);
      curr.push(Math.min(ins, del, sub));
    }
    prev = curr;
  }
  return prev[prev.length - 1]!;
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) i += 1;
  return i;
}

function isPrefixEdit(a: string, b: string, dist: number): boolean {
  return dist === Math.abs(a.length - b.length) && (a.startsWith(b) || b.startsWith(a));
}

function isKatakanaTypoCandidate(w1: string, w2: string, dist: number): boolean {
  const minLen = Math.min(w1.length, w2.length);
  if (minLen < 6 || Math.abs(w1.length - w2.length) > 1) return false;
  if (commonPrefixLength(w1, w2) < minLen - 1) return false;
  if (!isPrefixEdit(w1, w2, dist)) return false;
  const longer = w1.length > w2.length ? w1 : w2;
  const shorter = w1.length > w2.length ? w2 : w1;
  return longer.slice(shorter.length) === "ー";
}

function isEnglishIdentifier(word: string): boolean {
  if (word.includes("_")) return true;
  if (/[A-Z]/.test(word.slice(1))) return true;
  return word[0] !== undefined && /[A-Z]/.test(word[0]) && /[a-z]/.test(word.slice(1));
}

function isEnglishInflectionPair(a: string, b: string): boolean {
  return (
    `${a}s` === b ||
    `${b}s` === a ||
    `${a}ed` === b ||
    `${b}ed` === a ||
    `${a}ing` === b ||
    `${b}ing` === a
  );
}

function checkLevenshteinTypos(documents: readonly ParsedDocument[]): VerificationIssue[] {
  const kataOccs = new Map<string, Array<{ filePath: string; line: number }>>();
  const engOccs = new Map<string, Array<{ filePath: string; line: number }>>();
  const kataRe = /[\u30A1-\u30FA\u30FC]{3,}/g;
  const engRe = /\b[A-Za-z][A-Za-z0-9_]{4,}\b/g;

  for (const doc of documents) {
    for (const sec of doc.sections) {
      const cleaned = sec.bodyText
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/`[^`\n]+`/g, " ");
      for (const m of cleaned.matchAll(kataRe)) {
        const w = m[0];
        let arr = kataOccs.get(w);
        if (!arr) {
          arr = [];
          kataOccs.set(w, arr);
        }
        arr.push({ filePath: doc.filePath, line: sec.lineStart });
      }
      for (const m of cleaned.matchAll(engRe)) {
        const w = m[0];
        if (w === w.toUpperCase()) continue;
        let arr = engOccs.get(w);
        if (!arr) {
          arr = [];
          engOccs.set(w, arr);
        }
        arr.push({ filePath: doc.filePath, line: sec.lineStart });
      }
    }
  }

  const issues: VerificationIssue[] = [];
  const reported = new Set<string>();
  const kataVocab = [...kataOccs.keys()].sort();
  let kataCount = 0;
  for (let i = 0; i < kataVocab.length && kataCount < 50; i += 1) {
    const w1 = kataVocab[i]!;
    for (let j = i + 1; j < kataVocab.length && kataCount < 50; j += 1) {
      const w2 = kataVocab[j]!;
      if (Math.abs(w1.length - w2.length) > 2) continue;
      const dist = levenshteinDistance(w1, w2);
      if (!isKatakanaTypoCandidate(w1, w2, dist)) continue;
      const key = w1 < w2 ? `${w1}\0${w2}` : `${w2}\0${w1}`;
      if (reported.has(key)) continue;
      reported.add(key);
      const o1 = kataOccs.get(w1)!;
      const o2 = kataOccs.get(w2)!;
      const [targetWord, otherWord, targetOcc, otherOcc] =
        o1.length <= o2.length ? [w1, w2, o1[0]!, o2[0]!] : [w2, w1, o2[0]!, o1[0]!];
      issues.push({
        gate: "Format",
        severity: "WARNING",
        filePath: targetOcc.filePath,
        line: targetOcc.line,
        ruleCode: "FMT-LEVENSHTEIN-TYPO",
        message: `Possible typo or spelling variance (Levenshtein distance=${dist}): '${targetWord}' vs '${otherWord}' (${otherOcc.filePath}:${otherOcc.line}).`,
      });
      kataCount += 1;
    }
  }

  const engVocab = [...engOccs.keys()].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  let engCount = 0;
  for (let i = 0; i < engVocab.length && engCount < 50; i += 1) {
    const w1 = engVocab[i]!;
    const low1 = w1.toLowerCase();
    for (let j = i + 1; j < engVocab.length && engCount < 50; j += 1) {
      const w2 = engVocab[j]!;
      const low2 = w2.toLowerCase();
      if (low1 === low2) continue;
      if (isEnglishIdentifier(w1) || isEnglishIdentifier(w2)) continue;
      if (Math.abs(low1.length - low2.length) > 1) continue;
      if (low1.replace(/\d+$/, "") === low2.replace(/\d+$/, "")) continue;
      if (isEnglishInflectionPair(low1, low2)) continue;
      const o1 = engOccs.get(w1)!;
      const o2 = engOccs.get(w2)!;
      const sameSection = o1.some((a) => o2.some((b) => a.filePath === b.filePath && a.line === b.line));
      if (!sameSection) continue;
      const dist = levenshteinDistance(low1, low2);
      if (isPrefixEdit(low1, low2, dist)) continue;
      if (commonPrefixLength(low1, low2) < Math.min(low1.length, low2.length) - 1) continue;
      const key = low1 < low2 ? `${low1}\0${low2}` : `${low2}\0${low1}`;
      if (reported.has(key)) continue;
      reported.add(key);
      const [targetWord, otherWord, targetOcc, otherOcc] =
        o1.length <= o2.length ? [w1, w2, o1[0]!, o2[0]!] : [w2, w1, o2[0]!, o1[0]!];
      issues.push({
        gate: "Format",
        severity: "WARNING",
        filePath: targetOcc.filePath,
        line: targetOcc.line,
        ruleCode: "FMT-LEVENSHTEIN-TYPO",
        message: `Possible typo or spelling variance (Levenshtein distance=${dist}): '${targetWord}' vs '${otherWord}' (${otherOcc.filePath}:${otherOcc.line}).`,
      });
      engCount += 1;
    }
  }
  return issues;
}

export async function runFormatChecks(
  config: Config,
  documents: readonly ParsedDocument[],
  docMap: ReadonlyMap<string, ParsedDocument>,
  docsRoot: string,
): Promise<VerificationIssue[]> {
  return [
    ...checkBrokenLinks(documents, docMap, docsRoot, config.configDir),
    ...checkBrokenAnchors(documents, docMap),
    ...checkFileLinkFormat(documents, docMap, docsRoot, config.configDir),
    ...(await checkMermaidSyntax(documents)),
    ...checkLevenshteinTypos(documents),
  ];
}
