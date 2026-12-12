from __future__ import annotations

import json
import os
import re
import time

import ollama
import requests

from spec_integrator.config import SUPPORTED_LLM_PROTOCOLS, Config, LLMBackendConfig

RETRIES = 3
RETRY_SLEEP_SECONDS = 2
SYSTEM_ONE_BACKENDS = ("cloud", "local")
SUPPORTED_PROTOCOLS = SUPPORTED_LLM_PROTOCOLS
BACKEND_LABELS = {"cloud": "Cloud", "local": "Local"}
BACKEND_DEFAULT_MODELS = {
    "cloud": "perplexity/pplx-decider-v1.3:free",
    "local": "nimble-v3:9b-q4_K_M",
}


class LLMBackendError(RuntimeError):
    """A backend request did not produce a usable checksheet response."""


def resolve_backend_config(config: Config, backend: str) -> LLMBackendConfig:
    """Resolve configuration for a named LLM backend."""
    b_config = config.llm_judge.backends.get(backend)
    if b_config is not None:
        return b_config
    if backend == "cloud":
        return LLMBackendConfig(
            api_key_env="OPENROUTER_API_KEY",
            endpoint="https://openrouter.ai/api/alpha/decisions",
            model=BACKEND_DEFAULT_MODELS["cloud"],
            requires_api_key=True,
            protocol="system_one",
        )
    if backend in SYSTEM_ONE_BACKENDS:
        raise ValueError(f"System One backend '{backend}' is not configured.")
    raise ValueError(f"Unsupported checksheet backend: '{backend}'")


def get_backend_protocol(config: Config, backend: str) -> str:
    """Return 'mock', 'system_one', or 'openai_chat' for the requested backend."""
    if backend == "mock":
        return "mock"
    return resolve_backend_config(config, backend).protocol


def get_backend_label(backend: str) -> str:
    """Return a display label for a backend name."""
    return BACKEND_LABELS.get(backend, backend)


def call_ollama_embeddings(
    config: Config,
    texts: list[str],
    model: str,
    batch_size: int = 32,
) -> list[list[float]]:
    """Generates embedding vectors through a local Ollama server."""
    if not texts:
        return []
    endpoint = config.embeddings.endpoint

    all_embeddings: list[list[float]] = []
    with ollama.Client(host=endpoint, timeout=60) as client:
        for i in range(0, len(texts), batch_size):
            batch = texts[i : i + batch_size]
            last_err: Exception | None = None
            embeddings: list[list[float]] | None = None
            for attempt in range(RETRIES):
                try:
                    response = client.embed(model=model, input=batch)
                    candidate = getattr(response, "embeddings", None)
                    if not isinstance(candidate, list) or len(candidate) != len(batch):
                        raise ValueError(
                            "Ollama Embeddings API response has an invalid 'embeddings' list"
                        )
                    embeddings = candidate
                    break
                except Exception as e:
                    last_err = e
                    if attempt < RETRIES - 1:
                        time.sleep(RETRY_SLEEP_SECONDS)
            if embeddings is None:
                raise RuntimeError(
                    f"Failed to fetch Ollama embeddings after {RETRIES} attempts: {last_err}"
                )
            all_embeddings.extend(embeddings)

    return all_embeddings


def call_system_one(
    config: Config,
    state: str | dict,
    questions: dict[str, dict],
    model: str | None = None,
    backend: str = "cloud",
) -> dict:
    """Submit a typed checksheet through a configured System One-compatible backend."""
    b_config = resolve_backend_config(config, backend)
    if b_config.protocol != "system_one":
        raise ValueError(
            f"Backend '{backend}' uses protocol '{b_config.protocol}', not 'system_one'."
        )

    api_key_env = b_config.api_key_env if b_config.api_key_env else "OPENROUTER_API_KEY"
    requires_api_key = b_config.requires_api_key
    api_key = os.environ.get(api_key_env, "") if requires_api_key else ""
    if requires_api_key and not api_key:
        raise ValueError(
            f"API key environment variable '{api_key_env}' is not set for '{backend}'."
        )

    selected_model = model or b_config.model or BACKEND_DEFAULT_MODELS.get(backend, "")
    default_endpoint = "https://openrouter.ai/api/alpha/decisions" if backend == "cloud" else ""
    endpoint = b_config.endpoint or default_endpoint
    if not endpoint:
        raise ValueError(f"System One endpoint is not configured for '{backend}'.")

    label = get_backend_label(backend)
    headers = {"Content-Type": "application/json"}
    if requires_api_key:
        headers["Authorization"] = f"Bearer {api_key}"
        headers["HTTP-Referer"] = getattr(
            config.project, "url", "https://github.com/spec-integrator"
        )
        headers["X-Title"] = f"{config.project.name} Spec Integrator"
    payload = {"model": selected_model, "state": state, "questions": questions}

    last_err: Exception | None = None
    for attempt in range(RETRIES):
        try:
            resp = requests.post(
                endpoint, json=payload, headers=headers, timeout=b_config.timeout_seconds
            )
            if resp.status_code != 200:
                if 400 <= resp.status_code < 500 and resp.status_code != 429:
                    raise LLMBackendError(
                        f"{label} API returned status {resp.status_code}: {resp.text}"
                    )
                raise RuntimeError(f"{label} API returned status {resp.status_code}: {resp.text}")
            data = resp.json()
            if not isinstance(data, dict) or not isinstance(data.get("answers"), dict):
                raise ValueError(f"{label} API response has no 'answers' object")
            return data
        except LLMBackendError:
            raise
        except Exception as e:
            last_err = e
            if attempt < RETRIES - 1:
                time.sleep(RETRY_SLEEP_SECONDS)

    raise LLMBackendError(
        f"Failed to call {label} API after {RETRIES} attempts: {last_err}"
    ) from last_err


def _extract_json_object(raw_content: str) -> dict:
    """Parse a JSON object from chat completion text, stripping think/code-fence wrappers."""
    cleaned = re.sub(r"<think>.*?</think>", "", raw_content, flags=re.DOTALL).strip()
    fence_match = re.match(
        r"^```(?:json)?\s*(.*?)\s*```$", cleaned, flags=re.DOTALL | re.IGNORECASE
    )
    if fence_match:
        cleaned = fence_match.group(1).strip()
    try:
        parsed = json.loads(cleaned)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass
    start = cleaned.find("{")
    if start >= 0:
        parsed, _ = json.JSONDecoder().raw_decode(cleaned[start:])
        if isinstance(parsed, dict):
            return parsed
    raise ValueError("OpenAI chat response did not contain a JSON object")


def _build_openai_chat_messages(
    state: str | dict, questions: dict[str, dict]
) -> list[dict[str, str]]:
    """Build system/user messages instructing an OpenAI-compatible model to return typed answers + reason."""
    system_prompt = (
        "You are a strict specification review judge. Evaluate ONLY using the provided JSON `state` "
        "and answer EVERY question in `questions`.\n"
        "Respond with a single valid JSON object ONLY (no prose outside JSON, no markdown code fences) "
        "matching this schema:\n"
        "{\n"
        '  "answers": {\n'
        '    "<question_id>": {\n'
        '      // For type "choice": include "choice" (exact key from criteria), '
        '"confidence" (float 0.0 to 1.0), and "reason" (non-empty concise rationale citing evidence in state).\n'
        '      // For type "score": include "score" (float 0.0 to 4.0 matching the 5-level criteria 0..4), '
        'and "reason" (non-empty concise rationale citing evidence in state).\n'
        "    }\n"
        "  }\n"
        "}\n"
        "Every question ID in `questions` must be present in `answers`, and every answer must include a "
        "non-empty `reason` string."
    )
    user_payload = {"state": state, "questions": questions}
    return [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": json.dumps(user_payload, ensure_ascii=False, indent=2)},
    ]


def _normalize_openai_chat_answers(
    parsed: dict, questions: dict[str, dict], label: str
) -> dict[str, dict]:
    raw_answers = parsed.get("answers")
    if not isinstance(raw_answers, dict):
        raise ValueError(f"{label} response JSON has no 'answers' object")

    normalized: dict[str, dict] = {}
    for q_id, q_spec in questions.items():
        answer = raw_answers.get(q_id)
        if not isinstance(answer, dict):
            raise ValueError(f"{label} response is missing answer object for '{q_id}'")

        q_type = q_spec.get("type")
        reason = answer.get("reason")
        if not isinstance(reason, str) or not reason.strip():
            raise ValueError(f"{label} response must provide a non-empty 'reason' for '{q_id}'")
        clean_reason = reason.strip()

        if q_type == "choice":
            criteria = q_spec.get("criteria") or {}
            choice = answer.get("choice")
            if choice not in criteria:
                raise ValueError(f"{label} returned invalid choice {choice!r} for '{q_id}'")
            confidence = answer.get("confidence")
            if (
                isinstance(confidence, bool)
                or not isinstance(confidence, (int, float))
                or not 0.0 <= float(confidence) <= 1.0
            ):
                raise ValueError(f"{label} returned invalid confidence for '{q_id}'")
            normalized[q_id] = {
                "type": "choice",
                "choice": choice,
                "confidence": float(confidence),
                "reason": clean_reason,
            }
        elif q_type == "score":
            score = answer.get("score")
            if (
                isinstance(score, bool)
                or not isinstance(score, (int, float))
                or not 0.0 <= float(score) <= 4.0
            ):
                raise ValueError(f"{label} returned invalid score for '{q_id}'")
            normalized[q_id] = {
                "type": "score",
                "score": float(score),
                "reason": clean_reason,
            }
        else:
            raise ValueError(f"Unsupported checksheet question type {q_type!r} for '{q_id}'")

    return normalized


def call_openai_chat(
    config: Config,
    state: str | dict,
    questions: dict[str, dict],
    model: str | None = None,
    backend: str = "strata",
) -> dict:
    """Submit a typed checksheet through an OpenAI-compatible chat completions endpoint."""
    b_config = resolve_backend_config(config, backend)
    if b_config.protocol != "openai_chat":
        raise ValueError(
            f"Backend '{backend}' uses protocol '{b_config.protocol}', not 'openai_chat'."
        )

    api_key_env = b_config.api_key_env or "OPENAI_API_KEY"
    requires_api_key = b_config.requires_api_key
    api_key = os.environ.get(api_key_env, "") if requires_api_key else ""
    if requires_api_key and not api_key:
        raise ValueError(
            f"API key environment variable '{api_key_env}' is not set for '{backend}'."
        )

    selected_model = model or b_config.model
    if not selected_model:
        raise ValueError(f"Model is not configured for OpenAI chat backend '{backend}'.")
    endpoint = b_config.endpoint
    if not endpoint:
        raise ValueError(f"OpenAI chat endpoint is not configured for '{backend}'.")

    label = get_backend_label(backend)
    headers = {"Content-Type": "application/json"}
    if requires_api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    payload = {
        **b_config.extra_body,
        "model": selected_model,
        "messages": _build_openai_chat_messages(state, questions),
        "temperature": 0.0,
        "response_format": {"type": "json_object"},
    }

    last_err: Exception | None = None
    for attempt in range(RETRIES):
        try:
            resp = requests.post(
                endpoint, json=payload, headers=headers, timeout=b_config.timeout_seconds
            )
            if resp.status_code != 200:
                if 400 <= resp.status_code < 500 and resp.status_code != 429:
                    raise LLMBackendError(
                        f"{label} API returned status {resp.status_code}: {resp.text}"
                    )
                raise RuntimeError(f"{label} API returned status {resp.status_code}: {resp.text}")
            data = resp.json()
            choices = data.get("choices") if isinstance(data, dict) else None
            if not isinstance(choices, list) or not choices:
                raise ValueError(f"{label} API response has no 'choices' entries")
            message = choices[0].get("message") if isinstance(choices[0], dict) else None
            content = message.get("content") if isinstance(message, dict) else None
            if not isinstance(content, str) or not content.strip():
                raise ValueError(f"{label} API response message content is empty")
            parsed = _extract_json_object(content)
            answers = _normalize_openai_chat_answers(parsed, questions, label)
            return {"answers": answers}
        except LLMBackendError:
            raise
        except Exception as e:
            last_err = e
            if attempt < RETRIES - 1:
                time.sleep(RETRY_SLEEP_SECONDS)

    raise LLMBackendError(
        f"Failed to call {label} API after {RETRIES} attempts: {last_err}"
    ) from last_err
