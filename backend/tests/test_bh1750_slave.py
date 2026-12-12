from app.services.esp32_i2c_slaves import BH1750Slave, I2C_START_SEND, I2C_START_RECV, I2C_WRITE, I2C_READ, I2C_FINISH


def test_bh1750_qemu_events_and_live_update():
    sensor = BH1750Slave({'addr': 0x5c, 'illumination': 100})
    assert sensor.addr == 0x5c
    def command(*values):
        assert sensor.handle_event(I2C_START_SEND) == 0
        for value in values:
            assert sensor.handle_event((value << 8) | I2C_WRITE) == 0
        sensor.handle_event(I2C_FINISH)
    def read():
        assert sensor.handle_event(I2C_START_RECV) == 0
        value = sensor.handle_event(I2C_READ) * 256 + sensor.handle_event(I2C_READ)
        sensor.handle_event(I2C_FINISH)
        return value
    for mode in (0x10, 0x13, 0x20, 0x23):
        command(mode); assert read() == 120
    for mode in (0x11, 0x21):
        command(mode); assert read() == 240
    command(0x42, 0x6a, 0x10)
    assert read() == int(120 * 74 / 69)
    sensor.update(illumination=1000)
    assert read() == int(1200 * 74 / 69)
    command(0x20)
    sensor.update(illumination=1)
    assert read() == int(1200 * 74 / 69)
    command(1, 7)
    assert read() == 0
    sensor.update(illumination=100000)
    command(0x11)
    assert read() == 65535
