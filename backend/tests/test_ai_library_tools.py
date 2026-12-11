"""The library manager is part of the live act tool surface.

The browser can install. Server jobs can list saved declarations and, when
configured, search the dedicated worker’s compact index without installing.
"""
from pathlib import Path

from app.ai.server_tools import server_allowed_tool_names
from app.ai.tools import ACT_TOOLS, tools_for_mode

LIBRARY_TOOLS = ('search_libraries', 'list_libraries', 'install_library')
FRONTEND_EXECUTOR = (
    Path(__file__).resolve().parents[2] / 'frontend' / 'src' / 'components' / 'assistant' / 'assistantTools.ts'
)


def _spec(name: str) -> dict:
    return next(t['function'] for t in ACT_TOOLS if t['function']['name'] == name)


def test_library_tools_advertised_only_after_skill_read():
    assert [t['function']['name'] for t in tools_for_mode('act', False)] == ['read_component_skill']
    live = {t['function']['name'] for t in tools_for_mode('act', True)}
    assert set(LIBRARY_TOOLS) <= live


def test_safe_library_and_simulation_tools_match_server_configuration(monkeypatch):
    monkeypatch.delenv('POWERX_AI_BOARD_TOOLS', raising=False)
    monkeypatch.delenv('POWERX_AI_ESP32_UART', raising=False)
    names = server_allowed_tool_names('act', True)
    assert names.intersection(LIBRARY_TOOLS) == {'list_libraries'}
    assert 'simulate_firmware' not in names
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    names = server_allowed_tool_names('act', True)
    assert names.intersection(LIBRARY_TOOLS) == {'list_libraries', 'search_libraries'}
    assert 'simulate_firmware' not in names
    monkeypatch.setenv('POWERX_AI_ESP32_UART', '1')
    assert 'simulate_firmware' in server_allowed_tool_names('act', True)
    assert server_allowed_tool_names('act', False) == {'read_component_skill'}
    assert not server_allowed_tool_names('suggest', True)


def test_install_library_schema_requires_name_and_allows_an_optional_version():
    params = _spec('install_library')['parameters']
    assert params['required'] == ['name']
    assert set(params['properties']) == {'name', 'version'}
    assert params['additionalProperties'] is False


def test_search_libraries_requires_a_bounded_query():
    params = _spec('search_libraries')['parameters']
    assert params['required'] == ['query']
    assert params['properties']['query']['minLength'] == 1
    assert params['properties']['query']['maxLength'] == 80


def test_list_libraries_takes_no_arguments():
    params = _spec('list_libraries')['parameters']
    assert params['properties'] == {}
    assert params['required'] == []


def test_every_advertised_tool_has_a_browser_case():
    # A name the executor does not know comes back as "Unknown tool". Catch that here.
    source = FRONTEND_EXECUTOR.read_text(encoding='utf-8')
    advertised = {t['function']['name'] for t in ACT_TOOLS}
    missing = sorted(name for name in advertised if f"case '{name}':" not in source)
    assert missing == []


def test_activation_is_hidden_until_external_and_vetted_catalogue_configured(monkeypatch):
    from app.ai.server_tools import server_tools_for_mode

    monkeypatch.setenv('POWERX_AI_ARDUINO_LIBRARY_CATALOGUE', '/test/vetted.json')
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'embedded')
    assert 'install_library' not in server_allowed_tool_names('act', True)
    monkeypatch.setenv('POWERX_AI_BOARD_TOOLS', 'external')
    assert not server_allowed_tool_names('suggest', True)
    assert 'install_library' not in server_allowed_tool_names('act', False)
    tools = server_tools_for_mode('act', True)
    activation = next(item['function'] for item in tools if item['function']['name'] == 'install_library')
    assert activation['parameters']['additionalProperties'] is False
    monkeypatch.delenv('POWERX_AI_ARDUINO_LIBRARY_CATALOGUE')
    assert 'install_library' not in server_allowed_tool_names('act', True)
