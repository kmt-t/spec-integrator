"""Source application service."""

from pathlib import Path

from spec_integrator.config import Config
from spec_integrator.source.analyzer import SourceAnalyzer
from spec_integrator.source.models import SourceVerificationResult


class SourceService:
    """Discovers source groups and runs static source checks."""

    def __init__(self, config: Config):
        self.config = config
        self.analyzer = SourceAnalyzer(config)

    def check(
        self,
        group: str | None = None,
        file_paths: list[str | Path] | None = None,
    ) -> list[SourceVerificationResult]:
        results: list[SourceVerificationResult] = []
        for group_name in self.analyzer.resolve_group_names(group):
            files = self.analyzer.collect_files_for_group(group_name, file_paths)
            results.append(self.analyzer.verify_group(group_name, files))
        return results


__all__ = ["SourceService"]
