from app.ai.tools import ACT_TOOLS


def test_set_spec_registers_optional_same_component_reference_pin():
    tool = next(t['function'] for t in ACT_TOOLS if t['function']['name'] == 'set_spec')
    target = tool['parameters']['properties']['targets']['items']
    assert target['properties']['reference_pin']['type'] == 'string'
    assert 'reference_pin' not in target['required']
    assert target['additionalProperties'] is False
    assert 'same component' in tool['description']
    assert 'pin minus reference_pin' in tool['description']
