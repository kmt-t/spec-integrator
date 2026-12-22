import fs from "node:fs";
import path from "node:path";
import type { Config } from "../config.ts";
import { expandGlob, matchGlob, toPosix } from "../glob.ts";
import type { ConsistencySummary, ParsedDocument, VerificationIssue } from "../models.ts";

const VALUE_CORE =
  String.raw`(?<![\w.])(` +
  String.raw`0[xX][0-9a-fA-F][0-9a-fA-F_]*[uUlL]*` +
  String.raw`|\d[\d_]*(?:\.\d+)?\s*(?:KB|kB|MB|Bytes|Byte|bytes|byte|キロバイト|バイト|bit|μs|us|ms|B)` +
  String.raw`|\d[\d_]*(?:\.\d+)?[uUlL]*` +
  String.raw`)(?![0-9.])`;
const VALUE_FULL_RE = new RegExp(`^${VALUE_CORE}$`);
const FENCE_RE = /^\s*(?:```|~~~)/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function splitLines(content: string): string[] {
  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function normalizeValue(raw: string): string {
  const s = raw.trim().replaceAll("_", "").replaceAll(" ", "").replaceAll("　", "");
  const hex = /^0x([0-9a-f]+)[ul]*$/i.exec(s);
  if (hex?.[1]) {
    return String(Number.parseInt(hex[1], 16));
  }
  const unitMatch = /^(\d+(?:\.\d+)?)(kb|mb|bytes?|キロバイト|バイト|b|bit|μs|us|ms)$/i.exec(s);
  if (unitMatch?.[1] && unitMatch[2]) {
    const n = Number.parseFloat(unitMatch[1]);
    const unit = unitMatch[2].toLowerCase();
    if (unit === "kb" || unit === "キロバイト") return String(Math.trunc(n * 1024));
    if (unit === "mb") return String(Math.trunc(n * 1024 * 1024));
    if (unit === "byte" || unit === "bytes" || unit === "バイト" || unit === "b") {
      return String(Math.trunc(n));
    }
    return `${Number.isInteger(n) ? Math.trunc(n) : n}${unit}`;
  }
  const stripped = s.replace(/[ul]+$/i, "");
  if (/^\d+(?:\.\d+)?$/.test(stripped)) {
    const n = Number.parseFloat(stripped);
    return Number.isInteger(n) ? String(Math.trunc(n)) : stripped;
  }
  return stripped;
}

function valueForSymbol(line: string, symbol: string): string | null {
  const assignRe = new RegExp(`${escapeRegExp(symbol)}\\s*(?:=|:=)\\s*${VALUE_CORE}`);
  const assignMatch = assignRe.exec(line);
  if (assignMatch?.[1]) return normalizeValue(assignMatch[1]);

  const defaultRe = new RegExp(`(?:デフォルト値?|既定値?|省略時|[Dd]efault)\\s*[:：=]\\s*${VALUE_CORE}`);
  const defMatch = defaultRe.exec(line);
  if (defMatch?.[1]) return normalizeValue(defMatch[1]);

  if (line.trimStart().startsWith("|")) {
    const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
    if (cells.length === 0 || !cells[0]!.includes(symbol)) return null;
    const pure: string[] = [];
    for (const c of cells) {
      if (c.includes(symbol)) continue;
      const token = c.replace(/^`+|`+$/g, "").trim();
      const m = VALUE_FULL_RE.exec(token);
      if (m?.[1]) pure.push(normalizeValue(m[1]));
    }
    if (pure.length === 1) return pure[0]!;
  }
  return null;
}

export function runConsistencyChecks(
  config: Config,
  documents: readonly ParsedDocument[],
): { issues: VerificationIssue[]; summary: ConsistencySummary } {
  const summary: ConsistencySummary = {
    invariantsChecked: 0,
    symbolsTracked: 0,
    driftingSymbols: [],
  };
  if (!config.consistency.enabled) return { issues: [], summary };
  const issues: VerificationIssue[] = [];

  // 1. Duplicate canonical definitions
  const globalDefs = new Map<string, Array<{ filePath: string; line: number }>>();
  for (const doc of documents) {
    for (const sec of doc.sections) {
      for (const kw of sec.canonicalDefinitionKeywords) {
        let list = globalDefs.get(kw);
        if (!list) {
          list = [];
          globalDefs.set(kw, list);
        }
        list.push({ filePath: doc.filePath, line: sec.lineStart });
      }
    }
  }
  for (const kw of [...globalDefs.keys()].sort()) {
    const occs = globalDefs.get(kw)!;
    if (occs.length < 2) continue;
    const second = occs[1]!;
    const where = occs.map((o) => `'${o.filePath}:${o.line}'`).join(", ");
    issues.push({
      gate: "Consistency",
      severity: "ERROR",
      filePath: second.filePath,
      line: second.line,
      ruleCode: "CONSIST-DUPLICATE-DEFINITION",
      message: `Duplicate keyword definition for '{${kw}}' found at multiple declarations (${where}). Reason: One keyword must have exactly one definition source of truth. Check 'docs/architecture/document_structure.md'.`,
    });
  }

  // 2. Symbol drift
  if (config.consistency.symbolPatterns.length > 0) {
    const symbolRes = config.consistency.symbolPatterns.map((p) => new RegExp(p, "g"));
    const targets: Array<{ relPath: string; lines: string[] }> = documents.map((d) => ({
      relPath: d.filePath,
      lines: splitLines(d.content),
    }));
    const seen = new Set(targets.map((t) => t.relPath));
    for (const pat of config.consistency.extraScanGlobs) {
      for (const absPath of expandGlob(config.configDir, pat)) {
        const rel = toPosix(path.relative(config.configDir, absPath));
        if (seen.has(rel)) continue;
        try {
          targets.push({ relPath: rel, lines: splitLines(fs.readFileSync(absPath, "utf8")) });
          seen.add(rel);
        } catch {
          continue;
        }
      }
    }

    const observed = new Map<string, Map<string, string[]>>();
    for (const target of targets) {
      let inCode = false;
      for (let i = 0; i < target.lines.length; i += 1) {
        const line = target.lines[i]!;
        if (FENCE_RE.test(line)) {
          inCode = !inCode;
          continue;
        }
        if (inCode) continue;
        const names = new Set<string>();
        for (const rx of symbolRes) {
          for (const m of line.matchAll(rx)) names.add(m[0]);
        }
        for (const name of names) {
          const val = valueForSymbol(line, name);
          if (val === null) continue;
          let vals = observed.get(name);
          if (!vals) {
            vals = new Map();
            observed.set(name, vals);
          }
          let locs = vals.get(val);
          if (!locs) {
            locs = [];
            vals.set(val, locs);
          }
          locs.push(`${target.relPath}:${i + 1}`);
        }
      }
    }

    summary.symbolsTracked = observed.size;
    for (const symbol of [...observed.keys()].sort()) {
      const vals = observed.get(symbol)!;
      if (vals.size < 2) continue;
      const valuesObj: Record<string, string[]> = {};
      const allLocs = new Set<string>();
      const renderedParts: string[] = [];
      for (const v of [...vals.keys()].sort()) {
        const locs = vals.get(v)!;
        valuesObj[v] = [...locs];
        for (const l of locs) allLocs.add(l);
        renderedParts.push(`${v} @ ${[...new Set(locs)].sort().slice(0, 3).join(", ")}`);
      }
      summary.driftingSymbols.push({ symbol, values: valuesObj });
      const firstLoc = [...allLocs].sort()[0]!;
      const colonIdx = firstLoc.lastIndexOf(":");
      const fPath = firstLoc.slice(0, colonIdx);
      const fLine = Number.parseInt(firstLoc.slice(colonIdx + 1), 10) || 1;
      issues.push({
        gate: "Consistency",
        severity: "ERROR",
        filePath: fPath,
        line: fLine,
        ruleCode: "CONSIST-SYMBOL-DRIFT",
        message: `'${symbol}' carries conflicting values across the repository: ${renderedParts.join("; ")}. One fact must have one value; an edit reached some of these and not the others.`,
      });
    }
  }

  // 3. Stale values
  for (const inv of config.consistency.invariants) {
    summary.invariantsChecked += 1;
    const patterns = inv.forbidden.map((raw) => ({ raw, rx: new RegExp(raw) }));
    const tail = inv.canonical ? ` 正: ${inv.canonical}` : "";
    for (const doc of documents) {
      if (!inv.scope.some((s) => matchGlob(doc.filePath, s))) continue;
      if (inv.exclude.some((e) => matchGlob(doc.filePath, e))) continue;
      const lines = splitLines(doc.content);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        for (const { raw, rx } of patterns) {
          if (rx.test(line)) {
            issues.push({
              gate: "Consistency",
              severity: "ERROR",
              filePath: doc.filePath,
              line: i + 1,
              ruleCode: "CONSIST-STALE-VALUE",
              message: `[${inv.id}] superseded value matching \`${raw}\` still present.${tail} — ${inv.reason}`,
            });
          }
        }
      }
    }
  }

  return { issues, summary };
}
