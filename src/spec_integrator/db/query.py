from __future__ import annotations

import json
import sqlite3

from spec_integrator.models import (
    VerificationIssue,
)


class DatabaseQueries:
    conn: sqlite3.Connection

    def get_all_documents(self) -> list[dict]:
        cursor = self.conn.cursor()
        cursor.execute("SELECT * FROM documents ORDER BY file_path")
        return [dict(row) for row in cursor.fetchall()]

    def get_all_sections(self) -> list[dict]:
        cursor = self.conn.cursor()
        cursor.execute("SELECT * FROM sections ORDER BY file_path, line_start")
        return [dict(row) for row in cursor.fetchall()]

    def get_identifiers(self) -> list[dict[str, object]]:
        cursor = self.conn.cursor()
        cursor.execute("SELECT * FROM identifiers ORDER BY family, identifier, file_path, line")
        return [dict(row) for row in cursor.fetchall()]

    def get_identifier_references(self) -> list[dict[str, object]]:
        cursor = self.conn.cursor()
        cursor.execute(
            "SELECT * FROM identifier_references ORDER BY family, identifier, file_path, line"
        )
        result: list[dict[str, object]] = []
        for row in cursor.fetchall():
            item = dict(row)
            item["expanded_ids"] = json.loads(str(item.get("expanded_ids") or "[]"))
            result.append(item)
        return result

    def get_keyword_references(self, keyword: str) -> list[dict]:
        cursor = self.conn.cursor()
        cursor.execute("SELECT * FROM keyword_references WHERE keyword = ?", (keyword,))
        return [dict(row) for row in cursor.fetchall()]

    def get_invalid_links(self) -> list[dict]:
        cursor = self.conn.cursor()
        cursor.execute("SELECT * FROM document_links WHERE is_valid = 0")
        return [dict(row) for row in cursor.fetchall()]

    def get_cache(self, hash_key: str) -> dict | None:
        cursor = self.conn.cursor()
        cursor.execute("SELECT * FROM audit_cache WHERE hash_key = ?", (hash_key,))
        row = cursor.fetchone()
        return dict(row) if row else None

    def get_wit_files(self) -> list[dict]:
        cursor = self.conn.cursor()
        cursor.execute("SELECT * FROM wit_files ORDER BY component")
        rows = []
        for r in cursor.fetchall():
            d = dict(r)
            d["defined_interfaces"] = json.loads(d.get("defined_interfaces") or "[]")
            d["defined_worlds"] = json.loads(d.get("defined_worlds") or "[]")
            rows.append(d)
        return rows

    def get_verification_issues(self) -> list[VerificationIssue]:
        cursor = self.conn.cursor()
        cursor.execute("SELECT * FROM verification_issues ORDER BY file_path, line")
        return [
            VerificationIssue(
                gate=r["gate"],
                severity=r["severity"],
                file_path=r["file_path"],
                line=r["line"],
                rule_code=r["rule_code"],
                message=r["message"],
            )
            for r in cursor.fetchall()
        ]

    def _unpack_covered_files(self, rows) -> list[dict]:
        out = []
        for row in rows:
            d = dict(row)
            raw = d.get("covered_files")
            if isinstance(raw, str):
                try:
                    d["covered_files"] = json.loads(raw)
                except Exception:
                    d["covered_files"] = []
            elif not isinstance(raw, list):
                d["covered_files"] = []
            out.append(d)
        return out

    def get_risk_assessments(self) -> list[dict]:
        cursor = self.conn.cursor()
        cursor.execute("SELECT * FROM risk_assessments ORDER BY risk_score DESC")
        return self._unpack_covered_files(cursor.fetchall())

    def get_judge_results(self) -> list[dict]:
        cursor = self.conn.cursor()
        cursor.execute("SELECT * FROM judge_results ORDER BY item_label")
        return self._unpack_covered_files(cursor.fetchall())

    def get_document_judge_results(self) -> list[dict]:
        cursor = self.conn.cursor()
        cursor.execute("SELECT * FROM document_judge_results ORDER BY item_label")
        return self._unpack_covered_files(cursor.fetchall())

    def get_judge_evaluations(
        self,
        min_confidence: float = 0.70,
        classifications: list[str] | None = None,
        run_type: str | None = None,
        limit: int | None = 200,
        backend: str | None = None,
    ) -> list[dict]:
        """Queries persisted criterion decisions by score, backend, and outcome."""
        if not 0.0 <= min_confidence <= 1.0:
            raise ValueError("min_confidence must be between 0.0 and 1.0")
        clauses = ["confidence >= ?"]
        parameters: list[str | float | int] = [min_confidence]
        if classifications:
            placeholders = ", ".join("?" for _ in classifications)
            clauses.append(f"classification IN ({placeholders})")
            parameters.extend(classifications)
        if run_type:
            clauses.append("run_type = ?")
            parameters.append(run_type)
        if backend:
            clauses.append("backend = ?")
            parameters.append(backend)
        query = (
            "SELECT * FROM judge_evaluations WHERE "
            + " AND ".join(clauses)
            + " ORDER BY confidence DESC, run_type, item_label, check_id"
        )
        if limit is not None and limit > 0:
            query += " LIMIT ?"
            parameters.append(limit)
        cursor = self.conn.cursor()
        cursor.execute(query, parameters)
        rows = [dict(row) for row in cursor.fetchall()]
        for row in rows:
            row["covered_files"] = json.loads(row["covered_files"] or "[]")
        return rows

    def get_run_metadata(self, run_type: str) -> dict | None:
        cursor = self.conn.cursor()
        cursor.execute("SELECT * FROM run_metadata WHERE run_type = ?", (run_type,))
        row = cursor.fetchone()
        return dict(row) if row else None

    def get_assessed_doc_hashes(self, run_type: str) -> dict[str, str]:
        cursor = self.conn.cursor()
        cursor.execute(
            "SELECT file_path, content_hash FROM assessed_doc_hashes WHERE run_type = ?",
            (run_type,),
        )
        return {row["file_path"]: row["content_hash"] for row in cursor.fetchall()}
