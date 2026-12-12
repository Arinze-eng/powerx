import copy
import json
import math

from app.ai.snapshot_tools import execute_tool


def workspace():
    return {'name': 'test', 'board_type': 'arduino-uno', 'active_board_id': 'uno',
            'boards_json': json.dumps([{'id':'uno','boardKind':'arduino-uno','x':100,'y':200,'activeFileGroupId':'group-uno','languageMode':'arduino','serialBaudRate':0}]),
            'components_json':'[]', 'wires_json':'[]',
            'file_groups':[{'groupId':'group-uno','files':[{'name':'sketch.ino','content':'before'}]}],
            'files':[{'name':'sketch.ino','content':'before'}], 'code':'before', 'libraries_json':'[]'}


def call(ws, name, **args):
    return execute_tool(name, json.dumps(args), ws)


def good(ws, name, **args):
    result = call(ws, name, **args)
    assert result['ok'], result
    return result['data']


def test_build_uno_led_resistor_and_roundtrip():
    ws = workspace()
    resistor = good(ws, 'add_component', type='resistor', x=500, y=250, properties={'rotation':0,'value':'220'})['id']
    # Complete this connection before adding the LED, whose obstacle dimensions
    # are not known offline. Endpoint components need no obstacle box.
    good(ws,'add_wire',from_component_id=resistor,from_pin='2',to_component_id='uno',to_pin='GND.1')
    led = good(ws, 'add_component', type='led', x=400, y=250, properties={'color':'green'})['id']
    good(ws,'add_wire',from_component_id='uno',from_pin='13',to_component_id=led,to_pin='A')
    good(ws,'add_wire',from_component_id=led,from_pin='C',to_component_id=resistor,to_pin='1')
    wires=json.loads(ws['wires_json']); components=json.loads(ws['components_json'])
    assert wires[1]['start'] == {'componentId':'uno','pinName':'13','x':225,'y':209}
    assert (wires[1]['end']['x'],wires[1]['end']['y']) == (431,298)
    assert (wires[2]['end']['x'],wires[2]['end']['y']) == (506,261.65)
    assert wires[0]['end']['x'] == 215.5
    assert components[1]['properties']['color']=='green'
    good(ws,'set_property',component_id=resistor,key='value',value='330')
    good(ws,'move_component',component_id=led,x=450,y=300)
    wires=json.loads(ws['wires_json'])
    assert (wires[1]['end']['x'],wires[1]['end']['y']) == (481,348)
    assert (wires[2]['start']['x'],wires[2]['start']['y']) == (471,348)
    good(ws,'move_board',board_id='uno',x=120,y=220)
    wires=json.loads(ws['wires_json']); assert (wires[1]['start']['x'],wires[1]['start']['y'])==(245,229)
    ws = json.loads(json.dumps(ws))
    good(ws,'remove_component',component_id=led)
    assert len(json.loads(ws['wires_json']))==1
    good(ws,'remove_wire',wire_id=json.loads(ws['wires_json'])[0]['id'])
    assert json.loads(ws['wires_json']) == []


def test_files_and_multiboard_groups():
    ws=workspace(); good(ws,'write_file',path='sketch.ino',content='hello')
    assert ws['code']=='hello' and ws['file_groups'][0]['files'][0]['content']=='hello'
    other=good(ws,'add_board',type='arduino-nano',x=0,y=0)['id']
    good(ws,'write_file',path='lib/header.h',content='x')
    assert good(ws,'read_file',path='lib/header.h')['content']=='x'
    good(ws,'set_active_board',board_id='uno'); assert ws['code']=='hello'
    assert not call(ws,'read_file',path='lib/header.h')['ok']
    good(ws,'remove_board',board_id=other)
    assert len(ws['file_groups'])==1 and ws['active_board_id']=='uno'
    good(ws,'remove_board',board_id='uno'); assert ws['active_board_id'] is None


def test_bad_inputs_are_atomic():
    ws=workspace(); led=good(ws,'add_component',type='led',x=4,y=5)['id']
    for name,args in [('add_wire',{'from_component_id':'uno','from_pin':'wrong','to_component_id':led,'to_pin':'A'}),
                      ('add_component',{'type':'not-real','x':1,'y':2}),
                      ('add_component',{'type':'led','x':math.nan,'y':0}),
                      ('write_file',{'path':'../test','content':'bad'}),
                      ('compile',{}),('set_property',{'component_id':led,'key':'color','value':'nope'})]:
        before=copy.deepcopy(ws); result=call(ws,name,**args)
        assert not result['ok'],result
        assert ws==before
    before=copy.deepcopy(ws)
    for arg in ('{', '[]', '{"x":NaN}'):
        assert not execute_tool('add_component',arg,ws)['ok']
        assert ws==before


def test_wire_and_geometry_restrictions():
    ws=workspace(); led=good(ws,'add_component',type='led',x=0,y=0,properties={'flip':True})['id']
    resistor=good(ws,'add_component',type='resistor',x=200,y=0,properties={'rotation':90})['id']
    wire=good(ws,'add_wire',from_component_id='uno',from_pin='5V',to_component_id=led,to_pin='A')['id']
    assert json.loads(ws['wires_json'])[0]['end']['x']==21
    for tool,args in [('set_property',{'component_id':led,'key':'flip','value':False}),
                      ('add_wire',{'from_component_id':'uno','from_pin':'5V','to_component_id':led,'to_pin':'A'})]:
        before=copy.deepcopy(ws); assert not call(ws,tool,**args)['ok']; assert ws==before
    # A known rotated resistor must be calculated, not a stale saved endpoint.
    raw=json.loads(ws['wires_json']); raw[0]['end']={'componentId':resistor,'pinName':'1','x':123,'y':456}; ws['wires_json']=json.dumps(raw)
    result = good(ws,'add_wire',from_component_id=resistor,from_pin='1',to_component_id=led,to_pin='C')
    assert 'could not be independently verified' not in result['note']
    assert json.loads(ws['wires_json'])[-1]['start']['x'] != 123
    assert wire


def test_catalogue_and_skill():
    ws=workspace()
    assert good(ws,'describe_part',type='resistor')['properties']
    assert good(ws,'list_parts',query='led')['parts']
    assert not call(ws,'list_parts',query='mosfet 100v 30a')['ok']
    assert good(ws,'read_component_skill')['loaded']
    assert any(b['id']=='arduino-uno' for b in good(ws,'list_boards')['supported'])


def test_seated_and_malformed_snapshots_fail_atomically():
    ws=workspace(); b=json.loads(ws['boards_json']); b[0]['seatedOn']='bb'; ws['boards_json']=json.dumps(b)
    before=copy.deepcopy(ws); assert not call(ws,'move_board',board_id='uno',x=1,y=2)['ok']; assert ws==before
    ws['wires_json']='oops'; before=copy.deepcopy(ws)
    assert not call(ws,'remove_board',board_id='uno')['ok']; assert ws==before


def test_bounds_boolean_types_and_active_group_failure():
    ws=workspace(); led=good(ws,'add_component',type='led',x=9990,y=9990)['id']
    for tool,args in [
        ('add_wire',{'from_component_id':'uno','from_pin':'13','to_component_id':led,'to_pin':'A'}),
        ('set_property',{'component_id':led,'key':'flip','value':'false'}),
        ('move_component',{'component_id':led,'x':False,'y':1}),
    ]:
        before=copy.deepcopy(ws); assert not call(ws,tool,**args)['ok']; assert ws==before
    b=json.loads(ws['boards_json']); b[0]['activeFileGroupId']='missing'; ws['boards_json']=json.dumps(b)
    before=copy.deepcopy(ws); assert not call(ws,'set_active_board',board_id='uno')['ok']; assert ws==before


def test_snapshot_seating_and_wire_deletion_are_safe():
    ws=workspace(); led=good(ws,'add_component',type='led',x=300,y=100)['id']
    wid=good(ws,'add_wire',from_component_id='uno',from_pin='5V',to_component_id=led,to_pin='A')['id']
    wires=json.loads(ws['wires_json']); wires[0]['bb']=True; ws['wires_json']=json.dumps(wires)
    for tool,args in [('remove_wire',{'wire_id':wid}),('move_component',{'component_id':led,'x':400,'y':100})]:
        before=copy.deepcopy(ws); assert not call(ws,tool,**args)['ok']; assert ws==before


def test_default_resistor_is_wireable_and_routing_warning_is_truthful():
    import pytest
    ws = workspace()
    r = good(ws, 'add_component', type='resistor-220', x=400, y=250)
    assert json.loads(ws['components_json'])[0]['properties']['rotation'] == 90
    result = good(ws, 'add_wire', from_component_id='uno', from_pin='13',
                  to_component_id=r['id'], to_pin='1')
    wire = json.loads(ws['wires_json'])[0]
    assert (wire['end']['x'], wire['end']['y']) == pytest.approx((435.35, 232))
    assert wire['waypoints'] == [] and 'not an electrical safety check' in result['note']
    assert not call(ws, 'electrical_check')['ok']


def test_catalogue_known_pins_instruments_and_power_search_limit():
    ws = workspace()
    assert good(ws, 'describe_part', type='resistor-220')['pins'] == 2
    assert good(ws, 'describe_part', type='pushbutton')['pins'] == 4
    unknown = good(ws, 'describe_part', type='rgb-led')
    assert unknown['pins'] is None and 'unavailable' in unknown['pin_count_note']
    assert good(ws, 'list_parts', query='multimeter')['total'] == 2
    assert 'series' in good(ws, 'describe_part', type='instr-ammeter')['description']
    for query in ['mosfet 100V 20A', '10kV', '1mA']:
        assert not call(ws, 'list_parts', query=query)['ok']


def test_argument_schema_rejects_unknown_and_missing_fields_atomically():
    ws = workspace()
    before = copy.deepcopy(ws)
    for name, args in [('add_component', {'type':'led', 'x':1,'y':2,'colour':'red'}),
                       ('move_board', {'board_id':'uno','x':1}),
                       ('list_parts', {'limits':1})]:
        assert not call(ws, name, **args)['ok']
        assert ws == before


def test_shared_file_group_and_legacy_libraries_survive_board_removal():
    ws = workspace()
    boards = json.loads(ws['boards_json'])
    boards.append({'id':'other', 'boardKind':'arduino-nano', 'x':0,'y':0,
                   'activeFileGroupId':'group-uno', 'languageMode':'arduino'})
    ws['boards_json'] = json.dumps(boards)
    ws['libraries_json'] = '["LegacyLib"]'
    good(ws, 'remove_board', board_id='uno')
    assert ws['active_board_id'] == 'other'
    assert ws['file_groups'][0]['files'][0]['content'] == 'before'
    assert json.loads(ws['libraries_json']) == ['LegacyLib']


def test_explicit_library_manifests_are_recomputed():
    ws = workspace()
    boards = json.loads(ws['boards_json'])
    boards[0]['libraries'] = ['One']
    boards.append({'id':'other','boardKind':'arduino-nano','x':0,'y':0,
                   'activeFileGroupId':'group-other', 'libraries':['Two']})
    ws['boards_json'] = json.dumps(boards)
    ws['file_groups'].append({'groupId':'group-other','files':[{'name':'sketch.ino','content':'two'}]})
    ws['libraries_json'] = '["One","Two"]'
    good(ws,'remove_board',board_id='uno')
    assert json.loads(ws['libraries_json']) == ['Two']
    assert ws['code'] == 'two' and ws['board_type'] == 'arduino-nano'


def test_saved_wire_endpoints_conflict_and_seat_wires_are_not_used():
    ws = workspace()
    part = good(ws,'add_component',type='led',x=0,y=0,properties={'rotation':90})['id']
    led = good(ws,'add_component',type='led',x=300,y=0)['id']
    def w(wid, x, bb=False):
        return {'id':wid,'start':{'componentId':part,'pinName':'A','x':x,'y':0},
                'end':{'componentId':'uno','pinName':'13','x':225,'y':209},
                'waypoints':[], 'color':'#000', 'bb':bb}
    ws['wires_json'] = json.dumps([w('one',1),w('two',2)])
    before = copy.deepcopy(ws)
    assert not call(ws,'add_wire',from_component_id=part,from_pin='A',to_component_id=led,to_pin='A')['ok']
    assert ws == before
    ws['wires_json'] = json.dumps([w('one',1,True)])
    before = copy.deepcopy(ws)
    assert not call(ws,'add_wire',from_component_id=part,from_pin='A',to_component_id=led,to_pin='A')['ok']
    assert ws == before


def test_embedded_catalogue_matches_frontend_public_metadata():
    from pathlib import Path
    from app.ai.snapshot_tools import _CATALOGUE
    source = json.loads((Path(__file__).resolve().parents[2] /
                         'frontend/public/components-metadata.json').read_text())['components']
    by_id = {p['id']: p for p in source}
    copied = {p['id']: p for p in _CATALOGUE}
    assert set(by_id) - set(copied) == {'arduino-uno', 'arduino-nano', 'arduino-mega', 'esp32-devkit-v1'}
    assert set(copied) - set(by_id) == {'instr-voltmeter', 'instr-ammeter'}
    for item in _CATALOGUE:
        if item['id'] not in by_id:
            continue
        for field, value in item.items():
            if field == 'pinCount' and (item['id'] == 'resistor' or item['id'].startswith('resistor-')):
                assert value == 2
            else:
                assert value == by_id[item['id']].get(field), (item['id'], field)


def test_bad_category_is_not_silently_ignored():
    result = call(workspace(), 'list_parts', category='nonexistent')
    assert not result['ok'] and 'category' in result['data']['error']


def test_native_board_tables_match_frontend_pininfo_and_footprints():
    """Compare *every* embedded pad to the actual TS source, not hand-made fixtures."""
    import re
    from pathlib import Path
    from app.ai.snapshot_tools import _BOARD_GEOMETRY
    root = Path(__file__).resolve().parents[2] / 'frontend/src'
    esp = (root/'components/velxio-components/Esp32Element.ts').read_text()
    pico = (root/'components/velxio-components/PiPicoWElement.ts').read_text()
    sizes = (root/'utils/boardGeometry.ts').read_text()
    def pins(source, name):
        body = re.search(r'const ' + name + r' = \[(.*?)\];', source, re.S).group(1)
        return {n:(float(x),float(y)) for n,x,y in re.findall(
            r"\{ name: '([^']+)', x: ([0-9.]+), y: ([0-9.]+)", body)}
    sources = {'esp32':'PINS_ESP32','esp32-s3':'PINS_ESP32_S3',
               'esp32-c3':'PINS_ESP32_C3','esp32-devkit-c-v4':'PINS_ESP32_DEVKIT_C_V4',
               'esp32-cam':'PINS_ESP32_CAM','wemos-lolin32-lite':'PINS_WEMOS_LOLIN32',
               'arduino-nano-esp32':'PINS_ARDUINO_NANO_ESP32',
               'aitewinrobot-esp32c3-supermini':'PINS_AITEWIN_C3'}
    for kind, source in sources.items():
        assert _BOARD_GEOMETRY[kind][1] == pins(esp, source)
    for kind in ('raspberry-pi-pico','pi-pico-w'):
        assert _BOARD_GEOMETRY[kind][1] == pins(pico, 'PINS_PI_PICO_W')
    header = pins(esp, 'PINS_XIAO_HEADER')
    assert _BOARD_GEOMETRY['xiao-esp32-c3'][1] == header
    assert _BOARD_GEOMETRY['xiao-esp32-s3'][1] == {**header, **pins(esp,'BACK_PADS_XIAO_ESP32_S3')}
    for kind, (size, _) in _BOARD_GEOMETRY.items():
        text = re.escape(kind) if kind == 'esp32' else "'" + re.escape(kind) + "'"
        m = re.search(text + r': \{ w: (\d+), h: (\d+) \}', sizes)
        assert m and size == tuple(map(int,m.groups())), kind


def test_real_rotated_scaled_multiboard_and_breadboard_wiring():
    import pytest
    ws = workspace()
    pico = good(ws, 'add_board', type='raspberry-pi-pico', x=300,y=100)['id']
    esp = good(ws, 'add_board', type='esp32-s3', x=600,y=100)['id']
    boards = json.loads(ws['boards_json'])
    for board in boards:
        if board['id'] == pico: board.update(rotation=90, scale=0.5)
        if board['id'] == esp: board.update(rotation=270, scale=1)
    ws['boards_json'] = json.dumps(boards)
    bb = good(ws,'add_component',type='breadboard',x=20,y=500)['id']
    good(ws,'add_wire',from_component_id=pico,from_pin='GP0',to_component_id=bb,to_pin='1t.a')
    good(ws,'add_wire',from_component_id=esp,from_pin='48',to_component_id=bb,to_pin='tp.6')
    mini = good(ws,'add_component',type='breadboard-mini',x=800,y=400)['id']
    good(ws,'add_wire',from_component_id=bb,from_pin='63b.j',to_component_id=mini,to_pin='17b.j')
    wires = json.loads(ws['wires_json'])
    # Pico pin (8,17) transformed about the board footprint centre (52.5,132).
    assert (wires[0]['start']['x'],wires[0]['start']['y']) == pytest.approx((410,209.75))
    assert (wires[0]['end']['x'],wires[0]['end']['y']) == pytest.approx((40.56,554))
    # ESP32 S3 (121,229) rotates about its own 128 x 350 footprint.
    assert (wires[1]['start']['x'],wires[1]['start']['y']) == pytest.approx((718,218))
    assert (wires[1]['end']['x'],wires[1]['end']['y']) == pytest.approx((26+(25.33+6*7.2)*4/3, 506+14.4*4/3))
    assert (wires[2]['start']['x'],wires[2]['start']['y']) == pytest.approx((26+(10.92+62*7.2)*4/3,506+115.2*4/3))
    assert (wires[2]['end']['x'],wires[2]['end']['y']) == pytest.approx((806+(11.82+16*7.2)*4/3,406+99.06*4/3))
    # Exact physical pad names and nonexistent holes cannot be synthesized.
    # An unrelated mini breadboard has unknown obstacle dimensions.
    before = copy.deepcopy(ws)
    assert not call(ws,'add_wire',from_component_id=pico,from_pin='3V3',to_component_id=bb,to_pin='bn.50')['ok']
    assert ws == before
    for invalid in ('0t.a','64t.a','1t.f','tp.51','1b.a','tp.01'):
        before = copy.deepcopy(ws)
        assert not call(ws,'add_wire',from_component_id=pico,from_pin='GP1',to_component_id=bb,to_pin=invalid)['ok']
        assert ws == before
    before = copy.deepcopy(ws)
    assert not call(ws,'add_wire',from_component_id=pico,from_pin='GP1',to_component_id=mini,to_pin='tp.1')['ok']
    assert ws == before


def test_native_component_pin_geometry_and_rotated_failure():
    import pytest
    ws = workspace()
    parts = [('capacitor','2',(58.8,5.65)),('inductor','1',(0,5.65)),
             ('capacitor-electrolytic','−',(25.5,53)),('dc-fan','VCC',(0,48)),
             ('incandescent-lamp-230v','2',(100,90)),('junction','J',(5,5))]
    for index, (kind,pin,offset) in enumerate(parts):
        ws = workspace()
        cid = good(ws,'add_component',type=kind,x=400,y=index*150,properties={'rotation':0})['id']
        good(ws,'add_wire',from_component_id=cid,from_pin=pin,to_component_id='uno',to_pin='13')
        ep = json.loads(ws['wires_json'])[-1]['start']
        assert (ep['x'],ep['y']) == pytest.approx((406+offset[0],index*150+6+offset[1]))
    ws = workspace()
    bb = good(ws,'add_component',type='breadboard-mini',x=0,y=0,properties={'rotation':90})['id']
    before = copy.deepcopy(ws)
    assert not call(ws,'add_wire',from_component_id=bb,from_pin='1t.a',to_component_id='uno',to_pin='13')['ok']
    assert ws == before


def test_stm32_geometry_matches_real_frontend_tables_and_inline_boards():
    import re
    import pytest
    from pathlib import Path
    from app.ai.snapshot_tools import _BOARD_GEOMETRY
    source = (Path(__file__).resolve().parents[2]/'frontend/src/components/velxio-components/Stm32BluePillElement.ts').read_text()
    for kind, table in [('stm32-bluepill','BLUEPILL_PINS'), ('stm32-bluepill-f103cb','BLUEPILL_PINS'),
                        ('stm32-blackpill','BLACKPILL_PINS'), ('stm32-blackpill-f401','BLACKPILL_PINS')]:
        body = re.search(r'const '+table+r': PinDef\[\] = \[(.*?)\];',source,re.S).group(1)
        pins = {}
        for name,x,y in re.findall(r"\{ name: '([^']+)', x: (\d+), y: (\d+) \}",body):
            pins.setdefault(name, (int(x),int(y))) # JS .find chooses first duplicate
        assert _BOARD_GEOMETRY[kind][1] == pins
    for kind in ('stm32-f4-discovery','stm32-olimex-h405','stm32-netduino-plus2','stm32-netduino2'):
        body = re.search("'"+kind+r"': inlineConfig\(\{(.*?)\}\)",source,re.S).group(1)
        pins = {}
        for side,x in [('left',9),('right',149)]:
            names = re.findall(r"'([^']+)'",re.search(side+r': \[(.*?)\]',body,re.S).group(1))
            for i,name in enumerate(names): pins.setdefault(name,(x,30.5+i*13))
        assert _BOARD_GEOMETRY[kind][1] == pins
    ws = workspace()
    b = good(ws,'add_board',type='stm32-f4-discovery',x=100,y=300)['id']
    led = good(ws,'add_component',type='led',x=0,y=0)['id']
    boards = json.loads(ws['boards_json']); boards[-1]['rotation']=180; ws['boards_json']=json.dumps(boards)
    good(ws,'add_wire',from_component_id=b,from_pin='PD15',to_component_id=led,to_pin='A')
    ep = json.loads(ws['wires_json'])[-1]['start']
    assert (ep['x'],ep['y']) == pytest.approx((109,439.5))
    # Repeated GND follows UI's first match, never a last-entry dict overwrite.
    b2 = good(ws,'add_board',type='stm32-bluepill',x=0,y=0)['id']
    good(ws,'add_wire',from_component_id=b2,from_pin='GND',to_component_id=led,to_pin='C')
    ep = json.loads(ws['wires_json'])[-1]['start']
    assert (ep['x'],ep['y']) == (18,243)


def test_native_component_pin_data_matches_editor_sources():
    import re
    import pytest
    from pathlib import Path
    root = Path(__file__).resolve().parents[2]/'frontend/src/velxio-elements'
    ws = workspace()
    for kind,filename in [('capacitor','capacitor-element.ts'),('inductor','inductor-element.ts'),
                          ('capacitor-electrolytic','capacitor-electrolytic-element.ts'),
                          ('dc-fan','fan-element.ts'),('incandescent-lamp-230v','incandescent-lamp-element.ts'),
                          ('junction','junction-element.ts')]:
        ws = workspace()
        source = (root/filename).read_text()
        body = re.search(r'pinInfo(?:\s*:\s*\w+\[\])?\s*=\s*\[(.*?)\]',source,re.S).group(1)
        pins = re.findall(r"\{ name: '([^']+)', x: ([0-9.]+), y: ([0-9.]+)",body)
        assert pins, kind
        cid = good(ws,'add_component',type=kind,x=20,y=30,properties={'rotation':0})['id']
        for name,x,y in pins:
            good(ws,'add_wire',from_component_id=cid,from_pin=name,to_component_id='uno',to_pin='13')
            ep = json.loads(ws['wires_json'])[-1]['start']
            assert (ep['x'],ep['y']) == pytest.approx((26+float(x),36+float(y)))


def test_visual_aliases_cannot_create_electrically_misleading_board_wires():
    # The UI's *visual* fallback D13 -> GP13 conflicts with Pico simulation's
    # D13 -> GPIO6 (NANO_RP2040_PIN_MAP). It must not be saved as D13.
    from pathlib import Path
    source = (Path(__file__).resolve().parents[2] / 'frontend/src/utils/boardPinMapping.ts').read_text()
    assert 'D13: 6,' in source
    ws = workspace()
    pico = good(ws, 'add_board', type='raspberry-pi-pico', x=0, y=0)['id']
    led = good(ws, 'add_component', type='led', x=500, y=0)['id']
    for pin in ('D13', '3.3V', '5V', 'GND2', 'GP013', 'gnd'):
        before = copy.deepcopy(ws)
        result = call(ws, 'add_wire', from_component_id=pico, from_pin=pin,
                      to_component_id=led, to_pin='A')
        assert not result['ok'] and 'exact pad name' in result['data']['error']
        assert ws == before
    good(ws, 'add_wire', from_component_id=pico, from_pin='GP13', to_component_id=led, to_pin='A')
    assert json.loads(ws['wires_json'])[0]['start']['pinName'] == 'GP13'


def test_stale_saved_endpoint_does_not_legitimize_invalid_known_pin():
    ws = workspace()
    breadboard = good(ws, 'add_component', type='breadboard', x=0, y=0)['id']
    ws['wires_json'] = json.dumps([{'id':'old',
        'start':{'componentId':'uno','pinName':'D13','x':225,'y':209},
        'end':{'componentId':breadboard,'pinName':'64t.a','x':0,'y':0}}])
    for item, pin in [('uno', 'D13'), (breadboard, '64t.a')]:
        before = copy.deepcopy(ws)
        result = call(ws, 'add_wire', from_component_id=item, from_pin=pin,
                      to_component_id='uno', to_pin='13')
        assert not result['ok']
        assert ws == before


def test_wokwi_uno_led_and_resistor_geometry_against_installed_package():
    # Directly compare the embedded coordinates to the installed Wokwi element,
    # not a second copy of our tables. Backend-only installations may omit npm.
    import re
    from pathlib import Path
    import pytest
    from app.ai.snapshot_tools import _UNO_PINS
    root = Path(__file__).resolve().parents[2] / 'frontend/node_modules/@wokwi/elements/dist/esm'
    if not (root / 'arduino-uno-element.js').exists():
        pytest.skip('frontend dependencies not installed')
    uno = (root / 'arduino-uno-element.js').read_text()
    block = re.search(r'this\.pinInfo = \[(.*?)\];', uno, re.S).group(1)
    expected = {name:(float(x),float(y)) for name,x,y in re.findall(
        r"\{ name: '([^']+)', x: ([0-9.]+), y: ([0-9.]+)", block)}
    assert _UNO_PINS == expected
    resistor = (root / 'resistor-element.js').read_text()
    block = re.search(r'this\.pinInfo = \[(.*?)\];', resistor, re.S).group(1)
    assert re.findall(r"\{ name: '([^']+)', x: ([0-9.]+), y: ([0-9.]+)", block) == [
        ('1', '0', '5.65'), ('2', '58.8', '5.65')]
    led = (root / 'led-element.js').read_text()
    assert 'const anodeX = this.flip ? 15 : 25;' in led
    assert 'const cathodeX = this.flip ? 25 : 15;' in led
    assert "name: 'A', x: anodeX, y: 42" in led
    assert "name: 'C', x: cathodeX, y: 42" in led


def test_board_rotation_rounding_and_scale_clamping():
    import pytest
    from app.ai.snapshot_tools import _board_pin
    # Uno's pin 13 is (125, 9); footprint center is (137, 101).
    assert _board_pin({'boardKind':'arduino-uno', 'rotation':45, 'scale':0.1}, '13') == pytest.approx((155.4,98.6))
    assert _board_pin({'boardKind':'arduino-uno', 'rotation':-45, 'scale':3}, '13') == pytest.approx((113,-83))
    assert _board_pin({'boardKind':'arduino-uno', 'rotation':-90, 'scale':0}, '13') == pytest.approx((45,113))


def test_rotated_static_component_pin_positions_and_exact_names():
    import pytest
    # These are the browser offsetWidth/offsetHeight of the source-defined
    # DynamicComponent wrappers, not the SVG viewBox or the pin span.
    cases = [
        ('resistor', '1', (0, 5.65), (71, 23)),
        ('resistor-220', '2', (58.8, 5.65), (71, 23)),
        ('capacitor', '2', (58.8, 5.65), (71, 23)),
        ('inductor', '1', (0, 5.65), (71, 23)),
        ('capacitor-electrolytic', '−', (25.5, 53), (46, 65)),
        ('junction', 'J', (5, 5), (22, 22)),
    ]
    for kind, pin, (px,py), (w,h) in cases:
        for angle in (0,90,180,270):
            ws=workspace()
            cid=good(ws,'add_component',type=kind,x=500,y=400,properties={'rotation':angle})['id']
            good(ws,'add_wire',from_component_id=cid,from_pin=pin,to_component_id='uno',to_pin='13')
            ep=json.loads(ws['wires_json'])[0]['start']
            dx,dy=px+6-w/2,py+6-h/2
            tx,ty={0:(dx,dy),90:(-dy,dx),180:(-dx,-dy),270:(dy,-dx)}[angle]
            assert (ep['x'],ep['y']) == pytest.approx((500+w/2+tx,400+h/2+ty))
            before=copy.deepcopy(ws)
            assert not call(ws,'add_wire',from_component_id=cid,from_pin='bogus',to_component_id='uno',to_pin='12')['ok']
            assert ws==before


def test_static_wrapper_dimensions_are_tied_to_frontend_sources():
    from pathlib import Path
    import pytest
    from app.ai.snapshot_tools import _component_box
    root=Path(__file__).resolve().parents[2]/'frontend'
    dynamic=(root/'src/components/DynamicComponent.tsx').read_text()
    calculator=(root/'src/utils/pinPositionCalculator.ts').read_text()
    assert "border: '2px solid transparent'" in dynamic and "padding: '4px'" in dynamic
    assert 'const wrapperW = wrapper.offsetWidth;' in calculator
    assert 'const wrapperH = wrapper.offsetHeight;' in calculator
    for kind, filename in [('capacitor','capacitor-element.ts'),('inductor','inductor-element.ts'),
                           ('capacitor-electrolytic','capacitor-electrolytic-element.ts'),('junction','junction-element.ts')]:
        src=(root/'src/velxio-elements'/filename).read_text()
        assert ':host{display:flex}' in src
        dims = {'capacitor': ('15.645mm','3mm'), 'inductor': ('15.645mm','3mm'),
                'capacitor-electrolytic': ('9mm','14mm'), 'junction': ('10','10')}[kind]
        assert f'width="{dims[0]}" height="{dims[1]}"' in src
    resistor=root/'node_modules/@wokwi/elements/dist/esm/resistor-element.js'
    if not resistor.exists(): pytest.skip('frontend dependencies not installed')
    src=resistor.read_text()
    assert 'display: flex;' in src and 'width="15.645mm"' in src and 'height="3mm"' in src
    assert [_component_box(k) for k in ('resistor','capacitor','inductor','capacitor-electrolytic','junction')] == [
        (71,23),(71,23),(71,23),(46,65),(22,22)]


def test_obstacle_routing_elbow_grid_and_unavailable_geometry():
    from app.ai.snapshot_tools import _route
    start={'x':0,'y':0}; end={'x':200,'y':100}
    one={'id':'one','metadataId':'resistor','x':80,'y':-11,'properties':{'rotation':0}}
    # First elbow hits this obstacle; alternative elbow goes around it.
    assert _route(start,end,[one],set()) == [{'x':0,'y':100}]
    two={'id':'two','metadataId':'resistor','x':-30,'y':50,'properties':{'rotation':0}}
    route=_route(start,end,[one,two],set())
    assert len(route)>=2
    points=[(0,0)]+[(p['x'],p['y']) for p in route]+[(200,100)]
    rects=[(71,-20,160,21),(-39,41,50,82)]  # 9px conservative clearance
    for a,b in zip(points,points[1:]):
        assert a[0]==b[0] or a[1]==b[1]
        for l,t,r,bt in rects:
            if a[1]==b[1]: assert not (t<a[1]<bt and max(min(a[0],b[0]),l)<min(max(a[0],b[0]),r))
            else: assert not (l<a[0]<r and max(min(a[1],b[1]),t)<min(max(a[1],b[1]),bt))
    ws=workspace()
    led=good(ws,'add_component',type='led',x=400,y=200)['id']
    unknown=good(ws,'add_component',type='rgb-led',x=600,y=200)['id']
    before=copy.deepcopy(ws)
    result=call(ws,'add_wire',from_component_id='uno',from_pin='13',to_component_id=led,to_pin='A')
    assert not result['ok'] and 'Obstacle geometry' in result['data']['error'] and ws==before
    good(ws,'remove_component',component_id=unknown)
    blocker=good(ws,'add_component',type='junction',x=220,y=204)['id']
    before=copy.deepcopy(ws)
    result=call(ws,'add_wire',from_component_id='uno',from_pin='13',to_component_id=led,to_pin='A')
    assert not result['ok'] and 'endpoint is inside' in result['data']['error'] and ws==before
    assert blocker


def test_actual_add_wire_detours_and_rejects_fabricated_resistor():
    ws=workspace()
    led=good(ws,'add_component',type='led',x=400,y=250)['id']
    obstacle=good(ws,'add_component',type='resistor',x=300,y=198,properties={'rotation':0})['id']
    result=good(ws,'add_wire',from_component_id='uno',from_pin='13',to_component_id=led,to_pin='A')
    wire=json.loads(ws['wires_json'])[0]
    assert wire['waypoints']==[{'x':225,'y':298}]
    assert 'boards and existing wires are not obstacles' in result['note']
    components=json.loads(ws['components_json'])
    next(c for c in components if c['id']==obstacle)['metadataId']='resistor-invented'
    ws['components_json']=json.dumps(components)
    before=copy.deepcopy(ws)
    result=call(ws,'add_wire',from_component_id='uno',from_pin='12',to_component_id=led,to_pin='C')
    assert not result['ok'] and 'Obstacle geometry' in result['data']['error']
    assert ws==before


def test_moving_unwired_obstacle_warns_existing_wires_are_not_rerouted():
    ws=workspace()
    led=good(ws,'add_component',type='led',x=400,y=250)['id']
    good(ws,'add_wire',from_component_id='uno',from_pin='13',to_component_id=led,to_pin='A')
    obstacle=good(ws,'add_component',type='junction',x=600,y=500)['id']
    before=ws['wires_json']
    result=good(ws,'move_component',component_id=obstacle,x=240,y=200)
    assert 'not obstacle-rerouted' in result['note'] and ws['wires_json']==before


def test_static_wokwi_tables_are_extracted_from_pinned_sources():
    """Every embedded coordinate and tag must track the actual upstream source."""
    import re
    from pathlib import Path
    import pytest
    from app.ai.snapshot_tools import _WOKWI_STATIC_PINS
    root = Path(__file__).resolve().parents[2]
    meta = json.loads((root/'frontend/public/components-metadata.json').read_text())['components']
    by_id = {part['id']: part for part in meta}
    assert json.loads((root/'frontend/package.json').read_text())['dependencies']['@wokwi/elements'] == '1.9.2'
    package = root/'frontend/node_modules/@wokwi/elements'
    if not package.exists():
        pytest.skip('source comparison requires the pinned frontend dependency')
    assert json.loads((package/'package.json').read_text())['version'] == '1.9.2'
    for kind, expected in _WOKWI_STATIC_PINS.items():
        text = (package/'dist/cjs'/f'{kind}-element.js').read_text()
        assert by_id[kind]['tagName'] == f'wokwi-{kind}'
        assert f"customElement)('wokwi-{kind}')" in text
        assert text.count('this.pinInfo =') == 1
        body = re.search(r'this\.pinInfo\s*=\s*\[(.*?)\];', text, re.S).group(1)
        literals = re.findall(r"\{\s*name:\s*'([^']+)',\s*x:\s*(-?[\d.]+),\s*y:\s*(-?[\d.]+)", body)
        assert len(literals) == len(re.findall(r'\bname:', body)) == len(expected), kind
        assert {name:(float(x),float(y)) for name,x,y in literals} == expected, kind


def test_every_static_wokwi_pad_uses_exact_unrotated_editor_offset():
    import pytest
    from app.ai.snapshot_tools import _WOKWI_STATIC_PINS, _pin
    for kind, pins in _WOKWI_STATIC_PINS.items():
        obj = {'id':'part', 'metadataId':kind, 'x':13, 'y':29, 'properties':{'rotation':0}}
        for name, (x,y) in pins.items():
            result, reused = _pin({}, 'part', name, [obj], [], [])
            assert not reused
            assert result['pinName'] == name
            assert (result['x'],result['y']) == pytest.approx((19+x,35+y))


def test_static_wokwi_wires_and_fail_closed_unverified_geometry():
    import pytest
    ws = workspace()
    sensor = good(ws, 'add_component', type='hc-sr04', x=400, y=250)['id']
    result = good(ws, 'add_wire', from_component_id=sensor, from_pin='TRIG',
                  to_component_id='uno', to_pin='13')
    assert 'could not be independently verified' not in result['note']
    endpoint = json.loads(ws['wires_json'])[0]['start']
    assert (endpoint['x'],endpoint['y']) == (487.3,350.5)
    good(ws, 'move_component', component_id=sensor, x=410, y=270)
    endpoint = json.loads(ws['wires_json'])[0]['start']
    assert (endpoint['x'],endpoint['y']) == pytest.approx((497.3,370.5))
    # Imported snapshot properties can override pinInfo, so no embedded table
    # is authoritative in that situation, even with a saved wire endpoint.
    components = json.loads(ws['components_json'])
    for prop, val, pin, phrase in [('rotation',90,'TRIG','Rotated'),
                                    ('pinInfo',[], 'TRIG','overridden'),
                                    ('rotation',0,'BOGUS','exact pad')]:
        components[0]['properties'] = {prop:val}
        ws['components_json'] = json.dumps(components)
        before = copy.deepcopy(ws)
        result = call(ws,'add_wire',from_component_id=sensor,from_pin=pin,
                      to_component_id='uno',to_pin='12')
        assert not result['ok'] and phrase in result['data']['error']
        assert ws == before


def test_describe_part_reports_validated_json_types_not_ui_control_types():
    ws = workspace()
    properties = {p['name']: p for p in good(ws, 'describe_part', type='led')['properties']}
    assert properties['value']['type'] == 'boolean'
    assert properties['value']['default'] is False
    assert properties['flip']['type'] == 'boolean'
    assert properties['flip']['default'] is False
    assert properties['brightness']['type'] == 'number'
    assert properties['color']['type'] == 'string'
    assert properties['lightColor']['type'] == 'scalar'
    rgb = {p['name']: p for p in good(ws, 'describe_part', type='rgb-led')['properties']}
    assert rgb['ledRed']['type'] == 'number'
    assert rgb['common']['type'] == 'string'


def test_led_value_boolean_and_exact_string_compatibility_on_add_and_set():
    ws = workspace()
    default = good(ws, 'add_component', type='led', x=0, y=0)
    assert default['properties']['value'] is False
    assert json.loads(ws['components_json'])[0]['properties']['value'] is False
    for incoming, expected in [(True, True), (False, False), ('true', True), ('false', False)]:
        result = good(ws, 'add_component', type='led', x=0, y=0,
                      properties={'value': incoming})
        assert result['properties']['value'] is expected
        part = next(p for p in json.loads(ws['components_json']) if p['id'] == result['id'])
        assert part['properties']['value'] is expected
        updated = good(ws, 'set_property', component_id=default['id'], key='value', value=incoming)
        assert updated['value'] is expected
        assert json.loads(ws['components_json'])[0]['properties']['value'] is expected
    # A wired LED supports the same non-geometric property update.
    wired_ws = workspace()
    wired = good(wired_ws, 'add_component', type='led', x=400, y=250)['id']
    good(wired_ws, 'add_wire', from_component_id='uno', from_pin='13',
         to_component_id=wired, to_pin='A')
    assert good(wired_ws, 'set_property', component_id=wired, key='value', value='false')['value'] is False
    assert json.loads(wired_ws['components_json'])[0]['properties']['value'] is False


def test_led_value_rejects_invalid_inputs_atomically_on_add_and_set():
    ws = workspace()
    led = good(ws, 'add_component', type='led', x=0, y=0)['id']
    for invalid in ['TRUE', 'False', ' true', 'false ', '', '0', '1', 0, 1, 0.0, None, [], {}]:
        for tool, args in [
            ('add_component', {'type':'led', 'x':0, 'y':0, 'properties':{'value':invalid}}),
            ('set_property', {'component_id':led, 'key':'value', 'value':invalid}),
        ]:
            before = copy.deepcopy(ws)
            assert not call(ws, tool, **args)['ok'], (tool, invalid)
            assert ws == before


def test_led_flip_stays_strict_and_other_properties_are_not_coerced():
    ws = workspace()
    led = good(ws, 'add_component', type='led', x=0, y=0,
               properties={'flip': True})['id']
    assert good(ws, 'set_property', component_id=led, key='flip', value=False)['value'] is False
    for value in ['true', 'false', 0, 1, None]:
        for tool, args in [
            ('add_component', {'type':'led', 'x':0, 'y':0, 'properties':{'flip':value}}),
            ('set_property', {'component_id':led, 'key':'flip', 'value':value}),
        ]:
            before = copy.deepcopy(ws)
            assert not call(ws, tool, **args)['ok']
            assert ws == before
    resistor = good(ws, 'add_component', type='resistor', x=0, y=0,
                    properties={'value':'false'})
    assert resistor['properties']['value'] == 'false'
    assert good(ws, 'set_property', component_id=resistor['id'], key='value', value='true')['value'] == 'true'
    for tool, args in [
        ('add_component', {'type':'rgb-led', 'x':0, 'y':0, 'properties':{'ledRed':'true'}}),
        ('set_property', {'component_id':led, 'key':'brightness', 'value':'false'}),
    ]:
        before = copy.deepcopy(ws)
        assert not call(ws, tool, **args)['ok']
        assert ws == before



def test_esp32_board_starts_with_powerx_sketch_entrypoint():
    ws = workspace()
    result = good(ws, 'add_board', type='esp32', x=100, y=100)
    boards = json.loads(ws['boards_json'])
    board = next(board for board in boards if board['id'] == result['id'])
    group = next(group for group in ws['file_groups'] if group['groupId'] == board['activeFileGroupId'])
    assert [file['name'] for file in group['files']] == ['powerx-sketch.ino']


def test_labeled_obstacles_bound_text_overflow_and_route_detours():
    from app.ai.snapshot_tools import _routing_rect
    # Chromium/Wokwi 1.9.2 measured an unbreakable 40-W LED label painting
    # from x+6 to x+383 (past the 52px wrapper). Never route across it.
    for kind in ('led', 'pushbutton'):
        label = 'W' * 40
        props = {'label': label}
        left, top, right, bottom = _routing_rect(kind, props, 300, 200)
        assert left <= 300 and top <= 200
        assert right >= 300 + 6 + (377 if kind == 'led' else 453)
        assert bottom >= 200 + (92 if kind == 'led' else 93)
        ws = workspace()
        end = good(ws, 'add_component', type='junction', x=2500, y=198)['id']
        good(ws, 'add_component', type=kind, x=1000, y=198, properties=props)
        good(ws, 'add_wire', from_component_id='uno', from_pin='13',
             to_component_id=end, to_pin='J')
        wire = json.loads(ws['wires_json'])[0]
        assert wire['waypoints']
        l,t,r,b = _routing_rect(kind, props, 1000, 198)
        points = [wire['start']] + wire['waypoints'] + [wire['end']]
        for a, z in zip(points, points[1:]):
            if a['y'] == z['y']:
                assert not (t-9 < a['y'] < b+9 and max(min(a['x'], z['x']), l-9) < min(max(a['x'], z['x']), r+9))
            else:
                assert a['x'] == z['x']
                assert not (l-9 < a['x'] < r+9 and max(min(a['y'], z['y']), t-9) < min(max(a['y'], z['y']), b+9))


def test_labeled_button_and_led_pins_and_wired_label_changes():
    for kind, pin, expected in [('led', 'A', (431, 298)),
                                 ('pushbutton', '1.r', (473, 269))]:
        ws = workspace()
        obj = good(ws, 'add_component', type=kind, x=400, y=250,
                   properties={'label': 'Hello world'})['id']
        good(ws, 'add_wire', from_component_id='uno', from_pin='13',
             to_component_id=obj, to_pin=pin)
        before = ws['wires_json']
        ep = json.loads(before)[0]['end']
        assert (ep['x'], ep['y']) == expected
        for label in ('Changed label', '', 'α long label'):
            result = good(ws, 'set_property', component_id=obj, key='label', value=label)
            assert 'not obstacle-rerouted' in result['note']
            assert ws['wires_json'] == before
        assert json.loads(ws['components_json'])[0]['properties']['label'] == 'α long label'
        for key, value in ([('rotation', 90), ('flip', True)] if kind == 'led'
                           else [('rotation', 90), ('pressed', True)]):
            snapshot = copy.deepcopy(ws)
            assert not call(ws, 'set_property', component_id=obj, key=key, value=value)['ok']
            assert ws == snapshot


def test_labeled_obstacle_and_label_change_fail_closed_for_unsafe_cases():
    from app.ai.snapshot_tools import _routing_rect
    for kind in ('led', 'pushbutton'):
        for props in ({'label': 'test', 'rotation': 90}, {'label': 'Ω'},
                      {'label': 'x' * 129}, {'label': 'x\ny'}, {'label': True},
                      {'label': 'test', 'pinInfo': 'overridden'}):
            assert _routing_rect(kind, props, 0, 0) is None
        ws = workspace()
        obj = good(ws, 'add_component', type=kind, x=400, y=250)['id']
        # A saved rotated instance may already have wires even when offline
        # cannot derive its endpoint; label changes still must not move pins.
        components = json.loads(ws['components_json'])
        components[0]['properties']['rotation'] = 90
        ws['components_json'] = json.dumps(components)
        ws['wires_json'] = json.dumps([{'id': 'old',
            'start': {'componentId': obj, 'pinName': 'A', 'x': 400, 'y': 250},
            'end': {'componentId': 'uno', 'pinName': '13', 'x': 225, 'y': 209}}])
        old = copy.deepcopy(ws)
        assert not call(ws, 'set_property', component_id=obj, key='label', value='new')['ok']
        assert ws == old
        # A rotated labeled obstacle fails atomically rather than using an
        # oversized rectangle with the wrong (label-dependent) pivot.
        components[0]['properties']['label'] = 'old'
        ws['components_json'] = json.dumps(components)
        other = good(ws, 'add_component', type='junction', x=900, y=0)['id']
        old = copy.deepcopy(ws)
        result = call(ws, 'add_wire', from_component_id='uno', from_pin='12',
                      to_component_id=other, to_pin='J')
        assert not result['ok'] and 'Obstacle geometry' in result['data']['error']
        assert ws == old


def test_wokwi_labeled_geometry_source_contract():
    from pathlib import Path
    import pytest
    root = Path(__file__).resolve().parents[2] / 'frontend'
    led = root / 'node_modules/@wokwi/elements/dist/esm/led-element.js'
    button = root / 'node_modules/@wokwi/elements/dist/esm/pushbutton-element.js'
    if not led.exists() or not button.exists():
        pytest.skip('frontend dependencies not installed')
    led, button = led.read_text(), button.read_text()
    assert 'width: 40px;' in led and 'line-height: 1;' in led
    assert "name: 'A', x: anodeX, y: 42" in led
    assert 'width="17.802mm"' in button and 'font-size: 12px;' in button
    assert "name: '1.r', x: 67, y: 13" in button
    dynamic = (root / 'src/components/DynamicComponent.tsx').read_text()
    assert "transformOrigin: 'center center'" in dynamic
    assert "(elementRef.current as any)[key] =" in dynamic
    assert "border: '2px solid transparent'" in dynamic and "padding: '4px'" in dynamic


def test_wired_6mm_button_label_preserves_unrotated_pin_coordinates():
    ws = workspace()
    button = good(ws, 'add_component', type='pushbutton-6mm', x=400, y=250)['id']
    good(ws, 'add_wire', from_component_id=button, from_pin='1.l',
         to_component_id='uno', to_pin='13')
    saved = ws['wires_json']
    assert good(ws, 'set_property', component_id=button, key='label', value='START')['value'] == 'START'
    assert ws['wires_json'] == saved
    before = copy.deepcopy(ws)
    assert not call(ws, 'set_property', component_id=button, key='rotation', value=90)['ok']
    assert ws == before
    props = json.loads(ws['components_json'])
    props[0]['properties']['rotation'] = 90
    ws['components_json'] = json.dumps(props)
    before = copy.deepcopy(ws)
    assert not call(ws, 'set_property', component_id=button, key='label', value='NEXT')['ok']
    assert ws == before


def test_editor_ground_alias_saves_exact_pad_on_transformed_board_and_preserves_exact_gnd():
    ws = workspace()
    pico = good(ws, 'add_board', type='raspberry-pi-pico', x=300, y=100)['id']
    pi = good(ws, 'add_board', type='raspberry-pi-3', x=570, y=100)['id']
    boards = json.loads(ws['boards_json'])
    next(b for b in boards if b['id'] == pico).update(rotation=90, scale=0.5)
    ws['boards_json'] = json.dumps(boards)
    led = good(ws, 'add_component', type='led', x=800, y=200)['id']
    result = good(ws, 'add_wire', from_component_id=pico, from_pin='GND',
                  to_component_id=led, to_pin='C')
    assert result['from'] == pico + '.GND.1'
    good(ws, 'add_wire', from_component_id=led, from_pin='A',
         to_component_id=pi, to_pin='GND')
    wires = json.loads(ws['wires_json'])
    # Pico GND.1 (8,42), rotated and scaled about (52.5,132).
    assert wires[0]['start'] == {'componentId': pico, 'pinName': 'GND.1', 'x': 397.5, 'y': 209.75}
    assert wires[0]['color'] == '#000000'
    # The Pi's first exact GND is physical header pad 6, not a suffix alias.
    assert wires[1]['end']['pinName'] == 'GND'
    import pytest
    assert (wires[1]['end']['x'], wires[1]['end']['y']) == pytest.approx((623.58, 106.3))


def test_canonical_ground_alias_rejects_self_and_reversed_duplicate_without_mutating():
    ws = workspace()
    led = good(ws, 'add_component', type='led', x=500, y=200)['id']
    before = copy.deepcopy(ws)
    result = call(ws, 'add_wire', from_component_id='uno', from_pin='GND',
                  to_component_id='uno', to_pin='GND.1')
    assert not result['ok'] and 'different pins' in result['data']['error']
    assert ws == before
    good(ws, 'add_wire', from_component_id=led, from_pin='C',
         to_component_id='uno', to_pin='GND')
    wires = json.loads(ws['wires_json'])
    assert wires[0]['end']['pinName'] == 'GND.1'
    for saved_name, requested_name in [('GND.1', 'GND'), ('GND', 'GND.1')]:
        wires[0]['end']['pinName'] = saved_name
        ws['wires_json'] = json.dumps(wires)
        before = copy.deepcopy(ws)
        result = call(ws, 'add_wire', from_component_id='uno', from_pin=requested_name,
                      to_component_id=led, to_pin='C')
        assert not result['ok'] and 'already connected' in result['data']['error']
        assert ws == before
    # GND.2 is still a different physical pad, even though it is also ground.
    good(ws, 'add_wire', from_component_id='uno', from_pin='GND.2',
         to_component_id=led, to_pin='C')


def test_actuator_catalogue_and_exact_pad_geometry():
    import pytest
    from app.ai.snapshot_tools import _PARTS
    assert _PARTS['solenoid-valve-5v']['pinCount'] == 2
    assert _PARTS['mosfet-driver-2n7000']['pinCount'] == 3
    for kind, pins in [('solenoid-valve-5v', {'+': (0,42), '-': (112,42)}),
                       ('mosfet-driver-2n7000', {'SIG': (0,20), 'GND': (0,50), 'OUT': (100,35)})]:
        for pin, (x,y) in pins.items():
            ws = workspace()
            cid = good(ws, 'add_component', type=kind, x=400, y=200)['id']
            good(ws, 'add_wire', from_component_id=cid, from_pin=pin, to_component_id='uno', to_pin='13')
            ep = json.loads(ws['wires_json'])[-1]['start']
            assert (ep['x'], ep['y']) == pytest.approx((406+x, 206+y))
        ws = workspace()
        cid = good(ws, 'add_component', type=kind, x=400, y=200)['id']
        assert not call(ws, 'add_wire', from_component_id=cid, from_pin='invalid', to_component_id='uno', to_pin='13')['ok']


def test_neopixel_strip_catalog_and_offline_pins():
    ws = workspace()
    result = good(ws, 'list_parts', query='ws2812b strip', category='output')
    assert any(p['id'] == 'neopixel-strip' for p in result['parts'])
    desc = good(ws, 'describe_part', type='neopixel-strip')
    assert desc['pins'] == 3
    strip = good(ws, 'add_component', type='neopixel-strip', x=400, y=200)['id']
    good(ws, 'add_wire', from_component_id='uno', from_pin='6', to_component_id=strip, to_pin='DIN')
    end = json.loads(ws['wires_json'])[0]['end']
    assert (end['x'], end['y']) == (416, 236)
    before = copy.deepcopy(ws)
    assert not call(ws, 'add_wire', from_component_id='uno', from_pin='5V', to_component_id=strip, to_pin='DOUT')['ok']
    assert ws == before


def test_reed_catalogue_add_and_wire_real_pins():
    ws = workspace()
    assert any(p['id'] == 'reed-switch' for p in good(ws, 'list_parts', query='magnetic door')['parts'])
    part = good(ws, 'describe_part', type='reed-switch')
    assert part['pins'] == 2
    assert 'not supported' in part['description']
    reed = good(ws, 'add_component', type='reed-switch', x=400, y=250)['id']
    good(ws, 'add_wire', from_component_id='uno', from_pin='2', to_component_id=reed, to_pin='1')
    good(ws, 'add_wire', from_component_id=reed, from_pin='2', to_component_id='uno', to_pin='GND.1')
    wires = json.loads(ws['wires_json'])
    assert (wires[0]['end']['x'], wires[0]['end']['y']) == (406, 296)
    assert (wires[1]['start']['x'], wires[1]['start']['y']) == (546, 296)
    good(ws, 'set_property', component_id=reed, key='closed', value=True)
    assert json.loads(ws['components_json'])[0]['properties']['closed'] is True
    before = copy.deepcopy(ws)
    assert not call(ws, 'add_wire', from_component_id=reed, from_pin='3', to_component_id='uno', to_pin='3')['ok']
    assert ws == before


def test_sim800l_catalogue_and_offline_geometry():
    from app.ai.snapshot_tools import _pin, ToolError
    import pytest
    ws = workspace()
    assert any(p['id'] == 'sim800l' and p['pins'] == 4
               for p in good(ws, 'list_parts', query='sim800l', category='communication')['parts'])
    desc = good(ws, 'describe_part', type='sim800l')
    assert desc['pins'] == 4 and '+15550000001' in desc['description']
    assert any(p['name'] == 'phoneNumber' and p['default'] == '+15550000001' for p in desc['properties'])
    assert 'unique phoneNumber' in desc['simulation_limits']
    for limit in ('same instance', 'real phone', 'GPRS/IP/HTTP', 'power', 'reset', 'overrun'):
        assert limit in desc['simulation_limits']
    skill = good(ws, 'read_component_skill')['content']
    assert 'sim800l | SIM800L' in skill and 'same instance' in skill
    modem = good(ws, 'add_component', type='sim800l', x=400, y=200)['id']
    assert good(ws, 'set_property', component_id=modem, key='phoneNumber', value='+15550000002')['value'] == '+15550000002'
    comp = json.loads(ws['components_json'])[0]
    for name, y in [('VCC', 228), ('GND', 248), ('TX', 268), ('RX', 288)]:
        pin, reused = _pin(ws, modem, name, [comp], [], [])
        assert (pin['x'], pin['y'], reused) == (416, y, False)
    good(ws, 'add_wire', from_component_id='uno', from_pin='1', to_component_id=modem, to_pin='RX')
    assert json.loads(ws['wires_json'])[0]['end']['y'] == 288
    for props, pin in [({}, 'rx'), ({'rotation': 90}, 'RX'), ({'pinInfo': []}, 'RX')]:
        bad = dict(comp, properties=props)
        with pytest.raises(ToolError):
            _pin(ws, modem, pin, [bad], [], [])


def test_ble_uart_catalogue_skill_and_geometry():
    from app.ai.snapshot_tools import _pin, _PARTS, ToolError
    from pathlib import Path
    import pytest
    ws = workspace()
    kind = 'ble-uart-virtual'
    public = json.loads((Path(__file__).resolve().parents[2] / 'frontend/public/components-metadata.json').read_text())
    meta = next(p for p in public['components'] if p['id'] == kind)
    assert _PARTS[kind] == meta
    assert any(p['id'] == kind and p['pins'] == 4 for p in good(ws, 'list_parts', query='ble-uart', category='communication')['parts'])
    desc = good(ws, 'describe_part', type=kind)
    assert 'no real BLE' in desc['simulation_limits']
    skill = good(ws, 'read_component_skill')['content']
    assert 'ble-uart-virtual' in skill and 'AT+SEND' in skill
    part = good(ws, 'add_component', type=kind, x=400, y=200)['id']
    comp = json.loads(ws['components_json'])[0]
    for name, y in [('VCC', 228), ('GND', 248), ('TX', 268), ('RX', 288)]:
        pin, reused = _pin(ws, part, name, [comp], [], [])
        assert (pin['x'], pin['y'], reused) == (416, y, False)
    good(ws, 'add_wire', from_component_id='uno', from_pin='1', to_component_id=part, to_pin='RX')
    with pytest.raises(ToolError):
        _pin(ws, part, 'rx', [comp], [], [])
