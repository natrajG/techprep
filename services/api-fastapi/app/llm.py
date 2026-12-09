import json
import os
import re
from typing import AsyncIterator, Callable

from openai import AsyncOpenAI
from openai.types.completion_usage import CompletionUsage

MODEL = os.getenv("LLM_MODEL", "gpt-4o-mini")
ANSWER_MODEL = os.getenv("LLM_ANSWER_MODEL", MODEL)
CLASSIFIER_MODEL = os.getenv("LLM_CLASSIFIER_MODEL", "gpt-4o-mini")
STT_MODEL = os.getenv("STT_MODEL", "whisper-1")
STT_PROMPT = (
    "Technical interview terminology: Django, Python, REST API, React, JavaScript, "
    "TypeScript, SQL, PostgreSQL, Docker, Kubernetes, AWS, and cloud infrastructure."
)
# Covers the common Indian-language scripts (Devanagari, Bengali, Gurmukhi, Gujarati, Oriya,
# Tamil, Telugu, Kannada, Malayalam, Sinhala) that STT models occasionally slip into despite the
# "language": "en" hint — OpenAI's own docs note that hint is not a strict guarantee.
NON_ENGLISH_SCRIPT = re.compile(r"[\u0900-\u0D7F]")
# gpt-oss and gpt-5/6/o-series reasoning models spend hidden "reasoning" tokens, which slows
# down answers (and burns provider rate limits), so default them to "low" effort for latency.
REASONING_EFFORT = os.getenv("LLM_REASONING_EFFORT", "")

# Reasoning-style models (o-series, gpt-5+, gpt-6+) reject any temperature other than the
# default (1) and error out with a 400 if one is supplied.
_NO_CUSTOM_TEMPERATURE_PREFIXES = ("o1", "o3", "o4", "gpt-5", "gpt-6")


def _default_reasoning(model: str) -> str:
    return "low" if "gpt-oss" in model or model.startswith(("o1", "o3", "o4", "gpt-5", "gpt-6")) else ""


def _reasoning(model: str) -> dict:
    effort = REASONING_EFFORT or _default_reasoning(model)
    return {"reasoning_effort": effort} if effort else {}


def _temperature(value: float, model: str = MODEL) -> dict:
    if model.startswith(_NO_CUSTOM_TEMPERATURE_PREFIXES):
        return {}
    return {"temperature": value}

_client: AsyncOpenAI | None = None


def client() -> AsyncOpenAI | None:
    global _client
    if _client is None and os.getenv("OPENAI_API_KEY"):
        # The SDK treats an empty OPENAI_BASE_URL as a real (invalid) URL, so default explicitly.
        _client = AsyncOpenAI(base_url=os.getenv("OPENAI_BASE_URL") or "https://api.openai.com/v1")
    return _client


UsageRecorder = Callable[[int, int], None]


def _record_usage(usage: CompletionUsage | None, on_usage: UsageRecorder | None) -> None:
    if usage is not None and on_usage is not None:
        on_usage(usage.prompt_tokens, usage.completion_tokens)


async def stream_chat(
    system: str, user: str, history: list[dict[str, str]] | None = None,
    on_usage: UsageRecorder | None = None, model: str = ANSWER_MODEL,
) -> AsyncIterator[str]:
    c = client()
    if c is None:
        yield "[OPENAI_API_KEY not set — configure it in .env to get real answers]"
        return
    stream = await c.chat.completions.create(
        model=model,
        stream=True,
        stream_options={"include_usage": True},
        **_temperature(0.4, model),
        **_reasoning(model),
        messages=[{"role": "system", "content": system}, *(history or []), {"role": "user", "content": user}],
    )
    async for chunk in stream:
        _record_usage(getattr(chunk, "usage", None), on_usage)
        if chunk.choices and chunk.choices[0].delta.content:
            yield chunk.choices[0].delta.content


async def stream_vision_chat(
    system: str,
    image_data_url: str,
    user_prompt: str,
    on_usage: UsageRecorder | None = None,
    model: str = ANSWER_MODEL,
) -> AsyncIterator[str]:
    c = client()
    if c is None:
        yield "[OPENAI_API_KEY not set — configure it in .env to get real answers]"
        return
    stream = await c.chat.completions.create(
        model=model,
        stream=True,
        stream_options={"include_usage": True},
        **_temperature(0.2, model),
        **_reasoning(model),
        messages=[
            {"role": "system", "content": system},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": user_prompt},
                    {"type": "image_url", "image_url": {"url": image_data_url, "detail": "high"}},
                ],
            },
        ],
    )
    async for chunk in stream:
        _record_usage(getattr(chunk, "usage", None), on_usage)
        if chunk.choices and chunk.choices[0].delta.content:
            yield chunk.choices[0].delta.content


async def complete(
    prompt: str,
    json_mode: bool = False,
    on_usage: UsageRecorder | None = None,
    model: str | None = None,
) -> str:
    c = client()
    if c is None:
        return json.dumps({"error": "OPENAI_API_KEY not set"}) if json_mode else ""
    selected_model = model or (CLASSIFIER_MODEL if json_mode else MODEL)
    extra = {"response_format": {"type": "json_object"}} if json_mode else {}
    resp = await c.chat.completions.create(
        model=selected_model,
        **_temperature(0, selected_model),
        **_reasoning(selected_model),
        messages=[{"role": "user", "content": prompt}],
        **extra,
    )
    _record_usage(resp.usage, on_usage)
    return resp.choices[0].message.content or ""


async def transcribe(filename: str, data: bytes) -> str:
    c = client()
    if c is None:
        return ""
    # Force English-only transcription: avoids mis-detecting/mixing other spoken languages
    # picked up from background noise, and improves speed/accuracy for English interviews.
    # `language` is a single top-level request parameter supported by every STT model
    # (whisper-1, gpt-4o-transcribe, gpt-4o-mini-transcribe, ...); there is no "languages"
    # request field — that name only appears in gpt-transcribe's *response* (detected
    # languages), so sending it as a request param is silently ignored by the API.
    result = await c.audio.transcriptions.create(
        model=STT_MODEL, file=(filename, data), prompt=STT_PROMPT, language="en",
    )
    text = result.text
    # Safety net: the "language" hint above is not a strict guarantee — some STT models still
    # occasionally transcribe actual non-English speech in its own script. Drop such chunks
    # entirely (treat as no speech captured) instead of translating them — only genuinely
    # English speech should ever be captured or answered.
    if text and NON_ENGLISH_SCRIPT.search(text):
        return ""
    return text
