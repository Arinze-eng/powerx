from app.ai.tools import tools_for_mode
from app.ai.server_tools import server_allowed_tool_names


def test_live_measurement_tool_surface_and_skill_gate():
    assert [t['function']['name'] for t in tools_for_mode('act', False)] == ['read_component_skill']
    tools = {t['function']['name']: t['function'] for t in tools_for_mode('act', True)}
    assert {'electrical_check', 'set_spec', 'read_live_measurements'} <= tools.keys()
    tool = tools['read_live_measurements']
    assert tool['parameters']['required'] == ['component_id']
    assert tool['parameters']['additionalProperties'] is False
    assert tool['parameters']['properties']['component_id'] == {'type': 'string', 'minLength': 1}
    for word in ('snapshot', 'unavailable', 'AC', 'preflight', 'safety'):
        assert word in tool['description']
    assert tools_for_mode('suggest', True) is None
    assert 'read_live_measurements' not in server_allowed_tool_names('act', True)
