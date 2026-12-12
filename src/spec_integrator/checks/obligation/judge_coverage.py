from __future__ import annotations

from typing import TYPE_CHECKING

from spec_integrator.gates.base import GateCheck, GateContext
from spec_integrator.models import VerificationIssue

if TYPE_CHECKING:
    from spec_integrator.models import ParsedDocument, ParsedSection


class JudgeCoverageCheck(GateCheck):
    """意味監査結果の検証: 未実施・未固定・漏れは警告し、記録済み FAIL はエラーにする。"""

    rule_code = "OBLIG-JUDGE-MISSING"
    name = "意味監査結果の欠落・未固定・漏れ・不合格"
    gate = "Obligation"
    severity = "ERROR"
    description = "セマンティック監査の未実施・未固定・対象漏れを警告し、記録済み FAIL をエラーとして検出する。"

    def is_enabled(self, ctx: GateContext) -> bool:
        return ctx.config.obligation.enabled and ctx.config.obligation.require_judge

    def check(self, ctx: GateContext) -> list[VerificationIssue]:
        issues: list[VerificationIssue] = []
        db = ctx.db
        if db is None:
            return issues

        llm_tag = ctx.config.llm_judge.tag
        tagged = [d for d in ctx.documents if llm_tag in d.all_tags]
        if not tagged:
            return []

        entries = db.get_judge_results()
        hashes = db.get_assessed_doc_hashes("judge")
        summary = ctx.extra.get("summary")

        if not entries:
            if summary is not None:
                summary.judge_missing.extend(d.file_path for d in tagged)
            issues.append(
                VerificationIssue(
                    gate=self.gate,
                    severity="WARNING",
                    file_path=str(ctx.config.get_db_path()),
                    line=1,
                    rule_code="OBLIG-JUDGE-MISSING",
                    message=(
                        f"{len(tagged)} document(s) carry '{llm_tag}' but the database contains "
                        "no LLM judge verdict. Run 'spec-integrator llm-judge' to audit the "
                        "semantic consistency of these specifications."
                    ),
                )
            )
            return issues

        if not hashes:
            issues.append(
                VerificationIssue(
                    gate=self.gate,
                    severity="WARNING",
                    file_path=str(ctx.config.get_db_path()),
                    line=1,
                    rule_code="OBLIG-JUDGE-UNANCHORED",
                    message=(
                        "The LLM judge verdict records no document hashes, so there is no way "
                        "to tell which version of the specification it audited. Re-run "
                        "'spec-integrator llm-judge' to produce an anchored verdict."
                    ),
                )
            )
            return issues

        for doc in tagged:
            rec = hashes.get(doc.file_path)
            if rec is not None and rec != doc.content_hash:
                issues.append(
                    VerificationIssue(
                        gate=self.gate,
                        severity="WARNING",
                        file_path=doc.file_path,
                        line=1,
                        rule_code="OBLIG-JUDGE-STALE",
                        message=(
                            f"Document declares '{llm_tag}' but has changed since the LLM judge "
                            "audited it. The stored verdict describes an earlier version of this text — "
                            "re-run 'spec-integrator llm-judge'."
                        ),
                    )
                )

        covered: set[str] = set()
        for e in entries:
            covered.update(e.get("covered_files", []) or [])

        for doc in tagged:
            if doc.file_path not in covered:
                if summary is not None:
                    summary.judge_missing.append(doc.file_path)
                issues.append(
                    VerificationIssue(
                        gate=self.gate,
                        severity="WARNING",
                        file_path=doc.file_path,
                        line=1,
                        rule_code="OBLIG-JUDGE-SKIPPED",
                        message=(
                            f"Document declares '{llm_tag}' but does not appear in the LLM judge verdict. "
                            "Raise --max-keyword-groups so the audit actually covers it."
                        ),
                    )
                )

        failed_by_file = self._collect_current_failures(ctx, entries, hashes)
        for doc in tagged:
            if doc.file_path not in covered:
                continue
            failed_kws = failed_by_file.get(doc.file_path)
            if not failed_kws:
                continue
            for kw in sorted(failed_kws & set(doc.all_keywords)):
                issues.append(
                    VerificationIssue(
                        gate=self.gate,
                        severity=self.severity,
                        file_path=doc.file_path,
                        line=1,
                        rule_code="OBLIG-JUDGE-FAILED",
                        message=(
                            f"LLM semantic audit reported FAIL for '{{{kw}}}', which this document "
                            "cites, in the stored judge verdict."
                        ),
                    )
                )

        return issues

    def _collect_current_failures(
        self,
        ctx: GateContext,
        entries: list[dict],
        hashes: dict[str, str],
    ) -> dict[str, set[str]]:
        sections_by_id, canonical_defs = self._index_sections(ctx)
        doc_map = ctx.doc_map
        failed_by_file: dict[str, set[str]] = {}

        for entry in entries:
            if entry.get("status") != "FAIL":
                continue
            label = str(entry.get("item_label", ""))
            if not (label.startswith("{") and "}" in label):
                continue
            kw = label[1 : label.index("}")]
            entry_covered = entry.get("covered_files") or []
            if not entry_covered:
                continue
            if self._is_entry_stale(entry_covered, doc_map, hashes):
                continue
            item_id = str(entry.get("item_id", ""))
            if item_id.startswith("linkpair:") and not self._linkpair_exists(
                item_id, sections_by_id, canonical_defs
            ):
                continue
            for file_path in entry_covered:
                failed_by_file.setdefault(file_path, set()).add(kw)

        return failed_by_file

    @staticmethod
    def _index_sections(
        ctx: GateContext,
    ) -> tuple[dict[str, list[tuple[ParsedDocument, ParsedSection]]], dict[str, set[str]]]:
        sections_by_id: dict[str, list[tuple[ParsedDocument, ParsedSection]]] = {}
        canonical_defs: dict[str, set[str]] = {}
        for doc in ctx.documents:
            for sec in doc.sections:
                sections_by_id.setdefault(sec.section_id, []).append((doc, sec))
                for kw in sec.canonical_definition_keywords:
                    if ctx.config.is_keyword_definition(
                        kw, doc.file_path, sec.canonical_definition_keywords
                    ):
                        canonical_defs.setdefault(kw, set()).add(sec.section_id)
        return sections_by_id, canonical_defs

    @staticmethod
    def _is_entry_stale(
        entry_covered: list[str],
        doc_map: dict[str, ParsedDocument],
        hashes: dict[str, str],
    ) -> bool:
        for file_path in entry_covered:
            doc = doc_map.get(file_path)
            if doc is None:
                return True
            recorded = hashes.get(file_path)
            if recorded is not None and recorded != doc.content_hash:
                return True
        return False

    @staticmethod
    def _linkpair_exists(
        item_id: str,
        sections_by_id: dict[str, list[tuple[ParsedDocument, ParsedSection]]],
        canonical_defs: dict[str, set[str]],
    ) -> bool:
        pair_body = item_id[len("linkpair:") :]
        kw, sep_kw, edge = pair_body.partition(":")
        if not sep_kw or not kw:
            return False
        if "->sec:" in edge:
            def_id, _, ref_tail = edge.partition("->sec:")
            ref_id = f"sec:{ref_tail}"
        elif "->" in edge:
            def_id, ref_id = edge.split("->", 1)
        else:
            return False

        def_set = canonical_defs.get(kw, set())
        if def_id == "missing-definition":
            if def_set:
                return False
        elif def_id not in def_set:
            return False

        ref_matches = sections_by_id.get(ref_id, [])
        return any(
            kw in sec.reference_keywords and sec.section_id not in def_set
            for _doc, sec in ref_matches
        )

