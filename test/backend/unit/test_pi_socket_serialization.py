"""Reconnect ownership and lifecycle serialization through the real WS route."""
import asyncio
import json
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import WebSocketDisconnect

from app.api.routes import simulation as sim


class Socket:
    def __init__(self):
        self.queue = asyncio.Queue()
        self.accepted = asyncio.Event()
        self.received = 0
        self.sent = []

    async def accept(self):
        self.accepted.set()

    async def send_text(self, text):
        self.sent.append(json.loads(text))

    async def receive_text(self):
        item = await self.queue.get()
        self.received += 1
        if item is None:
            raise WebSocketDisconnect()
        return json.dumps({'type': item, 'data': {}})

    def send(self, message):
        self.queue.put_nowait(message)


async def wait_for(predicate):
    async def spin():
        while not predicate():
            await asyncio.sleep(0)
    await asyncio.wait_for(spin(), 2)


@pytest.fixture
def route(monkeypatch):
    manager = sim.ConnectionManager()
    monkeypatch.setattr(sim, 'manager', manager)
    stop_lib = AsyncMock()
    stop_sub = Mock()
    disconnect = AsyncMock()
    monkeypatch.setattr(sim.esp_lib_manager, 'stop_instance', stop_lib)
    monkeypatch.setattr(sim.esp_qemu_manager, 'stop_instance', stop_sub)
    monkeypatch.setattr(sim, 'dispatch_ws_sim_disconnect', disconnect)
    return manager, disconnect, stop_lib, stop_sub


@pytest.mark.asyncio
@pytest.mark.parametrize('start,stop,command', [
    ('start_pi', 'stop_pi', 'gpio_in'),
    ('start_stm32', 'stop_stm32', 'stm32_serial_input'),
])
async def test_old_queued_stop_and_command_cannot_touch_replacement(route, monkeypatch, start, stop, command):
    manager, disconnect, stop_lib, stop_sub = route
    old, new = Socket(), Socket()
    events, guest = [], {}
    entered, release = asyncio.Event(), asyncio.Event()

    async def dispatch(ws, client, kind, data, callback):
        events.append((ws, kind))
        if kind == start:
            guest[client] = ws
            if ws is new:
                entered.set()
                await release.wait()
        elif kind == stop:
            guest.pop(client, None)
        return True

    monkeypatch.setattr(sim, 'dispatch_ws_sim_message', dispatch)
    old_task = asyncio.create_task(sim.simulation_websocket(old, 'same'))
    await wait_for(lambda: manager.active_connections.get('same') is old)
    old.send(start)
    await wait_for(lambda: guest.get('same') is old)
    new_task = asyncio.create_task(sim.simulation_websocket(new, 'same'))
    await wait_for(lambda: manager.active_connections.get('same') is new)
    new.send(start)
    await asyncio.wait_for(entered.wait(), 2)
    old.send(stop)
    old.send(command)
    old.send(None)
    await wait_for(lambda: old.received >= 2)  # old stop is now waiting on lock
    assert guest['same'] is new
    release.set()
    await asyncio.wait_for(old_task, 2)
    assert guest['same'] is new
    assert events == [(old, start), (new, start)]
    disconnect.assert_not_awaited()
    stop_lib.assert_not_awaited()
    stop_sub.assert_not_called()
    new.send(None)
    await asyncio.wait_for(new_task, 2)
    disconnect.assert_awaited_once_with('same')
    stop_lib.assert_awaited_once_with('same')
    stop_sub.assert_called_once_with('same')
    assert not manager.active_connections
    assert not manager._client_locks


@pytest.mark.asyncio
async def test_inflight_old_stop_finishes_before_replacement_start(route, monkeypatch):
    manager, _, _, _ = route
    old, new = Socket(), Socket()
    entered, release = asyncio.Event(), asyncio.Event()
    events, guest = [], {}

    async def dispatch(ws, client, kind, data, callback):
        events.append(kind)
        if kind == 'stop_pi':
            entered.set()
            await release.wait()
            guest.pop(client, None)
        elif kind == 'start_pi':
            guest[client] = ws
        return True

    monkeypatch.setattr(sim, 'dispatch_ws_sim_message', dispatch)
    old_task = asyncio.create_task(sim.simulation_websocket(old, 'same'))
    await wait_for(lambda: manager.active_connections.get('same') is old)
    old.send('start_pi')
    await wait_for(lambda: guest.get('same') is old)
    old.send('stop_pi')
    await asyncio.wait_for(entered.wait(), 2)
    new_task = asyncio.create_task(sim.simulation_websocket(new, 'same'))
    await asyncio.wait_for(new.accepted.wait(), 2)
    new.send('start_pi')
    assert manager.active_connections['same'] is old
    release.set()
    await wait_for(lambda: guest.get('same') is new)
    assert events == ['start_pi', 'stop_pi', 'start_pi']
    old.send(None)
    await asyncio.wait_for(old_task, 2)
    assert guest['same'] is new
    new.send(None)
    await asyncio.wait_for(new_task, 2)
    assert not manager._client_locks


@pytest.mark.asyncio
async def test_disconnect_teardown_finishes_before_replacement_can_start(route, monkeypatch):
    manager, disconnect, _, _ = route
    old, new = Socket(), Socket()
    entered, release = asyncio.Event(), asyncio.Event()
    events = []

    async def cleanup(client):
        events.append('cleanup begin')
        entered.set()
        await release.wait()
        events.append('cleanup end')

    async def dispatch(ws, client, kind, data, callback):
        events.append(kind)
        return True

    disconnect.side_effect = cleanup
    monkeypatch.setattr(sim, 'dispatch_ws_sim_message', dispatch)
    old_task = asyncio.create_task(sim.simulation_websocket(old, 'same'))
    await wait_for(lambda: manager.active_connections.get('same') is old)
    old.send(None)
    await asyncio.wait_for(entered.wait(), 2)
    new_task = asyncio.create_task(sim.simulation_websocket(new, 'same'))
    await asyncio.wait_for(new.accepted.wait(), 2)
    new.send('start_pi')
    await asyncio.sleep(0)
    assert events == ['cleanup begin']
    release.set()
    await asyncio.wait_for(old_task, 2)
    await wait_for(lambda: 'start_pi' in events)
    assert events == ['cleanup begin', 'cleanup end', 'start_pi']
    new.send(None)
    await asyncio.wait_for(new_task, 2)
    assert not manager._client_locks


@pytest.mark.asyncio
async def test_cancelled_waiter_releases_reference_and_other_clients_are_independent(route):
    manager, _, _, _ = route
    async with manager.serialized('busy'):
        async def wait():
            async with manager.serialized('busy'):
                raise AssertionError('must not acquire')
        task = asyncio.create_task(wait())
        await wait_for(lambda: manager._client_locks['busy'][1] == 2)
        async with manager.serialized('other'):
            assert len(manager._client_locks) == 2
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert manager._client_locks['busy'][1] == 1
    assert not manager._client_locks


@pytest.mark.asyncio
async def test_old_guest_callback_does_not_send_to_replacement(route, monkeypatch):
    manager, _, _, _ = route
    old, new = Socket(), Socket()
    callbacks = {}

    async def dispatch(ws, client, kind, data, callback):
        callbacks[ws] = callback
        # A handler may await its callback while holding the client lock.
        await callback('system', {'event': 'started'})
        return True

    monkeypatch.setattr(sim, 'dispatch_ws_sim_message', dispatch)
    old_task = asyncio.create_task(sim.simulation_websocket(old, 'same'))
    await wait_for(lambda: manager.active_connections.get('same') is old)
    old.send('start_pi')
    await wait_for(lambda: old in callbacks and len(old.sent) == 1)
    new_task = asyncio.create_task(sim.simulation_websocket(new, 'same'))
    await wait_for(lambda: manager.active_connections.get('same') is new)
    new.send('start_pi')
    await wait_for(lambda: new in callbacks and len(new.sent) == 1)
    await callbacks[old]('system', {'event': 'stale'})
    assert len(old.sent) == 1 and len(new.sent) == 1
    old.send(None)
    new.send(None)
    await asyncio.wait_for(asyncio.gather(old_task, new_task), 2)
    assert not manager._client_locks


@pytest.mark.asyncio
async def test_cancelled_active_session_cleans_up(route):
    manager, disconnect, stop_lib, stop_sub = route
    ws = Socket()
    task = asyncio.create_task(sim.simulation_websocket(ws, 'same'))
    await wait_for(lambda: manager.active_connections.get('same') is ws)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    disconnect.assert_awaited_once_with('same')
    stop_lib.assert_awaited_once_with('same')
    stop_sub.assert_called_once_with('same')
    assert not manager.active_connections and not manager._client_locks
