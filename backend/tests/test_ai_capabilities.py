"""Capability inference from model names, and its effect on /capabilities.

Regression for: the assistant hid image upload even on a vision model, because
`vision` was only ever an admin checkbox and the legacy single-model fallback
hardcoded vision=False. A deployment pointing at gpt-4o or gemini therefore told
users "Images need a model that can read them" when the model plainly can.
"""
from app.ai.capabilities import infer_reasoning, infer_vision, seed_capabilities


# ── infer_vision ────────────────────────────────────────────────────────────

def test_vision_yes_for_known_multimodal_families():
    for m in [
        "gpt-4o",
        "gpt-4o-mini",
        "gpt-5.1",
        "gemini-2.5-pro",
        "gemini-2.0-flash",
        "claude-sonnet-4-5",
        "qwen2.5-vl-7b",
        "llava-v1.6",
        "pixtral-12b",
        "GPT-4O",  # casing must not matter
    ]:
        assert infer_vision(m) is True, m


def test_vision_no_for_text_or_audio_only():
    for m in [
        "whisper-1",
        "tts-1",
        "text-embedding-3-large",
        "dall-e-3",          # generates images, does not read them
        "gpt-4o-transcribe",  # audio guard beats the gpt-4o marker
        "omni-moderation-latest",
    ]:
        assert infer_vision(m) is False, m


def test_vision_none_when_name_says_nothing():
    # Unknown/ambiguous ids return None so we never guess a model ON and let a
    # user attach an image that will fail at request time.
    assert infer_vision("my-custom-router") is None
    assert infer_vision("") is None
    assert infer_vision("deepseek-chat") is None


def test_guards_win_over_markers():
    # An audio model whose name also contains a vision marker must be text-only.
    assert infer_vision("gpt-4o-audio-preview") is False


# ── infer_reasoning ─────────────────────────────────────────────────────────

def test_reasoning_yes_for_reasoners():
    for m in ["o3-mini", "o4-mini", "deepseek-r1", "qwq-32b", "gemini-2.5-pro-thinking"]:
        assert infer_reasoning(m) is True, m


def test_reasoning_undecided_for_plain_chat_models():
    # gpt-4o and plain gemini are NOT reasoners just because they are known.
    assert infer_reasoning("gpt-4o") is None
    assert infer_reasoning("gemini-2.0-flash") is None


# ── seed_capabilities (the admin-override contract) ─────────────────────────

def test_seed_preserves_an_explicit_admin_true():
    # Admin ticked vision; inference must never downgrade it.
    assert seed_capabilities("some-router", True, True) == (True, True)


def test_seed_fills_unset_flags_from_the_name():
    assert seed_capabilities("gpt-4o", False, False) == (True, False)
    assert seed_capabilities("o3-mini", False, False) == (False, True)


def test_seed_leaves_unknown_names_off():
    assert seed_capabilities("mystery-model", False, False) == (False, False)


# ── store wiring: the actual bug path ───────────────────────────────────────

def _store(tmp_path):
    from cryptography.fernet import Fernet

    from app.ai.store import AIStore

    return AIStore(tmp_path / "ai.db", Fernet(Fernet.generate_key()))


def test_legacy_model_gets_vision_from_its_name(tmp_path):
    """No ai_models rows + settings.model=gpt-4o => routes report vision."""
    store = _store(tmp_path)
    store.update_settings({"model": "gpt-4o"})
    store.create_endpoint("openai", "https://api.openai.com/v1")
    store.create_key(1, "sk-test-1234567890", "k")

    models = store.effective_models()
    assert len(models) == 1
    assert models[0].vision is True, "legacy gpt-4o must be treated as vision-capable"

    routes = store.active_routes()
    assert routes and any(r.vision for r in routes)


def test_admin_added_row_without_checkbox_still_infers(tmp_path):
    """An admin who adds gpt-4o but forgets to tick vision still gets images."""
    store = _store(tmp_path)
    store.create_endpoint("openai", "https://api.openai.com/v1")
    store.create_key(1, "sk-test-1234567890", "k")
    store.create_model("gpt-4o", endpoint_id=None, vision=False, reasoning=False)
    routes = store.active_routes()
    assert routes and all(r.vision for r in routes)


def test_unknown_model_stays_off(tmp_path):
    """A router name that says nothing must not be guessed as vision-capable."""
    store = _store(tmp_path)
    store.create_endpoint("custom", "https://router.example/v1")
    store.create_key(1, "sk-test-1234567890", "k")
    store.create_model("mystery-router", endpoint_id=None, vision=False, reasoning=False)
    routes = store.active_routes()
    assert routes and all(not r.vision for r in routes)
