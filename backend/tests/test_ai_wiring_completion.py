import json

from app.ai.wiring_completion import incomplete_new_parts


def endpoint(component, pin):
    return {'componentId': component, 'pinName': pin}


def test_only_new_led_and_resistor_missing_pins_are_reported():
    context = {'project': {'components': [{'id': 'old'}]}}
    parts = [{'id': 'old', 'metadataId': 'led'}, {'id': 'new-led', 'metadataId': 'led'},
             {'id': 'new-r', 'metadataId': 'resistor'}, {'id': 'boardless-part', 'metadataId': 'pushbutton'}]
    wires = [{'start': endpoint('new-led', 'A'), 'end': endpoint('new-r', '1')}]
    ws = {'components_json': json.dumps(parts), 'wires_json': json.dumps(wires)}
    assert incomplete_new_parts(context, ws) == [
        {'id': 'new-led', 'type': 'led', 'missing_pins': ['C']},
        {'id': 'new-r', 'type': 'resistor', 'missing_pins': ['2']},
    ]
    wires.extend([{'start': endpoint('new-led', 'C'), 'end': endpoint('uno', 'GND.1')},
                  {'start': endpoint('new-r', '2'), 'end': endpoint('uno', '13')}])
    ws['wires_json'] = json.dumps(wires)
    assert incomplete_new_parts(context, ws) == []


def test_legacy_or_invalid_context_and_malformed_workspace_do_not_claim_new_parts():
    assert incomplete_new_parts({}, {'components_json': '[]', 'wires_json': '[]'}) == []
    assert incomplete_new_parts({'project': {'components': []}}, {'components_json': '{'}) == []
