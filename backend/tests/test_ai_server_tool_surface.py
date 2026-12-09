from app.ai.server_tools import server_allowed_tool_names, server_tools_for_mode


def test_server_only_advertises_offline_tools_and_respects_skill_gate():
    assert server_tools_for_mode('suggest', True) is None
    assert server_allowed_tool_names('act', False) == {'read_component_skill'}
    names = server_allowed_tool_names('act', True)
    assert {'read_component_skill', 'add_component', 'add_wire', 'compile', 'write_file'} <= names
    assert not names.intersection({'electrical_check', 'audit_wiring', 'start_simulation',
                                   'stop_simulation', 'read_serial', 'write_serial',
                                   'control_button', 'set_spec'})
