from pathlib import Path

from spec_integrator.config import Config, SourceGroupConfig, SourceVerificationConfig
from spec_integrator.source.discovery import SourceDiscovery
from spec_integrator.source.execution import _pysim_failure_details


def test_pysim_failure_details_include_failed_test_output() -> None:
    stdout = "\n".join(
        (
            "  [FAIL] Scheduler (test_scheduler.py) 12.34 ms",
            "--- STDOUT ---",
            "E AssertionError: ready queue changed unexpectedly",
            "--- STDERR ---",
            "  [PASS] Containers (test_containers.py) 2.00 ms",
            " Unit Test Summary: 29/30 Passed, 1 Failed",
            "=" * 84,
        )
    )

    details = _pysim_failure_details(stdout, "")

    assert "[FAIL] Scheduler" in details
    assert "AssertionError: ready queue changed unexpectedly" in details
    assert "Unit Test Summary: 29/30 Passed, 1 Failed" in details
    assert "[PASS] Containers" not in details


def test_pysim_failure_details_fall_back_to_stderr() -> None:
    details = _pysim_failure_details("", "RuntimeError: runner failed")

    assert details == "RuntimeError: runner failed"


def test_source_discovery_excludes_configured_paths(tmp_path: Path) -> None:
    (tmp_path / "src/allocator").mkdir(parents=True)
    kept = tmp_path / "src/allocator/heap.c"
    excluded = tmp_path / "src/allocator/malloc.c"
    kept.write_text("int ok(void) { return 0; }\n", encoding="utf-8")
    excluded.write_text("int vendored(void) { return 1; }\n", encoding="utf-8")
    config = Config(
        config_dir=tmp_path,
        source_verification=SourceVerificationConfig(
            groups={
                "cpp": SourceGroupConfig(
                    include_dirs=["src"],
                    exclude_paths=["src/allocator/malloc.c"],
                    extensions=[".c"],
                )
            }
        ),
    )

    files = SourceDiscovery(config).collect_files("cpp")

    assert files == [kept.resolve()]
