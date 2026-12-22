from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from spec_integrator.config import Config

from spec_integrator.source.cpp_rules import CppRuleAnalyzer
from spec_integrator.source.discovery import SourceDiscovery
from spec_integrator.source.models import SourceIssue, SourceVerificationResult
from spec_integrator.source.python_rules import PythonRuleAnalyzer


class SourceAnalyzer:
    """Analyzes source files according to rules and group configuration."""

    def __init__(self, config: Config):
        self.config = config
        self.root_dir = config.config_dir
        self.discovery = SourceDiscovery(config)
        self.python_rules = PythonRuleAnalyzer(config)
        self.cpp_rules = CppRuleAnalyzer(self.root_dir)

    def resolve_group_names(self, group_filter: str | None = None) -> list[str]:
        return self.discovery.resolve_group_names(group_filter)

    def collect_files_for_group(
        self,
        group_name: str,
        explicit_files: list[str | Path] | None = None,
    ) -> list[Path]:
        return self.discovery.collect_files(group_name, explicit_files)

    def verify_group(
        self,
        group_name: str,
        files: list[Path],
    ) -> SourceVerificationResult:
        group_cfg = self.config.source_verification.groups.get(group_name)
        result = SourceVerificationResult(group=group_name, files_evaluated=len(files))
        if not group_cfg or not files:
            return result

        for check_rule in group_cfg.checks:
            if not check_rule.enabled:
                continue

            cid = check_rule.id
            if cid == "gate_checks":
                for f in files:
                    result.issues.extend(
                        self._check_gate_rules(
                            f,
                            check_rule.rules,
                            group_name,
                            rtti_exclude_paths=check_rule.rtti_exclude_paths,
                            raise_exclude_paths=check_rule.raise_exclude_paths,
                            test_backdoor_exclude_paths=check_rule.test_backdoor_exclude_paths,
                            forbidden_product_symbols=check_rule.forbidden_product_symbols,
                            non_none_union_exclude_paths=check_rule.non_none_union_exclude_paths,
                            string_member_exclude_paths=check_rule.string_member_exclude_paths,
                            object_type_exclude_paths=check_rule.object_type_exclude_paths,
                            none_default_fill_exclude_paths=check_rule.none_default_fill_exclude_paths,
                        )
                    )
            elif cid == "cpp_rules":
                for f in files:
                    result.issues.extend(
                        self.cpp_rules.check_cpp_rules(f, check_rule.rules, group_name)
                    )

        return result

    def _check_gate_rules(
        self,
        file_path: Path,
        rules: list[str],
        group_name: str,
        rtti_exclude_paths: list[str] | None = None,
        raise_exclude_paths: list[str] | None = None,
        test_backdoor_exclude_paths: list[str] | None = None,
        forbidden_product_symbols: list[str] | None = None,
        non_none_union_exclude_paths: list[str] | None = None,
        string_member_exclude_paths: list[str] | None = None,
        object_type_exclude_paths: list[str] | None = None,
        none_default_fill_exclude_paths: list[str] | None = None,
    ) -> list[SourceIssue]:
        issues: list[SourceIssue] = []
        try:
            content = file_path.read_text(encoding="utf-8", errors="replace")
        except Exception as error:
            return [
                SourceIssue(
                    file_path=str(file_path.relative_to(self.root_dir)),
                    line=1,
                    rule="SABOTAGE-READ-ERROR",
                    severity="ERROR",
                    message=f"Failed to read file: {error}",
                    group=group_name,
                )
            ]

        rel_path = (
            str(file_path.relative_to(self.root_dir)).replace("\\", "/")
            if file_path.is_relative_to(self.root_dir)
            else str(file_path)
        )
        if file_path.suffix.lower() == ".py":
            issues.extend(
                self.python_rules._check_python_rules(
                    file_path=file_path,
                    content=content,
                    rel_path=rel_path,
                    rules=rules,
                    group_name=group_name,
                    rtti_exclude_paths=rtti_exclude_paths or [],
                    raise_exclude_paths=raise_exclude_paths or [],
                    test_backdoor_exclude_paths=test_backdoor_exclude_paths or [],
                    forbidden_product_symbols=forbidden_product_symbols or [],
                    non_none_union_exclude_paths=non_none_union_exclude_paths or [],
                    string_member_exclude_paths=string_member_exclude_paths or [],
                    object_type_exclude_paths=object_type_exclude_paths,
                    none_default_fill_exclude_paths=none_default_fill_exclude_paths,
                )
            )
        else:
            issues.extend(
                self.cpp_rules.check_gate_rules(file_path, content, rel_path, rules, group_name)
            )
        return issues
