from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from spec_integrator.config import Config, LLMBackendConfig, LLMCheckRule
from spec_integrator.judge.checksheet import Checksheet, submit_checksheet
from spec_integrator.judge.llm_backend import call_ollama_embeddings
from spec_integrator.judge.unified_reviewer import UnifiedReviewEngine
from spec_integrator.models import ParsedDocument, ParsedSection


def test_checksheet_uses_system_one_decisions_api(monkeypatch):
    config = Config()
    config.llm_judge.backends["cloud"] = LLMBackendConfig(
        api_key_env="TEST_OPENROUTER_KEY",
        endpoint="https://openrouter.ai/api/alpha/decisions",
        model="perplexity/pplx-decider-v1.3:free",
    )
    monkeypatch.setenv("TEST_OPENROUTER_KEY", "test-key")
    sheet = Checksheet(
        name="example",
        state={"text": "sample"},
        questions={
            "result": {
                "type": "choice",
                "instructions": "Classify the text.",
                "criteria": {"pass": "Acceptable", "fail": "Defective"},
            }
        },
    )
    response = Mock(status_code=200)
    response.json.return_value = {"answers": {"result": {"type": "choice", "choice": "pass"}}}

    with patch("spec_integrator.judge.llm_backend.requests.post", return_value=response) as post:
        result = submit_checksheet(config, sheet)

    assert result == response.json.return_value
    assert post.call_args.args == ("https://openrouter.ai/api/alpha/decisions",)
    assert post.call_args.kwargs["json"] == {
        "model": "perplexity/pplx-decider-v1.3:free",
        "state": sheet.state,
        "questions": sheet.questions,
    }
    assert post.call_args.kwargs["headers"]["Authorization"] == "Bearer test-key"


def test_nimble_uses_host_system_one_without_api_key():
    config = Config()
    config.llm_judge.backends["local"] = LLMBackendConfig(
        endpoint="http://localhost:11434/v1/systemone",
        model="nimble-v3:9b-q4_K_M",
        requires_api_key=False,
    )
    sheet = Checksheet(
        name="example",
        state={"text": "sample"},
        questions={
            "result": {
                "type": "choice",
                "instructions": "Classify the text.",
                "criteria": {"pass": "Acceptable", "fail": "Defective"},
            }
        },
    )
    response = Mock(status_code=200)
    response.json.return_value = {
        "answers": {"result": {"type": "choice", "choice": "pass", "confidence": 0.8}}
    }

    with patch("spec_integrator.judge.llm_backend.requests.post", return_value=response) as post:
        result = submit_checksheet(config, sheet, backend="local")

    assert result == response.json.return_value
    assert post.call_args.args == ("http://localhost:11434/v1/systemone",)
    assert post.call_args.kwargs["json"] == {
        "model": "nimble-v3:9b-q4_K_M",
        "state": sheet.state,
        "questions": sheet.questions,
    }
    assert "Authorization" not in post.call_args.kwargs["headers"]


def test_embeddings_use_ollama_batches():
    config = Config()
    config.embeddings.endpoint = "http://localhost:11434/"
    client = Mock()
    client.__enter__ = Mock(return_value=client)
    client.__exit__ = Mock(return_value=False)
    client.embed.side_effect = [
        SimpleNamespace(embeddings=[[1.0, 0.0], [0.0, 1.0]]),
        SimpleNamespace(embeddings=[[0.5, 0.5]]),
    ]

    with patch(
        "spec_integrator.judge.llm_backend.ollama.Client", return_value=client
    ) as client_type:
        vectors = call_ollama_embeddings(config, ["a", "b", "c"], "qwen3-embedding", 2)

    assert vectors == [[1.0, 0.0], [0.0, 1.0], [0.5, 0.5]]
    client_type.assert_called_once_with(host="http://localhost:11434/", timeout=60)
    assert client.embed.call_count == 2
    assert client.embed.call_args_list[0].kwargs == {
        "model": "qwen3-embedding",
        "input": ["a", "b"],
    }
    assert client.embed.call_args_list[1].kwargs == {
        "model": "qwen3-embedding",
        "input": ["c"],
    }


def test_embeddings_connection_failure_retries_and_preserves_runtime_error():
    config = Config()
    client = Mock()
    client.__enter__ = Mock(return_value=client)
    client.__exit__ = Mock(return_value=False)
    client.embed.side_effect = ConnectionError("connection refused")

    with (
        patch("spec_integrator.judge.llm_backend.ollama.Client", return_value=client),
        patch("spec_integrator.judge.llm_backend.time.sleep") as sleep,
        pytest.raises(
            RuntimeError, match="Failed to fetch Ollama embeddings after 3 attempts"
        ) as error,
    ):
        call_ollama_embeddings(config, ["a"], "qwen3-embedding")

    assert client.embed.call_count == 3
    assert sleep.call_count == 2
    assert "connection refused" in str(error.value)


def test_embeddings_reject_response_with_wrong_vector_count():
    config = Config()
    client = Mock()
    client.__enter__ = Mock(return_value=client)
    client.__exit__ = Mock(return_value=False)
    client.embed.return_value = SimpleNamespace(embeddings=[[1.0, 0.0]])

    with (
        patch("spec_integrator.judge.llm_backend.ollama.Client", return_value=client),
        patch("spec_integrator.judge.llm_backend.time.sleep"),
        pytest.raises(RuntimeError, match="Failed to fetch Ollama embeddings after 3 attempts"),
    ):
        call_ollama_embeddings(config, ["a", "b"], "qwen3-embedding")

    assert client.embed.call_count == 3


def test_review_maps_checksheet_decision_to_failure():
    config = Config()
    config.llm_judge.checks = [
        LLMCheckRule(
            id="visible_defect", name="Visible defect", mode=["single"], prompt="Check it."
        )
    ]
    section = ParsedSection(
        section_id="sec:sample.md#Meaning",
        file_path="sample.md",
        heading="Meaning",
        level=2,
        line_start=2,
        line_end=3,
        body_text="A visible defect.",
    )
    doc = ParsedDocument(
        file_path="sample.md",
        full_path=None,
        tier=1,
        component="sample",
        content="## Meaning\nA visible defect.",
        content_hash="sample-hash",
        sections=[section],
    )
    answer = {
        "answers": {
            "visible_defect": {
                "type": "choice",
                "choice": "confirmed_violation",
                "confidence": 0.9,
            }
        }
    }

    with patch("spec_integrator.judge.checksheet.call_system_one", return_value=answer) as call:
        result = UnifiedReviewEngine(config).review_single_document(doc, backend="cloud")

    assert result.status == "FAIL"
    assert result.evaluations[0].classification == "confirmed_violation"
    assert result.issues[0]["check_id"] == "visible_defect"
    assert "visible_defect" in call.call_args.args[2]


def test_review_low_confidence_confirmation_is_warning_not_failure():
    config = Config()
    config.llm_judge.checks = [
        LLMCheckRule(
            id="uncertain_defect",
            name="Uncertain defect",
            mode=["single"],
            severity="ERROR",
            prompt="Check it.",
        )
    ]
    section = ParsedSection(
        section_id="sec:sample.md#Meaning",
        file_path="sample.md",
        heading="Meaning",
        level=2,
        line_start=2,
        line_end=3,
        body_text="A possible defect.",
    )
    doc = ParsedDocument(
        file_path="sample.md",
        full_path=None,
        tier=1,
        component="sample",
        content="## Meaning\nA possible defect.",
        content_hash="sample-hash",
        sections=[section],
    )
    answer = {
        "answers": {
            "uncertain_defect": {
                "type": "choice",
                "choice": "confirmed_violation",
                "confidence": 0.64,
            }
        }
    }

    with patch("spec_integrator.judge.checksheet.call_system_one", return_value=answer):
        result = UnifiedReviewEngine(config).review_single_document(doc, backend="cloud")

    assert result.status == "WARN"
    assert result.evaluations[0].classification == "confirmed_violation"
    assert result.evaluations[0].severity == "WARNING"


def test_nimble_review_labels_backend_score():
    config = Config()
    config.llm_judge.backends["local"] = LLMBackendConfig(
        endpoint="http://localhost:11434/v1/systemone",
        model="nimble-v3:9b-q4_K_M",
        requires_api_key=False,
    )
    config.llm_judge.checks = [
        LLMCheckRule(id="visible_defect", name="Visible defect", mode=["single"])
    ]
    section = ParsedSection(
        section_id="sec:sample.md#Meaning",
        file_path="sample.md",
        heading="Meaning",
        level=2,
        line_start=2,
        line_end=3,
        body_text="A visible defect.",
    )
    doc = ParsedDocument(
        file_path="sample.md",
        full_path=None,
        tier=1,
        component="sample",
        content="## Meaning\nA visible defect.",
        content_hash="sample-hash",
        sections=[section],
    )
    answer = {
        "answers": {
            "visible_defect": {
                "type": "choice",
                "choice": "possible_violation",
                "confidence": 0.82,
            }
        }
    }

    with patch("spec_integrator.judge.checksheet.call_system_one", return_value=answer) as call:
        result = UnifiedReviewEngine(config).review_single_document(doc, backend="local")

    assert result.status == "WARN"
    assert "Local classified" in result.issues[0]["description"]
    assert "backend score 82%" in result.issues[0]["description"]
    assert "Cloud" not in result.issues[0]["description"]
    assert call.call_args.args[4] == "local"


def test_nimble_review_evidence_budget_fits_configured_context_window():
    config = Config()
    config.llm_judge.backends["local"] = LLMBackendConfig(
        endpoint="http://localhost:11434/v1/systemone",
        model="nimble-v3:9b-q4_K_M",
        requires_api_key=False,
        context_window_tokens=8192,
    )
    reviewer = UnifiedReviewEngine(config)

    assert reviewer._section_content_budget("local", 1) == 3000
    assert reviewer._section_content_budget("local", 2) == 1500
    assert reviewer._section_content_budget("cloud", 1) is None
    assert reviewer._checks_per_request("local", 5) == 2
    assert reviewer._checks_per_request("cloud", 5) == 5
    limited = reviewer._budgeted("evidence " * 1000, 3000)
    assert len(limited) > 3000
    assert "[TRUNCATED:" in limited

    config.llm_judge.section_char_budget = 0
    config.llm_judge.backends["local"].context_window_tokens = 16384
    assert reviewer._section_content_budget("local", 1) == 6000
    assert reviewer._checks_per_request("local", 5) == 5


def test_nimble_review_splits_checks_into_context_bounded_requests():
    config = Config()
    config.llm_judge.backends["local"] = LLMBackendConfig(
        endpoint="http://localhost:11434/v1/systemone",
        model="nimble-v3:9b-q4_K_M",
        requires_api_key=False,
        context_window_tokens=8192,
    )
    config.llm_judge.checks = [
        LLMCheckRule(id=f"check_{index}", name=f"Check {index}", mode=["single"])
        for index in range(5)
    ]
    section = ParsedSection(
        section_id="sec:sample.md#Meaning",
        file_path="sample.md",
        heading="Meaning",
        level=2,
        line_start=2,
        line_end=3,
        body_text="Evidence is present.",
    )
    document = ParsedDocument(
        file_path="sample.md",
        full_path=None,
        tier=1,
        component="sample",
        content="## Meaning\nEvidence is present.",
        content_hash="sample-hash",
        sections=[section],
    )
    reviewer = UnifiedReviewEngine(config)
    no_issue = {"type": "choice", "choice": "no_issue", "confidence": 0.9}
    responses = [
        {"answers": {"check_0": no_issue, "check_1": no_issue}},
        {"answers": {"check_2": no_issue, "check_3": no_issue}},
        {"answers": {"check_4": no_issue}},
    ]

    with patch.object(reviewer, "_submit_checksheet", side_effect=responses) as submit:
        result = reviewer.review_single_document(document, backend="local")

    assert result.status == "PASS"
    assert len(result.evaluations) == 5
    submitted_questions = [list(call.args[0].questions) for call in submit.call_args_list]
    assert [len(batch) for batch in submitted_questions] == [2, 2, 1]
    assert [check_id for batch in submitted_questions for check_id in batch] == [
        f"check_{index}" for index in range(5)
    ]


def test_system_one_review_sets_empty_reason():
    config = Config()
    config.llm_judge.checks = [
        LLMCheckRule(id="visible_defect", name="Visible defect", mode=["single"])
    ]
    section = ParsedSection(
        section_id="sec:sample.md#Meaning",
        file_path="sample.md",
        heading="Meaning",
        level=2,
        line_start=2,
        line_end=3,
        body_text="A visible defect.",
    )
    doc = ParsedDocument(
        file_path="sample.md",
        full_path=None,
        tier=1,
        component="sample",
        content="## Meaning\nA visible defect.",
        content_hash="sample-hash",
        sections=[section],
    )
    answer = {
        "answers": {
            "visible_defect": {
                "type": "choice",
                "choice": "possible_violation",
                "confidence": 0.8,
            }
        }
    }

    with patch("spec_integrator.judge.checksheet.call_system_one", return_value=answer):
        result = UnifiedReviewEngine(config).review_single_document(doc, backend="cloud")

    assert result.reason == ""
    assert result.evaluations[0].reason == ""
    assert result.issues[0]["reason"] == ""


def test_openai_chat_submit_checksheet_parses_choice_and_score():
    config = Config()
    config.llm_judge.backends["strata"] = LLMBackendConfig(
        protocol="openai_chat",
        endpoint="http://127.0.0.1:8080/v1/chat/completions",
        model="Strata/Qwen4-35B-A3B",
        requires_api_key=False,
        context_window_tokens=131072,
        extra_body={"chat_template_kwargs": {"enable_thinking": False}},
    )
    sheet = Checksheet(
        name="mixed",
        state={"text": "sample"},
        questions={
            "q_choice": {
                "type": "choice",
                "instructions": "Classify",
                "criteria": {"no_issue": "OK", "possible_violation": "Maybe"},
            },
            "q_score": {
                "type": "score",
                "instructions": "Rate",
                "criteria": ["0", "1", "2", "3", "4"],
            },
        },
    )
    response = Mock(status_code=200)
    response.json.return_value = {
        "choices": [
            {
                "message": {
                    "content": (
                        "<think>thinking step</think>\n"
                        "```json\n"
                        '{"answers": {"q_choice": {"choice": "possible_violation", '
                        '"confidence": 0.85, "reason": "Missing boundary check."}, '
                        '"q_score": {"score": 2.5, "reason": "Moderate state transitions."}}}\n'
                        "```"
                    )
                }
            }
        ]
    }

    with patch("spec_integrator.judge.llm_backend.requests.post", return_value=response) as post:
        result = submit_checksheet(config, sheet, backend="strata")

    assert post.call_args.args == ("http://127.0.0.1:8080/v1/chat/completions",)
    assert post.call_args.kwargs["json"]["model"] == "Strata/Qwen4-35B-A3B"
    assert post.call_args.kwargs["json"]["chat_template_kwargs"] == {"enable_thinking": False}
    assert "Authorization" not in post.call_args.kwargs["headers"]
    assert result["answers"]["q_choice"] == {
        "type": "choice",
        "choice": "possible_violation",
        "confidence": 0.85,
        "reason": "Missing boundary check.",
    }
    assert result["answers"]["q_score"] == {
        "type": "score",
        "score": 2.5,
        "reason": "Moderate state transitions.",
    }


def test_openai_chat_review_populates_reason_in_evaluations_issues_and_result():
    config = Config()
    config.llm_judge.backends["strata"] = LLMBackendConfig(
        protocol="openai_chat",
        endpoint="http://127.0.0.1:8080/v1/chat/completions",
        model="Strata/Qwen4-35B-A3B",
        requires_api_key=False,
        context_window_tokens=131072,
    )
    config.llm_judge.checks = [
        LLMCheckRule(id="visible_defect", name="Visible defect", mode=["single"], severity="ERROR")
    ]
    section = ParsedSection(
        section_id="sec:sample.md#Meaning",
        file_path="sample.md",
        heading="Meaning",
        level=2,
        line_start=2,
        line_end=3,
        body_text="A visible defect.",
    )
    doc = ParsedDocument(
        file_path="sample.md",
        full_path=None,
        tier=1,
        component="sample",
        content="## Meaning\nA visible defect.",
        content_hash="sample-hash",
        sections=[section],
    )
    chat_response = Mock(status_code=200)
    chat_response.json.return_value = {
        "choices": [
            {
                "message": {
                    "content": (
                        '{"answers": {"visible_defect": {"choice": "confirmed_violation", '
                        '"confidence": 0.92, "reason": "Section states contradictory pool size."}}}'
                    )
                }
            }
        ]
    }

    with patch("spec_integrator.judge.llm_backend.requests.post", return_value=chat_response):
        result = UnifiedReviewEngine(config).review_single_document(doc, backend="strata")

    assert result.status == "FAIL"
    assert result.evaluations[0].reason == "Section states contradictory pool size."
    assert result.issues[0]["reason"] == "Section states contradictory pool size."
    assert "Reason: Section states contradictory pool size." in result.issues[0]["description"]
    assert "[visible_defect] Section states contradictory pool size." in result.reason


def test_openai_chat_rejects_empty_reason():
    config = Config()
    config.llm_judge.backends["strata"] = LLMBackendConfig(
        protocol="openai_chat",
        endpoint="http://127.0.0.1:8080/v1/chat/completions",
        model="Strata/Qwen4-35B-A3B",
        requires_api_key=False,
    )
    sheet = Checksheet(
        name="choice",
        state={"text": "sample"},
        questions={
            "q": {"type": "choice", "instructions": "Classify", "criteria": {"no_issue": "OK"}}
        },
    )
    bad_response = Mock(status_code=200)
    bad_response.json.return_value = {
        "choices": [
            {
                "message": {
                    "content": '{"answers": {"q": {"choice": "no_issue", "confidence": 0.9, "reason": "  "}}}'
                }
            }
        ]
    }

    from spec_integrator.judge.llm_backend import LLMBackendError

    with (
        patch("spec_integrator.judge.llm_backend.requests.post", return_value=bad_response),
        patch("spec_integrator.judge.llm_backend.time.sleep"),
        pytest.raises(LLMBackendError, match="non-empty 'reason'"),
    ):
        submit_checksheet(config, sheet, backend="strata")
