import fs from "node:fs";
import path from "node:path";
import { getDocsDir, isExcluded, type Config } from "./config.ts";
import { expandGlob, isSubPath, matchGlob, toPosix } from "./glob.ts";
import type { IdentifierDefinition, IdentifierReference } from "./models.ts";
import { sha256 } from "./parser.ts";

export interface IdentifierScan {
  readonly definitions: readonly IdentifierDefinition[];
  readonly references: readonly IdentifierReference[];
}

interface DefinitionSpan {
  readonly filePath: string;
  readonly line: number;
  readonly start: number;
  readonly end: number;
  readonly family: string;
  readonly identifier: string;
  readonly definitionKind: string;
  readonly sectionId: string | null;
}

/** Converts Python-style `(?P<name>...)` and `(?i:...)` regex syntax for JS RegExp. */
export function toJsRegExp(pattern: string, flags = ""): RegExp {
  let converted = pattern.replaceAll("(?P<", "(?<");
  let extraFlags = flags;
  if (converted.startsWith("(?i:") && converted.endsWith(")")) {
    converted = converted.slice(4, -1);
    if (!extraFlags.includes("i")) extraFlags += "i";
  }
  return new RegExp(converted, extraFlags);
}

function fullMatch(re: RegExp, text: string): RegExpExecArray | null {
  const anchored = new RegExp(`^(?:${re.source})$`, re.flags.replaceAll("g", ""));
  return anchored.exec(text);
}

function splitLines(content: string): string[] {
  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function buildSectionMap(relPath: string, lines: readonly string[]): Array<{ line: number; sectionId: string }> {
  const map: Array<{ line: number; sectionId: string }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(#{1,6})\s+(.+)$/.exec(lines[i]!);
    if (m) {
      map.push({ line: i + 1, sectionId: `sec:${relPath}#${m[2]!.trim()}` });
    }
  }
  return map;
}

function sectionForLine(
  relPath: string,
  line: number,
  map: readonly { line: number; sectionId: string }[],
): string {
  let lo = 0;
  let hi = map.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (map[mid]!.line <= line) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best >= 0 ? map[best]!.sectionId : `sec:${relPath}`;
}

function isValidIdentifier(identifier: string, familyPatterns: ReadonlyMap<string, RegExp>): boolean {
  const family = identifier.split("-", 1)[0]!.toUpperCase();
  const re = familyPatterns.get(family);
  return re !== undefined && fullMatch(re, identifier) !== null;
}

function expandRange(
  start: string,
  end: string | null,
  definitions: readonly IdentifierDefinition[],
  familyPatterns: ReadonlyMap<string, RegExp>,
): string[] {
  if (end === null) return [];
  const startFamily = start.split("-", 1)[0]!.toUpperCase();
  const endFamily = end.split("-", 1)[0]!.toUpperCase();
  if (startFamily !== endFamily) return [];
  const re = familyPatterns.get(startFamily);
  if (!re) return [];
  const startMatch = fullMatch(re, start);
  const endMatch = fullMatch(re, end);
  if (!startMatch?.groups || !endMatch?.groups) return [];
  const startSerial = Number.parseInt(startMatch.groups.serial ?? "", 10);
  const endSerial = Number.parseInt(endMatch.groups.serial ?? "", 10);
  if (Number.isNaN(startSerial) || Number.isNaN(endSerial) || startSerial > endSerial) return [];

  const seriesFields = Object.keys(startMatch.groups).filter(
    (k) => k !== "serial" && k !== "variant",
  );
  if (seriesFields.some((k) => startMatch.groups![k] !== endMatch.groups![k])) return [];

  const found = new Set<string>();
  for (const def of definitions) {
    if (def.family !== startFamily) continue;
    const defMatch = fullMatch(re, def.identifier);
    if (!defMatch?.groups) continue;
    if (seriesFields.some((k) => defMatch.groups![k] !== startMatch.groups![k])) continue;
    const defSerial = Number.parseInt(defMatch.groups.serial ?? "", 10);
    if (startSerial <= defSerial && defSerial <= endSerial) {
      found.add(def.identifier);
    }
  }
  return [...found].sort();
}

function matchesAnyGlob(relPath: string, patterns: readonly string[]): boolean {
  return patterns.some((pat) => matchGlob(relPath, pat));
}

function isMarkdownAnchor(relPath: string, line: string, start: number): boolean {
  if (path.posix.extname(relPath).toLowerCase() !== ".md" || start === 0 || line[start - 1] !== "#") {
    return false;
  }
  return line.slice(0, start).includes("](");
}

function extractDefinitionSpans(
  relPath: string,
  lines: readonly string[],
  config: Config,
  candidateRe: RegExp,
  familyPatterns: ReadonlyMap<string, RegExp>,
  sectionMap: readonly { line: number; sectionId: string }[],
): DefinitionSpan[] {
  const s = config.identifiers;
  const testSource = matchesAnyGlob(relPath, s.testDefinitionGlobs);
  const benchmarkSource = matchesAnyGlob(relPath, s.benchmarkDefinitionGlobs);
  const formalSource = matchesAnyGlob(relPath, s.formalDefinitionGlobs);
  const gotchaSource = matchesAnyGlob(relPath, s.gotchaDefinitionGlobs);
  const adrSource = matchesAnyGlob(relPath, s.adrDefinitionGlobs);
  const spans: DefinitionSpan[] = [];
  let sectionTwo = false;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i]!;
    if (/^##\s+2(?:[.\s]|$)/.test(line)) {
      sectionTwo = true;
    } else if (/^##\s+/.test(line)) {
      sectionTwo = false;
    }

    if (sectionTwo && line.includes("|") && (testSource || benchmarkSource || formalSource)) {
      const cells = line.split("|");
      if (cells.length > 1) {
        const firstCell = cells[1]!.replaceAll("`", "").replaceAll("*", "").trim();
        const m = fullMatch(candidateRe, firstCell);
        if (m) {
          const token = m[0];
          const family = token.split("-", 1)[0]!.toUpperCase();
          const eligible =
            (family === "TEST" && testSource) ||
            (family === "BENCHMARK" && benchmarkSource) ||
            (family === "FORMAL" && formalSource);
          if (eligible) {
            const lineStart = line.indexOf(token);
            spans.push({
              filePath: relPath,
              line: lineNo,
              start: lineStart,
              end: lineStart + token.length,
              family,
              identifier: token,
              definitionKind: family === "TEST" ? "case" : "specification",
              sectionId: sectionForLine(relPath, lineNo, sectionMap),
            });
          }
        }
      }
    }

    if (gotchaSource) {
      for (const cm of line.matchAll(/<!--\s*definition:\s*(.*?)\s*-->/g)) {
        const inner = cm[1] ?? "";
        const innerOffset = cm.index! + cm[0].indexOf(inner);
        for (const m of inner.matchAll(new RegExp(candidateRe.source, `${candidateRe.flags.replaceAll("g", "")}g`))) {
          const token = m[0];
          if (token.split("-", 1)[0]!.toUpperCase() === "GOTCHA") {
            const start = innerOffset + (m.index ?? 0);
            spans.push({
              filePath: relPath,
              line: lineNo,
              start,
              end: start + token.length,
              family: "GOTCHA",
              identifier: token,
              definitionKind: "gotcha",
              sectionId: sectionForLine(relPath, lineNo, sectionMap),
            });
          }
        }
      }
    }

    if (adrSource && /^\s*#{1,6}\s+/.test(line)) {
      for (const m of line.matchAll(new RegExp(candidateRe.source, `${candidateRe.flags.replaceAll("g", "")}g`))) {
        const token = m[0];
        if (token.split("-", 1)[0]!.toUpperCase() === "ADR") {
          const start = m.index ?? 0;
          spans.push({
            filePath: relPath,
            line: lineNo,
            start,
            end: start + token.length,
            family: "ADR",
            identifier: token,
            definitionKind: "decision",
            sectionId: sectionForLine(relPath, lineNo, sectionMap),
          });
          break;
        }
      }
    }
  }

  return spans.filter((sp) => isValidIdentifier(sp.identifier, familyPatterns));
}

export function scanIdentifiers(config: Config): IdentifierScan {
  const s = config.identifiers;
  if (!s.enabled) {
    throw new Error("identifiers.enabled must be true");
  }
  const candidateBase = toJsRegExp(s.candidatePattern);
  const candidateGlobal = new RegExp(candidateBase.source, `${candidateBase.flags.replaceAll("g", "")}g`);
  const familyPatterns = new Map<string, RegExp>();
  for (const [family, pat] of Object.entries(s.patterns)) {
    familyPatterns.set(family, toJsRegExp(pat));
  }

  const pathSet = new Set<string>();
  for (const pat of s.scanGlobs) {
    for (const p of expandGlob(config.configDir, pat)) {
      pathSet.add(p);
    }
  }
  const docsRoot = getDocsDir(config);
  const sourceFiles = [...pathSet]
    .sort()
    .filter((p) => !isExcluded(config, p, isSubPath(p, docsRoot) ? docsRoot : undefined));

  const contents = new Map<string, string[]>();
  const sectionMaps = new Map<string, Array<{ line: number; sectionId: string }>>();
  const definitions: IdentifierDefinition[] = [];
  const defKeys = new Set<string>();

  for (const absPath of sourceFiles) {
    const relPath = toPosix(path.relative(config.configDir, absPath));
    const text = fs.readFileSync(absPath, "utf8");
    const lines = splitLines(text);
    const hash = sha256(text);
    const secMap = buildSectionMap(relPath, lines);
    contents.set(relPath, lines);
    sectionMaps.set(relPath, secMap);

    for (const span of extractDefinitionSpans(relPath, lines, config, candidateBase, familyPatterns, secMap)) {
      defKeys.add(`${span.filePath}\0${span.line}\0${span.start}\0${span.end}`);
      definitions.push({
        family: span.family,
        identifier: span.identifier,
        normalizedId: span.identifier,
        definitionKind: span.definitionKind,
        filePath: relPath,
        sectionId: span.sectionId,
        line: span.line,
        columnNumber: span.start + 1,
        sourceHash: hash,
      });
    }
  }

  const references: IdentifierReference[] = [];
  for (const [relPath, lines] of contents.entries()) {
    const secMap = sectionMaps.get(relPath)!;
    for (let i = 0; i < lines.length; i += 1) {
      const lineNo = i + 1;
      const line = lines[i]!;
      const matches = [...line.matchAll(candidateGlobal)];
      let idx = 0;
      while (idx < matches.length) {
        const curr = matches[idx]!;
        const start = curr.index ?? 0;
        const end = start + curr[0].length;
        if (isMarkdownAnchor(relPath, line, start) || defKeys.has(`${relPath}\0${lineNo}\0${start}\0${end}`)) {
          idx += 1;
          continue;
        }
        let rawText = curr[0];
        let rangeEnd: string | null = null;
        let rangeNotation: string | null = null;
        const next = matches[idx + 1];
        if (next && line.slice(end, next.index ?? 0) === s.rangeNotation) {
          rangeEnd = next[0];
          rawText = line.slice(start, (next.index ?? 0) + next[0].length);
          rangeNotation = s.rangeNotation;
          idx += 1;
        }
        const startId = curr[0];
        const family = startId.split("-", 1)[0]!.toUpperCase();
        const valid = isValidIdentifier(startId, familyPatterns);
        const refKind =
          rangeEnd !== null
            ? "range"
            : !valid
              ? "invalid_format"
              : path.posix.extname(relPath).toLowerCase() === ".md"
                ? "document"
                : "source";
        references.push({
          family,
          identifier: startId,
          rawText,
          referenceKind: refKind,
          filePath: relPath,
          sectionId: sectionForLine(relPath, lineNo, secMap),
          line: lineNo,
          columnNumber: start + 1,
          rangeEnd,
          rangeNotation,
          expandedIds: expandRange(startId, rangeEnd, definitions, familyPatterns),
        });
        idx += 1;
      }
    }
  }

  return { definitions, references };
}

export function nextIdentifier(config: Config, prefix: string): string {
  const scan = scanIdentifiers(config);
  const normalizedPrefix = prefix.toUpperCase();
  const dashIdx = normalizedPrefix.indexOf("-");
  if (dashIdx <= 0 || dashIdx === normalizedPrefix.length - 1) {
    throw new Error(`Invalid identifier prefix: ${prefix}`);
  }
  const family = normalizedPrefix.slice(0, dashIdx);
  const patRaw = config.identifiers.patterns[family];
  if (!patRaw) {
    throw new Error(`Unknown identifier family: ${family}`);
  }
  const re = toJsRegExp(patRaw);
  const serials: Array<{ value: number; width: number }> = [];
  const allIds = scan.definitions.map((d) => d.identifier);
  for (const r of scan.references) {
    allIds.push(r.identifier);
    if (r.rangeEnd !== null) allIds.push(r.rangeEnd);
  }
  for (const id of allIds) {
    if (!id.toUpperCase().startsWith(`${normalizedPrefix}-`)) continue;
    const m = fullMatch(re, id);
    const serialText = m?.groups?.serial;
    if (!serialText) continue;
    serials.push({ value: Number.parseInt(serialText, 10), width: serialText.length });
  }
  if (serials.length === 0) {
    throw new Error(`No identifiers found for prefix: ${prefix}`);
  }
  const maxVal = Math.max(...serials.map((s) => s.value));
  const width = Math.max(2, ...serials.filter((s) => s.value === maxVal).map((s) => s.width));
  return `${normalizedPrefix}-${String(maxVal + 1).padStart(width, "0")}`;
}
