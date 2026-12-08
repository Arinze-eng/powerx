"""Model-name capability inference.

The admin flags each model for vision and reasoning by hand. That is the right
authority — but before an admin has ticked anything, image upload in the assistant
is dead: `/capabilities` reports `vision = any(r.vision ...)`, and the legacy
single-model fallback hardcodes `vision=False`. So a user on gpt-4o or gemini-2.5-pro
sees "Images need a model that can read them" even though the model can.

This module supplies a *default* from the model id alone. It never overrides an
explicit admin choice; it only fills the gap where nobody has decided yet. The
patterns are deliberately conservative: when unsure we say nothing (None) rather
than guess, because guessing vision ON lets a user attach an image to a text-only
model and fail at request time, whereas guessing it OFF merely keeps the old
behaviour until an admin opts in.
"""
from __future__ import annotations

import re

# Substrings that reliably mean "this model reads images". Matched against the
# lower-cased model id. OpenAI -vision suffixes, Anthropic vision betas, Google's
# multimodal families, and the common OSS vision checkpoints.
_VISION_MARKERS: tuple[str, ...] = (
    "-vision",
    "_vision",
    ".vision",
    "gpt-4o",            # 4o family is natively multimodal
    "gpt-4.1",
    "gpt-4.2",
    "gpt-5",             # 5 / 5.1 chat models accept image input
    "o4-mini",           # o-series with vision
    "claude-",           # current Claude line is multimodal
    "gemini",            # 1.5/2.x/3.x flash & pro read images
    "qwen-vl",
    "qwen2-vl",
    "qwen2.5-vl",
    "qwen3-vl",
    "llava",
    "pixtral",
    "moondream",
    "internvl",
    "glm-4v",
    "kimi-vl",
    "nv-mistral",         # Nemotron-VLM family
    "phi-3-vision",
    "phi-4-multimodal",
    "granite-vision",
    "jamba-vision",
)

# Substrings that mean "text only, do not infer vision" even if another marker
# would otherwise match. Checked first so they win.
_TEXT_ONLY_GUARDS: tuple[str, ...] = (
    "transcribe",        # audio
    "whisper",           # audio
    "tts",               # audio out
    "-audio",
    "_audio",
    "embedding",
    "embed",
    "moderation",
    "omni-moderation",
    "dall-e",            # image generation, not image reading
    "sora",              # video generation
    "computer-use",      # screenshot tool use is a different path
    "-mini-text",
    "text-embedding",
)

# Reasoning models. Same story as vision: the admin checkbox is authoritative,
# this only seeds a sensible default.
_REASONING_MARKERS: tuple[str, ...] = (
    "-thinking",
    "thinking-bear",
    "o1",
    "o3",
    "o4",
    "deepseek-r1",
    "deepseek-reasoner",
    "qwq",
    "reasoner",
    "-reasoning",
    "grok-4",
)


def _norm(model_id: str) -> str:
    """Lower-case and collapse whitespace/underscores to hyphens.

    Dots are kept because they carry meaning in ids like `qwen2.5-vl`; the
    hyphenated underscore form is what lets `gpt_4o` match the `gpt-4o` marker.
    Matching then tries each marker against both this and a dot->hyphen variant.
    """
    return re.sub(r"[\s_]+", "-", (model_id or "").strip().lower())


def _matches(norm: str, marker: str) -> bool:
    """A marker matches if it appears with dots or hyphens as separators."""
    return marker in norm or marker in norm.replace(".", "-")


def infer_vision(model_id: str) -> bool | None:
    """True/False when the name is decisive, None when it says nothing.

    Returning None (rather than False) matters: it lets callers keep an explicit
    admin value instead of clobbering it with a guess.
    """
    n = _norm(model_id)
    if not n:
        return None
    for guard in _TEXT_ONLY_GUARDS:
        if _matches(n, guard):
            return False
    for marker in _VISION_MARKERS:
        if _matches(n, marker):
            return True
    return None


def infer_reasoning(model_id: str) -> bool | None:
    """Same contract as infer_vision, for the reasoning-effort flag."""
    n = _norm(model_id)
    if not n:
        return None
    # A vision checkpoint named like "gpt-4o" must not be called a reasoner just
    # because it matched something else; guards first again.
    if _matches(n, "gpt-4o") or _matches(n, "gemini"):
        # Gemini "flash-thinking" variants DO reason, so let the markers decide.
        if not _matches(n, "thinking"):
            return None
    for marker in _REASONING_MARKERS:
        if _matches(n, marker):
            return True
    return None


def seed_capabilities(model_id: str, vision: bool, reasoning: bool) -> tuple[bool, bool]:
    """Fill unset capability flags from the model name.

    An admin who explicitly ticked a box has set it to True, which we preserve.
    A stored False means either "admin said no" or "nobody decided"; the caller
    distinguishes those by whether the row predates any admin edit. Here we treat
    False as "undecided" only when inference is confident, and never turn a True
    back to False.
    """
    v = vision if vision else infer_vision(model_id)
    r = reasoning if reasoning else infer_reasoning(model_id)
    return (bool(v), bool(r))
