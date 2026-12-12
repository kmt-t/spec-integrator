from spec_integrator.config import Config
from spec_integrator.graph import DocGraphBuilder
from spec_integrator.models import FormalModelResult, VerificationIssue, WITFileResult
from spec_integrator.parser import MarkdownParser
from spec_integrator.reporter import Reporter


def test_reporter(tmp_path):
    docs_dir = tmp_path / "docs"
    docs_dir.mkdir()
    f1 = docs_dir / "req.md"
    f1.write_text("# Requirements\n## Feature {REQ_01}", encoding="utf-8")
    cfg = Config()
    parser = MarkdownParser(cfg)
    doc = parser.parse_file(f1, docs_dir)
    builder = DocGraphBuilder(cfg)
    graph = builder.build([doc], docs_dir)
    issues = [
        VerificationIssue(
            gate="Format",
            severity="ERROR",
            file_path="req.md",
            line=2,
            rule_code="FMT-01",
            message="Test issue",
        )
    ]
    formal_res = [
        FormalModelResult(
            component="tier1_core",
            model_file="formal/m.py",
            status="PASS",
            details="OK",
        )
    ]
    wit_res = [
        WITFileResult(
            component="tier1_interface",
            wit_file="wit/api.wit",
            status="PASS",
            details="Valid WIT",
        )
    ]
    out_md = tmp_path / "report.md"
    reporter = Reporter(cfg)
    report_text = reporter.generate_markdown_report(
        [doc], graph, issues, formal_res, wit_res, out_md
    )
    assert out_md.exists()
    assert "Spec Verification Report" in report_text
    assert "FMT-01" in report_text
    assert "Formal Verification Results" in report_text
    assert "WIT Interface Verification Results" in report_text


def test_report_records_the_gate_revision(tmp_path):
    """A verdict is only meaningful if the checker that produced it is identified."""
    from spec_integrator.graph import Graph

    out = tmp_path / "report.md"
    content = Reporter(Config()).generate_markdown_report([], Graph(), [], [], [], out)
    assert "**Gate runner**:" in content
    assert "spec-integrator @" in content


def test_reporter_renders_reason_columns_in_llm_tables(tmp_path):
    from spec_integrator.db import DocAuditDB
    from spec_integrator.graph import Graph
    from spec_integrator.models import JudgeResult

    db = DocAuditDB(":memory:")
    db.replace_risk_assessments(
        [
            {
                "item_id": "risk-local",
                "keyword": "REQ_LOCAL",
                "file_path": "req.md",
                "tier": "0",
                "complexity_score": 3,
                "risk_score": 2,
                "summary": "Local score",
                "reason": "",
            },
            {
                "item_id": "risk-strata",
                "keyword": "REQ_STRATA",
                "file_path": "req.md",
                "tier": "0",
                "complexity_score": 4,
                "risk_score": 4,
                "summary": "Strata score",
                "reason": "Cross-tier invariant coupling",
            },
        ],
        backend="strata",
    )
    db.replace_judge_results(
        [
            JudgeResult(
                item_id="pair-1",
                item_label="REQ_STRATA: a -> b",
                status="WARN",
                summary="Link pair warning",
                covered_files=["a.md", "b.md"],
                reason="Missing bound check in reference",
            )
        ],
        backend="strata",
    )
    db.replace_document_judge_results(
        [
            JudgeResult(
                item_id="doc.md",
                item_label="doc.md",
                status="PASS",
                summary="Doc clean",
                covered_files=["doc.md"],
                reason="",
            )
        ],
        backend="local",
    )

    out = tmp_path / "report_with_reasons.md"
    content = Reporter(Config()).generate_markdown_report([], Graph(), [], [], [], out, db=db)
    assert "| Keyword | File | Tier | Complexity | Risk | Summary | Reason |" in content
    assert "| Keyword | Status | Summary | Reason |" in content
    assert "| Document | Status | Summary | Reason |" in content
    assert "Cross-tier invariant coupling" in content
    assert "Missing bound check in reference" in content
    assert "| `{REQ_LOCAL}` | `req.md` | 0 | 3/5 | 2/5 | Local score |  |" in content
    assert "| `doc.md` | 🟢 PASS | Doc clean |  |" in content
    db.close()
