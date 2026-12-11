"""The library manager is part of the live act tool surface.

The browser runs these tools (assistantTools.ts). The offline server job has no
browser and no network index access, so it must not be offered them.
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


def test_library_tools_are_not_offered_to_the_offline_job():
    names = server_allowed_tool_names('act', True)
    assert not names.intersection(LIBRARY_TOOLS)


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
