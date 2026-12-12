"""Unsafe wireable IR modules stay out of the integrated catalogue.

The existing remote/receiver is a separate feature. Reintroducing these two
modules requires a real electrical OUT model and safe line/pin arbitration,
including DC-only tracing and genuine solved power (not synthetic samples).
"""
import json
from pathlib import Path

import pytest

from app.ai.snapshot_tools import _CATALOGUE, _PARTS, execute_tool

ROOT = Path(__file__).resolve().parents[2]
WITHDRAWN = {'ir-obstacle', 'ir-transmitter'}


def test_ir_modules_are_not_available_from_catalogues_or_registrations():
    public = json.loads((ROOT / 'frontend/public/components-metadata.json').read_text())['components']
    overrides = json.loads((ROOT / 'scripts/component-overrides.json').read_text())['_customComponents']
    for catalogue in (public, overrides, _CATALOGUE):
        assert WITHDRAWN.isdisjoint(part['id'] for part in catalogue)
    assert WITHDRAWN.isdisjoint(_PARTS)
    assert 'ir-receiver' in _PARTS  # This is not a withdrawal of the existing receiver.
    for path in ('frontend/src/simulation/parts/index.ts',
                 'frontend/src/velxio-elements/index.ts',
                 'frontend/src/simulation/line/models/index.ts'):
        source = (ROOT / path).read_text()
        assert 'InfraredModules' not in source
        assert 'infrared-elements' not in source
        assert "import './ir-obstacle'" not in source


@pytest.mark.parametrize('kind', sorted(WITHDRAWN))
def test_assistant_cannot_create_or_describe_withdrawn_ir_modules(kind):
    workspace = {'name': 'test', 'board_type': 'arduino-uno', 'active_board_id': 'uno',
                 'boards_json': '[]', 'components_json': '[]', 'wires_json': '[]'}
    before = dict(workspace)
    described = execute_tool('describe_part', json.dumps({'type': kind}), workspace)
    assert not described['ok']
    created = execute_tool('add_component', json.dumps({'type': kind, 'x': 100, 'y': 100}), workspace)
    assert not created['ok']
    assert workspace == before
