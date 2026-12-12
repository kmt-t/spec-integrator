import sqlite3

from spec_integrator.db import DocAuditDB
from spec_integrator.models import JudgeEvaluation, JudgeResult


def test_db_crud():
    db = DocAuditDB(":memory:")
    # Insert Document
    db.insert_document("docs/requires/req.md", "0", "requires", "hash123")
    docs = db.get_all_documents()
    assert len(docs) == 1
    assert docs[0]["file_path"] == "docs/requires/req.md"
    assert docs[0]["tier"] == "0"
    # Insert Section
    db.insert_section(
        "sec:docs/requires/req.md#Intro",
        "docs/requires/req.md",
        "Intro",
        1,
        1,
        10,
        "Body text",
        "shash",
    )
    secs = db.get_all_sections()
    assert len(secs) == 1
    assert secs[0]["heading"] == "Intro"
    # Insert Keyword Reference
    db.insert_keyword_reference(
        "REQ_001",
        "docs/requires/req.md",
        "sec:docs/requires/req.md#Intro",
        "defines",
        1,
    )
    refs = db.get_keyword_references("REQ_001")
    assert len(refs) == 1
    assert refs[0]["relation_type"] == "defines"
    # Insert Link
    db.insert_link("docs/tier1/a.md", 5, "docs/tier2/b.md", "sec", 1)
    invalid = db.get_invalid_links()
    assert len(invalid) == 0
    # Cache
    db.set_cache("hash_key_1", "RULE_01", "target_1", "PASS", "Reason OK")
    cache = db.get_cache("hash_key_1")
    assert cache["status"] == "PASS"
    assert cache["reason"] == "Reason OK"
    db.close()


def test_judge_evaluations_can_be_filtered_by_backend():
    db = DocAuditDB(":memory:")
    jev_result = JudgeResult(
        item_id="doc.md#section",
        item_label="doc.md#section",
        status="WARN",
        summary="Cloud test judgment",
        evaluations=[
            JudgeEvaluation(
                check_id="clarity",
                classification="possible_violation",
                confidence=0.72,
                location="doc.md#section",
                severity="WARNING",
            )
        ],
        covered_files=["doc.md"],
    )
    nimble_result = JudgeResult(
        item_id="doc.md#section",
        item_label="doc.md#section",
        status="WARN",
        summary="Local test judgment",
        evaluations=[
            JudgeEvaluation(
                check_id="clarity",
                classification="possible_violation",
                confidence=0.81,
                location="doc.md#section",
                severity="WARNING",
            )
        ],
        covered_files=["doc.md"],
    )
    db.save_judge_evaluations("llm-single-review", [jev_result], backend="cloud")
    db.save_judge_evaluations("llm-single-review", [nimble_result], backend="local")

    rows = db.get_judge_evaluations(backend="local")

    assert len(rows) == 1
    assert rows[0]["backend"] == "local"
    assert rows[0]["confidence"] == 0.81
    db.close()


def test_term_variance_lookups_are_scoped_to_backend():
    db = DocAuditDB(":memory:")
    db.insert_term_variance_judgment(
        term_a="scheduler",
        term_b="dispatcher",
        file_a="a.md",
        file_b="b.md",
        line_a=1,
        line_b=2,
        is_variance=True,
        confidence=0.8,
        preferred_term="scheduler",
        reason="Cloud result",
        backend="cloud",
    )
    db.insert_term_variance_judgment(
        term_a="scheduler",
        term_b="dispatcher",
        file_a="a.md",
        file_b="b.md",
        line_a=1,
        line_b=2,
        is_variance=True,
        confidence=0.9,
        preferred_term="dispatcher",
        reason="Local result",
        backend="local",
    )

    assert db.is_similarity_judged("scheduler", "dispatcher", backend="cloud")
    assert db.is_similarity_judged("scheduler", "dispatcher", backend="local")
    assert [row["backend"] for row in db.get_high_confidence_variances(backend="local")] == [
        "local"
    ]
    assert [row["backend"] for row in db.get_high_confidence_variances(backend="cloud")] == [
        "cloud"
    ]
    db.close()


def test_clear_all_removes_previous_assessments_and_indexes():
    db = DocAuditDB(":memory:")
    db.replace_risk_assessments(
        [
            {
                "item_id": "risk-1",
                "keyword": "Keyword",
                "file_path": "doc.md",
                "risk_score": 1,
            }
        ],
        backend="test",
    )
    judge_result = JudgeResult(
        item_id="doc.md#section",
        item_label="doc.md#section",
        status="WARN",
        summary="Previous assessment",
        evaluations=[
            JudgeEvaluation(
                check_id="clarity",
                classification="possible_violation",
                confidence=0.8,
                location="doc.md#section",
                severity="WARNING",
            )
        ],
        covered_files=["doc.md"],
    )
    db.replace_judge_results([judge_result], backend="test")
    db.replace_document_judge_results([judge_result], backend="test")
    db.save_judge_evaluations("llm-single-review", [judge_result], backend="test")
    db.insert_term_variance_judgment(
        term_a="scheduler",
        term_b="dispatcher",
        file_a="a.md",
        file_b="b.md",
        line_a=1,
        line_b=2,
        is_variance=True,
        confidence=0.8,
        preferred_term="scheduler",
        reason="Previous assessment",
        backend="test",
    )

    db.clear_all()

    assessment_tables = (
        "risk_assessments",
        "judge_results",
        "document_judge_results",
        "judge_evaluations",
        "term_variance_judgments",
        "run_metadata",
        "assessed_doc_hashes",
    )
    for table in assessment_tables:
        count = db.conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
        assert count == 0, f"{table} still contains a previous result"
    db.close()


def test_legacy_term_variance_rows_migrate_without_losing_backend_history(tmp_path):
    db_path = tmp_path / "legacy.sqlite"
    legacy = sqlite3.connect(db_path)
    legacy.execute("""
        CREATE TABLE term_variance_judgments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            term_a TEXT,
            term_b TEXT,
            file_a TEXT,
            file_b TEXT,
            line_a INTEGER,
            line_b INTEGER,
            is_variance INTEGER,
            confidence REAL,
            preferred_term TEXT,
            reason TEXT,
            judged_at TEXT,
            backend TEXT,
            UNIQUE(term_a, term_b, file_a, file_b)
        )
    """)
    legacy.execute(
        """
        INSERT INTO term_variance_judgments
            (term_a, term_b, file_a, file_b, line_a, line_b, is_variance,
             confidence, preferred_term, reason, judged_at, backend)
        VALUES ('scheduler', 'dispatcher', 'a.md', 'b.md', 1, 2, 1,
                0.8, 'scheduler', 'legacy Cloud row', '2026-01-01T00:00:00+00:00', 'cloud')
        """
    )
    legacy.commit()
    legacy.close()

    db = DocAuditDB(db_path)
    assert db.is_similarity_judged("scheduler", "dispatcher", backend="cloud")
    assert not db.is_similarity_judged("scheduler", "dispatcher", backend="local")
    db.insert_term_variance_judgment(
        term_a="scheduler",
        term_b="dispatcher",
        file_a="a.md",
        file_b="b.md",
        line_a=1,
        line_b=2,
        is_variance=False,
        confidence=0.6,
        preferred_term="scheduler",
        reason="Local row",
        backend="local",
    )
    assert db.is_similarity_judged("scheduler", "dispatcher", backend="cloud")
    assert db.is_similarity_judged("scheduler", "dispatcher", backend="local")
    assert {row["backend"] for row in db.get_all_term_variance_judgments()} == {
        "cloud",
        "local",
    }
    db.close()


def test_legacy_tables_migrate_reason_columns_non_destructively(tmp_path):
    db_path = tmp_path / "legacy_no_reason.sqlite"
    legacy = sqlite3.connect(db_path)
    legacy.execute("""
        CREATE TABLE risk_assessments (
            item_id TEXT PRIMARY KEY,
            keyword TEXT,
            file_path TEXT,
            tier TEXT,
            complexity_score INTEGER,
            risk_score INTEGER,
            line INTEGER,
            covered_files TEXT,
            summary TEXT,
            generated_at TEXT
        )
    """)
    legacy.execute("""
        CREATE TABLE judge_results (
            item_id TEXT PRIMARY KEY,
            item_label TEXT,
            status TEXT,
            summary TEXT,
            covered_files TEXT,
            generated_at TEXT
        )
    """)
    legacy.execute("""
        CREATE TABLE document_judge_results (
            item_id TEXT PRIMARY KEY,
            item_label TEXT,
            status TEXT,
            summary TEXT,
            covered_files TEXT,
            generated_at TEXT
        )
    """)
    legacy.execute("""
        CREATE TABLE judge_evaluations (
            run_type TEXT NOT NULL,
            item_id TEXT NOT NULL,
            item_label TEXT NOT NULL,
            check_id TEXT NOT NULL,
            location TEXT NOT NULL,
            classification TEXT NOT NULL,
            severity TEXT,
            confidence REAL NOT NULL,
            covered_files TEXT NOT NULL,
            generated_at TEXT NOT NULL,
            backend TEXT NOT NULL,
            PRIMARY KEY (run_type, item_id, check_id, location, backend)
        )
    """)
    legacy.execute(
        "INSERT INTO risk_assessments VALUES ('r1', 'KW', 'doc.md', '1', 2, 2, 1, '[]', 'legacy', '2026-01-01')"
    )
    legacy.execute(
        "INSERT INTO judge_results VALUES ('j1', 'KW', 'PASS', 'legacy', '[]', '2026-01-01')"
    )
    legacy.execute(
        "INSERT INTO document_judge_results VALUES ('d1', 'doc.md', 'PASS', 'legacy', '[]', '2026-01-01')"
    )
    legacy.execute(
        "INSERT INTO judge_evaluations VALUES ('llm-single-review', 'd1', 'doc.md', 'clarity', 'doc.md#s1', 'no_violation', NULL, 0.9, '[]', '2026-01-01', 'local')"
    )
    legacy.commit()
    legacy.close()

    db = DocAuditDB(db_path)
    assert db.get_risk_assessments()[0]["reason"] == ""
    assert db.get_judge_results()[0]["reason"] == ""
    assert db.get_document_judge_results()[0]["reason"] == ""
    assert db.get_judge_evaluations(min_confidence=0.0)[0]["reason"] == ""
    db.close()


def test_reason_round_trips_for_empty_and_populated_backends():
    db = DocAuditDB(":memory:")
    db.replace_risk_assessments(
        [
            {
                "item_id": "risk-1",
                "keyword": "KW1",
                "file_path": "doc.md",
                "risk_score": 4,
                "reason": "High coupling across tiers",
            }
        ],
        backend="strata",
    )
    local_result = JudgeResult(
        item_id="doc.md#s1",
        item_label="doc.md#s1",
        status="PASS",
        summary="Local summary",
        evaluations=[
            JudgeEvaluation(
                check_id="clarity",
                classification="no_violation",
                confidence=0.9,
                location="doc.md#s1",
                reason="",
            )
        ],
        covered_files=["doc.md"],
        reason="",
    )
    strata_result = JudgeResult(
        item_id="doc.md#s1",
        item_label="doc.md#s1",
        status="WARN",
        summary="Strata summary",
        evaluations=[
            JudgeEvaluation(
                check_id="clarity",
                classification="possible_violation",
                confidence=0.88,
                location="doc.md#s1",
                severity="WARNING",
                reason="Section omits error return contract",
            )
        ],
        covered_files=["doc.md"],
        reason="Section omits error return contract",
    )
    db.replace_judge_results([strata_result], backend="strata")
    db.replace_document_judge_results([strata_result], backend="strata")
    db.save_judge_evaluations("llm-single-review", [local_result], backend="local")
    db.save_judge_evaluations("llm-single-review", [strata_result], backend="strata")

    assert db.get_risk_assessments()[0]["reason"] == "High coupling across tiers"
    assert db.get_judge_results()[0]["reason"] == "Section omits error return contract"
    assert db.get_document_judge_results()[0]["reason"] == "Section omits error return contract"
    assert db.get_judge_evaluations(min_confidence=0.0, backend="local")[0]["reason"] == ""
    assert (
        db.get_judge_evaluations(min_confidence=0.0, backend="strata")[0]["reason"]
        == "Section omits error return contract"
    )
    db.close()
