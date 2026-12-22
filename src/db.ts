import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  IdentifierDefinition,
  IdentifierReference,
  JudgeResult,
  KeywordRiskAssessment,
  Severity,
  Tier,
  VerificationIssue,
} from "./models.ts";

export interface RiskRow {
  readonly itemId: string;
  readonly keyword: string;
  readonly filePath: string;
  readonly tier: string;
  readonly complexityScore: number;
  readonly riskScore: number;
  readonly line: number;
  readonly coveredFiles: string[];
  readonly summary: string;
  readonly reason: string;
  readonly generatedAt: string;
}

export interface JudgeRow {
  readonly itemId: string;
  readonly itemLabel: string;
  readonly status: string;
  readonly summary: string;
  readonly reason: string;
  readonly coveredFiles: string[];
  readonly generatedAt: string;
}

export interface JudgeEvaluationRow {
  readonly runType: string;
  readonly itemId: string;
  readonly itemLabel: string;
  readonly checkId: string;
  readonly location: string;
  readonly classification: string;
  readonly severity: string | null;
  readonly confidence: number;
  readonly reason: string;
  readonly coveredFiles: string[];
  readonly generatedAt: string;
  readonly backend: string;
}

export interface IdentifierDefRow {
  readonly family: string;
  readonly identifier: string;
  readonly normalizedId: string;
  readonly definitionKind: string;
  readonly filePath: string;
  readonly sectionId: string | null;
  readonly line: number;
  readonly columnNumber: number;
  readonly sourceHash: string;
}

export interface IdentifierRefRow {
  readonly family: string;
  readonly identifier: string;
  readonly rawText: string;
  readonly referenceKind: string;
  readonly filePath: string;
  readonly sectionId: string | null;
  readonly line: number;
  readonly columnNumber: number;
  readonly rangeEnd: string | null;
  readonly rangeNotation: string | null;
  readonly expandedIds: string[];
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : v === null || v === undefined ? fallback : String(v);
}

function optStr(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function num(v: unknown, fallback = 0): number {
  return typeof v === "number" ? v : fallback;
}

/**
 * SQLite persistence layer compatible with existing `.spec-integrator/doc_cache.db`.
 * Uses Node.js built-in `node:sqlite` (zero external dependencies).
 */
export class DocAuditDB {
  readonly dbPath: string;
  private readonly conn: DatabaseSync;

  constructor(dbPath: string = ":memory:") {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.conn = new DatabaseSync(dbPath);
    this.conn.exec("PRAGMA foreign_keys = OFF;");
    this.conn.exec("PRAGMA synchronous = OFF;");
    this.conn.exec("PRAGMA journal_mode = MEMORY;");
    this.createTables();
  }

  private now(): string {
    return new Date().toISOString();
  }

  private createTables(): void {
    this.conn.exec(`
      CREATE TABLE IF NOT EXISTS documents (
        file_path TEXT PRIMARY KEY,
        tier TEXT,
        component TEXT,
        content_hash TEXT,
        updated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS sections (
        section_id TEXT PRIMARY KEY,
        file_path TEXT,
        heading TEXT,
        level INTEGER,
        line_start INTEGER,
        line_end INTEGER,
        body_text TEXT,
        content_hash TEXT,
        FOREIGN KEY(file_path) REFERENCES documents(file_path)
      );
      CREATE TABLE IF NOT EXISTS keywords (
        keyword TEXT PRIMARY KEY,
        category TEXT,
        defined_in_file TEXT,
        defined_in_section TEXT,
        description TEXT
      );
      CREATE TABLE IF NOT EXISTS keyword_references (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        keyword TEXT,
        file_path TEXT,
        section_id TEXT,
        relation_type TEXT,
        line_number INTEGER,
        FOREIGN KEY(keyword) REFERENCES keywords(keyword),
        FOREIGN KEY(section_id) REFERENCES sections(section_id)
      );
      CREATE TABLE IF NOT EXISTS document_links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_file TEXT,
        source_line INTEGER,
        target_path TEXT,
        target_anchor TEXT,
        is_valid INTEGER DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS identifiers (
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        family TEXT NOT NULL,
        identifier TEXT NOT NULL,
        normalized_id TEXT NOT NULL,
        definition_kind TEXT NOT NULL,
        file_path TEXT NOT NULL,
        section_id TEXT,
        line INTEGER NOT NULL,
        column_number INTEGER NOT NULL,
        source_hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS identifier_references (
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        family TEXT NOT NULL,
        identifier TEXT NOT NULL,
        raw_text TEXT NOT NULL,
        reference_kind TEXT NOT NULL,
        file_path TEXT NOT NULL,
        section_id TEXT,
        line INTEGER NOT NULL,
        column_number INTEGER NOT NULL,
        range_end TEXT,
        range_notation TEXT,
        expanded_ids TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS idx_identifiers_lookup ON identifiers (family, normalized_id);
      CREATE INDEX IF NOT EXISTS idx_identifier_references_lookup ON identifier_references (family, identifier);
      CREATE TABLE IF NOT EXISTS wit_files (
        component TEXT PRIMARY KEY,
        wit_file TEXT,
        status TEXT,
        details TEXT,
        defined_interfaces TEXT,
        defined_worlds TEXT,
        checked_at TEXT
      );
      CREATE TABLE IF NOT EXISTS verification_issues (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        gate TEXT,
        severity TEXT,
        file_path TEXT,
        line INTEGER,
        rule_code TEXT,
        message TEXT,
        recorded_at TEXT
      );
      CREATE TABLE IF NOT EXISTS audit_cache (
        hash_key TEXT PRIMARY KEY,
        rule_code TEXT,
        target_id TEXT,
        status TEXT,
        reason TEXT,
        updated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS risk_assessments (
        item_id TEXT PRIMARY KEY,
        keyword TEXT,
        file_path TEXT,
        tier TEXT,
        complexity_score INTEGER,
        risk_score INTEGER,
        line INTEGER,
        covered_files TEXT,
        summary TEXT,
        reason TEXT NOT NULL DEFAULT '',
        generated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS judge_results (
        item_id TEXT PRIMARY KEY,
        item_label TEXT,
        status TEXT,
        summary TEXT,
        reason TEXT NOT NULL DEFAULT '',
        covered_files TEXT,
        generated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS document_judge_results (
        item_id TEXT PRIMARY KEY,
        item_label TEXT,
        status TEXT,
        summary TEXT,
        reason TEXT NOT NULL DEFAULT '',
        covered_files TEXT,
        generated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS judge_evaluations (
        run_type TEXT NOT NULL,
        item_id TEXT NOT NULL,
        item_label TEXT NOT NULL,
        check_id TEXT NOT NULL,
        location TEXT NOT NULL,
        classification TEXT NOT NULL,
        severity TEXT,
        confidence REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
        reason TEXT NOT NULL DEFAULT '',
        covered_files TEXT NOT NULL,
        generated_at TEXT NOT NULL,
        backend TEXT NOT NULL,
        PRIMARY KEY (run_type, item_id, check_id, location, backend)
      );
      CREATE INDEX IF NOT EXISTS idx_judge_evaluations_confidence ON judge_evaluations (confidence DESC);
      CREATE TABLE IF NOT EXISTS run_metadata (
        run_type TEXT PRIMARY KEY,
        backend TEXT,
        generated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS assessed_doc_hashes (
        run_type TEXT,
        file_path TEXT,
        content_hash TEXT,
        PRIMARY KEY (run_type, file_path)
      );
    `);
  }

  private runInTransaction(fn: () => void): void {
    this.conn.exec("BEGIN");
    try {
      fn();
      this.conn.exec("COMMIT");
    } catch (err) {
      this.conn.exec("ROLLBACK");
      throw err;
    }
  }

  clearAll(): void {
    const tables = this.conn
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    this.runInTransaction(() => {
      for (const row of tables) {
        const quoted = row.name.replaceAll('"', '""');
        this.conn.exec(`DELETE FROM "${quoted}"`);
      }
    });
  }

  insertDocument(filePath: string, tier: Tier, component: string, contentHash: string): void {
    this.conn
      .prepare(
        `INSERT OR REPLACE INTO documents (file_path, tier, component, content_hash, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(filePath, tier === null ? null : String(tier), component, contentHash, this.now());
  }

  insertSection(
    sectionId: string,
    filePath: string,
    heading: string,
    level: number,
    lineStart: number,
    lineEnd: number,
    bodyText: string,
    contentHash: string,
  ): void {
    this.conn
      .prepare(
        `INSERT OR REPLACE INTO sections
         (section_id, file_path, heading, level, line_start, line_end, body_text, content_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(sectionId, filePath, heading, level, lineStart, lineEnd, bodyText, contentHash);
  }

  insertKeywordReference(
    keyword: string,
    filePath: string,
    sectionId: string,
    relationType: string,
    lineNumber: number,
  ): void {
    this.conn
      .prepare(
        `INSERT INTO keyword_references (keyword, file_path, section_id, relation_type, line_number)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(keyword, filePath, sectionId, relationType, lineNumber);
  }

  insertLink(
    sourceFile: string,
    sourceLine: number,
    targetPath: string,
    targetAnchor: string,
    isValid = 1,
  ): void {
    this.conn
      .prepare(
        `INSERT INTO document_links (source_file, source_line, target_path, target_anchor, is_valid)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(sourceFile, sourceLine, targetPath, targetAnchor, isValid);
  }

  replaceIdentifierIndex(
    definitions: readonly IdentifierDefinition[],
    references: readonly IdentifierReference[],
  ): void {
    const insertDef = this.conn.prepare(
      `INSERT INTO identifiers
       (family, identifier, normalized_id, definition_kind, file_path, section_id, line, column_number, source_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertRef = this.conn.prepare(
      `INSERT INTO identifier_references
       (family, identifier, raw_text, reference_kind, file_path, section_id, line, column_number, range_end, range_notation, expanded_ids)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.runInTransaction(() => {
      this.conn.exec("DELETE FROM identifiers; DELETE FROM identifier_references;");
      for (const d of definitions) {
        insertDef.run(
          d.family,
          d.identifier,
          d.normalizedId,
          d.definitionKind,
          d.filePath,
          d.sectionId,
          d.line,
          d.columnNumber,
          d.sourceHash,
        );
      }
      for (const r of references) {
        insertRef.run(
          r.family,
          r.identifier,
          r.rawText,
          r.referenceKind,
          r.filePath,
          r.sectionId,
          r.line,
          r.columnNumber,
          r.rangeEnd,
          r.rangeNotation,
          JSON.stringify(r.expandedIds),
        );
      }
    });
  }

  insertWitFile(
    component: string,
    witFile: string,
    status: string,
    details: string,
    definedInterfaces: readonly string[],
    definedWorlds: readonly string[],
  ): void {
    this.conn
      .prepare(
        `INSERT OR REPLACE INTO wit_files
         (component, wit_file, status, details, defined_interfaces, defined_worlds, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        component,
        witFile,
        status,
        details,
        JSON.stringify(definedInterfaces),
        JSON.stringify(definedWorlds),
        this.now(),
      );
  }

  replaceVerificationIssues(issues: readonly VerificationIssue[]): void {
    const now = this.now();
    const stmt = this.conn.prepare(
      `INSERT INTO verification_issues (gate, severity, file_path, line, rule_code, message, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.runInTransaction(() => {
      this.conn.exec("DELETE FROM verification_issues;");
      for (const issue of issues) {
        stmt.run(
          issue.gate,
          issue.severity,
          issue.filePath,
          issue.line,
          issue.ruleCode,
          issue.message,
          now,
        );
      }
    });
  }

  private setRunMetadata(runType: string, backend: string, now: string): void {
    this.conn
      .prepare("INSERT OR REPLACE INTO run_metadata (run_type, backend, generated_at) VALUES (?, ?, ?)")
      .run(runType, backend, now);
  }

  replaceRiskAssessments(rows: readonly KeywordRiskAssessment[], backend: string): void {
    const now = this.now();
    const stmt = this.conn.prepare(
      `INSERT OR REPLACE INTO risk_assessments
       (item_id, keyword, file_path, tier, complexity_score, risk_score, line, covered_files, summary, reason, generated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.runInTransaction(() => {
      this.conn.exec("DELETE FROM risk_assessments;");
      for (const r of rows) {
        stmt.run(
          r.itemId,
          r.keyword,
          r.filePath,
          r.tier === null ? null : String(r.tier),
          r.complexityScore,
          r.riskScore,
          r.line,
          JSON.stringify(r.coveredFiles),
          r.summary,
          r.reason,
          now,
        );
      }
      this.setRunMetadata("risk_assessment", backend, now);
    });
  }

  replaceJudgeResults(rows: readonly JudgeResult[], backend: string): void {
    const now = this.now();
    const stmt = this.conn.prepare(
      `INSERT OR REPLACE INTO judge_results
       (item_id, item_label, status, summary, reason, covered_files, generated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.runInTransaction(() => {
      this.conn.exec("DELETE FROM judge_results;");
      for (const r of rows) {
        stmt.run(
          r.itemId,
          r.itemLabel,
          r.status,
          r.summary,
          r.reason,
          JSON.stringify(r.coveredFiles),
          now,
        );
      }
      this.setRunMetadata("judge", backend, now);
    });
  }

  replaceDocumentJudgeResults(rows: readonly JudgeResult[], backend: string): void {
    const now = this.now();
    const stmt = this.conn.prepare(
      `INSERT OR REPLACE INTO document_judge_results
       (item_id, item_label, status, summary, reason, covered_files, generated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.runInTransaction(() => {
      this.conn.exec("DELETE FROM document_judge_results;");
      for (const r of rows) {
        stmt.run(
          r.itemId,
          r.itemLabel,
          r.status,
          r.summary,
          r.reason,
          JSON.stringify(r.coveredFiles),
          now,
        );
      }
      this.setRunMetadata("document_judge", backend, now);
    });
  }

  saveJudgeEvaluations(
    runType: string,
    rows: readonly JudgeResult[],
    backend: string,
    options?: { replaceAll?: boolean; replaceKeywords?: readonly string[] },
  ): void {
    const now = this.now();
    const deleteItem = this.conn.prepare(
      "DELETE FROM judge_evaluations WHERE run_type = ? AND item_id = ? AND backend = ?",
    );
    const insertEval = this.conn.prepare(
      `INSERT OR REPLACE INTO judge_evaluations
       (run_type, item_id, item_label, check_id, location, classification, severity, confidence, reason, covered_files, generated_at, backend)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.runInTransaction(() => {
      if (options?.replaceAll) {
        this.conn
          .prepare("DELETE FROM judge_evaluations WHERE run_type = ? AND backend = ?")
          .run(runType, backend);
      } else if (options?.replaceKeywords) {
        const delKw = this.conn.prepare(
          `DELETE FROM judge_evaluations
           WHERE run_type = ? AND backend = ? AND substr(item_label, 1, length(?)) = ?`,
        );
        for (const kw of options.replaceKeywords) {
          const prefix = `{${kw}} | `;
          delKw.run(runType, backend, prefix, prefix);
        }
      }
      for (const r of rows) {
        if (r.evaluations.length === 0) continue;
        deleteItem.run(runType, r.itemId, backend);
        const covered = JSON.stringify(r.coveredFiles);
        for (const e of r.evaluations) {
          insertEval.run(
            runType,
            r.itemId,
            r.itemLabel,
            e.checkId,
            e.location,
            e.classification,
            e.severity,
            e.confidence,
            e.reason,
            covered,
            now,
            backend,
          );
        }
      }
      this.setRunMetadata(runType, backend, now);
    });
  }

  setAssessedDocHashes(runType: string, docHashes: Readonly<Record<string, string>>): void {
    const stmt = this.conn.prepare(
      "INSERT OR REPLACE INTO assessed_doc_hashes (run_type, file_path, content_hash) VALUES (?, ?, ?)",
    );
    this.runInTransaction(() => {
      this.conn.prepare("DELETE FROM assessed_doc_hashes WHERE run_type = ?").run(runType);
      for (const [filePath, hash] of Object.entries(docHashes)) {
        stmt.run(runType, filePath, hash);
      }
    });
  }

  getAllDocumentCount(): number {
    const row = this.conn.prepare("SELECT COUNT(*) AS cnt FROM documents").get() as { cnt: number };
    return row.cnt;
  }

  getIdentifiers(): IdentifierDefRow[] {
    const rows = this.conn
      .prepare("SELECT * FROM identifiers ORDER BY family, normalized_id, file_path, line")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      family: str(r.family),
      identifier: str(r.identifier),
      normalizedId: str(r.normalized_id),
      definitionKind: str(r.definition_kind),
      filePath: str(r.file_path),
      sectionId: optStr(r.section_id),
      line: num(r.line),
      columnNumber: num(r.column_number),
      sourceHash: str(r.source_hash),
    }));
  }

  getIdentifierReferences(): IdentifierRefRow[] {
    const rows = this.conn
      .prepare("SELECT * FROM identifier_references ORDER BY family, identifier, file_path, line")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      family: str(r.family),
      identifier: str(r.identifier),
      rawText: str(r.raw_text),
      referenceKind: str(r.reference_kind),
      filePath: str(r.file_path),
      sectionId: optStr(r.section_id),
      line: num(r.line),
      columnNumber: num(r.column_number),
      rangeEnd: optStr(r.range_end),
      rangeNotation: optStr(r.range_notation),
      expandedIds: parseJsonStringArray(r.expanded_ids),
    }));
  }

  getRiskAssessments(): RiskRow[] {
    const rows = this.conn
      .prepare("SELECT * FROM risk_assessments ORDER BY risk_score DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      itemId: str(r.item_id),
      keyword: str(r.keyword),
      filePath: str(r.file_path),
      tier: str(r.tier),
      complexityScore: num(r.complexity_score),
      riskScore: num(r.risk_score),
      line: num(r.line, 1),
      coveredFiles: parseJsonStringArray(r.covered_files),
      summary: str(r.summary),
      reason: str(r.reason),
      generatedAt: str(r.generated_at),
    }));
  }

  getJudgeResults(): JudgeRow[] {
    const rows = this.conn
      .prepare("SELECT * FROM judge_results ORDER BY item_label")
      .all() as Array<Record<string, unknown>>;
    return rows.map(toJudgeRow);
  }

  getDocumentJudgeResults(): JudgeRow[] {
    const rows = this.conn
      .prepare("SELECT * FROM document_judge_results ORDER BY item_label")
      .all() as Array<Record<string, unknown>>;
    return rows.map(toJudgeRow);
  }

  getJudgeEvaluations(options: {
    minConfidence?: number;
    classifications?: readonly string[] | null;
    runType?: string | null;
    limit?: number | null;
    backend?: string | null;
  }): JudgeEvaluationRow[] {
    const minConfidence = options.minConfidence ?? 0.7;
    if (minConfidence < 0 || minConfidence > 1) {
      throw new Error("minConfidence must be between 0.0 and 1.0");
    }
    const clauses: string[] = ["confidence >= ?"];
    const params: Array<string | number> = [minConfidence];
    if (options.classifications && options.classifications.length > 0) {
      clauses.push(`classification IN (${options.classifications.map(() => "?").join(", ")})`);
      params.push(...options.classifications);
    }
    if (options.runType) {
      clauses.push("run_type = ?");
      params.push(options.runType);
    }
    if (options.backend) {
      clauses.push("backend = ?");
      params.push(options.backend);
    }
    let sql =
      `SELECT * FROM judge_evaluations WHERE ${clauses.join(" AND ")} ` +
      "ORDER BY confidence DESC, run_type, item_label, check_id";
    if (options.limit !== undefined && options.limit !== null && options.limit > 0) {
      sql += " LIMIT ?";
      params.push(options.limit);
    }
    const rows = this.conn.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      runType: str(r.run_type),
      itemId: str(r.item_id),
      itemLabel: str(r.item_label),
      checkId: str(r.check_id),
      location: str(r.location),
      classification: str(r.classification),
      severity: optStr(r.severity),
      confidence: num(r.confidence),
      reason: str(r.reason),
      coveredFiles: parseJsonStringArray(r.covered_files),
      generatedAt: str(r.generated_at),
      backend: str(r.backend),
    }));
  }

  getRunMetadata(runType: string): { runType: string; backend: string; generatedAt: string } | null {
    const row = this.conn
      .prepare("SELECT * FROM run_metadata WHERE run_type = ?")
      .get(runType) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      runType: str(row.run_type),
      backend: str(row.backend),
      generatedAt: str(row.generated_at),
    };
  }

  getAssessedDocHashes(runType: string): Record<string, string> {
    const rows = this.conn
      .prepare("SELECT file_path, content_hash FROM assessed_doc_hashes WHERE run_type = ?")
      .all(runType) as Array<{ file_path: string; content_hash: string }>;
    const out: Record<string, string> = {};
    for (const r of rows) {
      out[r.file_path] = r.content_hash;
    }
    return out;
  }

  close(): void {
    this.conn.close();
  }
}

function toJudgeRow(r: Record<string, unknown>): JudgeRow {
  return {
    itemId: str(r.item_id),
    itemLabel: str(r.item_label),
    status: str(r.status),
    summary: str(r.summary),
    reason: str(r.reason),
    coveredFiles: parseJsonStringArray(r.covered_files),
    generatedAt: str(r.generated_at),
  };
}

export function normalizeSeverity(raw: string): Severity {
  const upper = raw.toUpperCase();
  if (upper === "ERROR" || upper === "WARNING" || upper === "INFO") return upper;
  return "WARNING";
}
