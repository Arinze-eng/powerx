from app.services.esp32_i2c_slaves import bme280_slave, bmp280_slave


def write(dev, reg, value):
    for e in (1, (reg << 8) | 5, (value << 8) | 5, 3): dev.handle_event(e)


def read(dev, reg, count=1):
    for e in (1, (reg << 8) | 5, 3, 0): dev.handle_event(e)
    result = [dev.handle_event(6) for _ in range(count)]
    dev.handle_event(3)
    return result


def test_registers_and_live_measurement():
    d = bme280_slave({'addr': 0x77, 'temperature': 24, 'pressure': 1013.25, 'humidity': 50})
    assert d.addr == 0x77
    assert read(d, 0xfd, 2) == [0x80, 0]
    assert read(d, 0xd0) == [0x60]
    assert read(d, 0xe1, 7) == [0x6a, 1, 0, 0x14, 0x25, 3, 30]
    write(d, 0xf2, 1); write(d, 0xf4, 0x27)
    first = read(d, 0xf7, 8)
    d.update(temperature=31.5, pressure=990, humidity=75)
    assert read(d, 0xf7, 8) != first
    write(d, 0xf4, 0x25)
    frozen = read(d, 0xf7, 8)
    d.update(humidity=20)
    assert read(d, 0xf7, 8) == frozen
    write(d, 0xe0, 0xb6)
    assert read(d, 0xd0) == [0x60] and read(d, 0xf2) == [0]
    assert read(bmp280_slave({}), 0xd0) == [0x58]


def test_tab_worker_golden_parity():
    for temp, pressure, humidity, expected in [
        (24, 1013.25, 50, [100,42,144,126,20,128,116,179]),
        (-5, 900, 85, [110,98,64,103,144,0,143,208]),
        (31.5, 990, 75, [105,13,240,131,237,128,133,238]),
    ]:
        d = bme280_slave({'temperature':temp, 'pressure':pressure, 'humidity':humidity})
        write(d, 0xf2, 1); write(d, 0xf4, 0x27)
        assert read(d, 0xf7, 8) == expected
