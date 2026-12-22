import type { Config } from "../config.ts";
import type { DocAuditDB } from "../db.ts";
import { toJsRegExp } from "../identifiers.ts";
import type { VerificationIssue } from "../models.ts";

function fullMatch(re: RegExp, text: string): RegExpExecArray | null {
  return new RegExp(`^(?:${re.source})$`, re.flags.replaceAll("g", "")).exec(text);
}

export function runIdentifierChecks(config: Config, db: DocAuditDB): VerificationIssue[] {
  if (!config.identifiers.enabled) return [];
  const patterns = new Map<string, RegExp>();
  for (const [family, pat] of Object.entries(config.identifiers.patterns)) {
    patterns.set(family, toJsRegExp(pat));
  }
  const isValid = (family: string, id: string): boolean => {
    const re = patterns.get(family);
    return re !== undefined && fullMatch(re, id) !== null;
  };
  const isValidRange = (family: string, start: string, end: string): boolean => {
    const re = patterns.get(family);
    if (!re) return false;
    const sm = fullMatch(re, start);
    const em = fullMatch(re, end);
    if (!sm?.groups || !em?.groups) return false;
    const sNum = Number.parseInt(sm.groups.serial ?? "", 10);
    const eNum = Number.parseInt(em.groups.serial ?? "", 10);
    const seriesKeys = Object.keys(sm.groups).filter((k) => k !== "serial" && k !== "variant");
    return (
      !Number.isNaN(sNum) &&
      !Number.isNaN(eNum) &&
      sNum <= eNum &&
      seriesKeys.every((k) => sm.groups![k] === em.groups![k])
    );
  };

  const definitions = db.getIdentifiers();
  const references = db.getIdentifierReferences();
  const defsById = new Map<string, typeof definitions>();
  for (const d of definitions) {
    const key = `${d.family}\0${d.normalizedId}`;
    let arr = defsById.get(key);
    if (!arr) {
      arr = [];
      defsById.set(key, arr);
    }
    arr.push(d);
  }

  const issues: VerificationIssue[] = [];

  // Format & range checks
  for (const d of definitions) {
    if (!isValid(d.family, d.identifier)) {
      issues.push({
        gate: "Identifier",
        severity: "ERROR",
        filePath: d.filePath,
        line: d.line,
        ruleCode: "ID-INVALID-FORMAT",
        message: `Identifier does not match the configured ${d.family} syntax: ${d.identifier}`,
      });
    }
  }
  for (const r of references) {
    if (!isValid(r.family, r.identifier)) {
      issues.push({
        gate: "Identifier",
        severity: "ERROR",
        filePath: r.filePath,
        line: r.line,
        ruleCode: "ID-INVALID-FORMAT",
        message: `Identifier does not match the configured ${r.family} syntax: ${r.identifier}`,
      });
    }
    if (r.rangeEnd !== null && !isValid(r.family, r.rangeEnd)) {
      issues.push({
        gate: "Identifier",
        severity: "ERROR",
        filePath: r.filePath,
        line: r.line,
        ruleCode: "ID-INVALID-FORMAT",
        message: `Range endpoint does not match the configured ${r.family} syntax: ${r.rangeEnd}`,
      });
    }
    if (
      r.rangeEnd !== null &&
      isValid(r.family, r.identifier) &&
      isValid(r.family, r.rangeEnd) &&
      !isValidRange(r.family, r.identifier, r.rangeEnd)
    ) {
      issues.push({
        gate: "Identifier",
        severity: "ERROR",
        filePath: r.filePath,
        line: r.line,
        ruleCode: "ID-INVALID-RANGE",
        message: `Range endpoints do not form one ordered identifier series: ${r.rawText}`,
      });
    }
  }

  // Duplicate definitions
  for (const [key, rows] of defsById.entries()) {
    if (rows.length < 2) continue;
    const [family, id] = key.split("\0");
    const locations = rows.map((row) => `${row.filePath}:${row.line}`).join(", ");
    for (const row of rows) {
      issues.push({
        gate: "Identifier",
        severity: "ERROR",
        filePath: row.filePath,
        line: row.line,
        ruleCode: "ID-DUPLICATE-DEFINITION",
        message: `${family} identifier ${id} has multiple definitions: ${locations}`,
      });
    }
  }

  // Unresolved references
  for (const r of references) {
    const candidates = r.rangeEnd !== null ? [r.identifier, r.rangeEnd] : [r.identifier];
    for (const cand of candidates) {
      if (!isValid(r.family, cand)) continue;
      if (defsById.has(`${r.family}\0${cand}`)) continue;
      issues.push({
        gate: "Identifier",
        severity: "ERROR",
        filePath: r.filePath,
        line: r.line,
        ruleCode: "ID-UNRESOLVED-REFERENCE",
        message: `${r.family} identifier reference has no definition: ${cand}`,
      });
    }
  }

  // Unreferenced warnings
  const referenced = new Set<string>();
  for (const r of references) {
    if (isValid(r.family, r.identifier)) referenced.add(`${r.family}\0${r.identifier}`);
    if (r.rangeEnd !== null && isValid(r.family, r.rangeEnd)) {
      referenced.add(`${r.family}\0${r.rangeEnd}`);
    }
    for (const exp of r.expandedIds) {
      referenced.add(`${r.family}\0${exp}`);
    }
  }
  const warnFamilies = new Set(["TEST", "GOTCHA", "BENCHMARK"]);
  for (const d of definitions) {
    if (!warnFamilies.has(d.family)) continue;
    if (referenced.has(`${d.family}\0${d.normalizedId}`)) continue;
    issues.push({
      gate: "Identifier",
      severity: "WARNING",
      filePath: d.filePath,
      line: d.line,
      ruleCode: "ID-UNREFERENCED-DEFINITION",
      message: `${d.family} identifier has no indexed references: ${d.normalizedId}`,
    });
  }

  // Sequence gaps (INFO)
  const grouped = new Map<string, Set<number>>();
  for (const d of definitions) {
    if (!isValid(d.family, d.normalizedId)) continue;
    const m = fullMatch(patterns.get(d.family)!, d.normalizedId);
    if (!m?.groups?.serial) continue;
    const series = Object.entries(m.groups)
      .filter(([k, v]) => k !== "serial" && k !== "variant" && v !== undefined)
      .map(([, v]) => v)
      .join("|");
    const key = `${d.family}\0${series}`;
    let set = grouped.get(key);
    if (!set) {
      set = new Set();
      grouped.set(key, set);
    }
    set.add(Number.parseInt(m.groups.serial, 10));
  }

  const gapCounts = new Map<string, { gaps: number; series: number }>();
  for (const [key, serials] of grouped.entries()) {
    if (serials.size === 0) continue;
    const family = key.split("\0")[0]!;
    const min = Math.min(...serials);
    const max = Math.max(...serials);
    const gaps = max - min + 1 - serials.size;
    const prev = gapCounts.get(family) ?? { gaps: 0, series: 0 };
    gapCounts.set(family, { gaps: prev.gaps + gaps, series: prev.series + (gaps > 0 ? 1 : 0) });
  }
  for (const family of [...gapCounts.keys()].sort()) {
    const info = gapCounts.get(family)!;
    if (info.gaps > 0) {
      issues.push({
        gate: "Identifier",
        severity: "INFO",
        filePath: "-",
        line: 0,
        ruleCode: "ID-SERIAL-GAPS",
        message: `${family}: ${info.gaps} missing serial numbers in ${info.series} series.`,
      });
    }
  }

  return issues;
}
