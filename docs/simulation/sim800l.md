# SIM800L virtual local SMS modem

This component is a **local AT-command model**, not a cellular radio, real SIM,
modem emulator, HTTP client, or network connection. No network traffic is made.
The SIM, registration, signal and operator status are fixed simulated values.
There is no call audio, voice calling, GPRS, IP, HTTP, PDU mode, PIN security,
or real phone-number delivery. Unsupported/malformed commands return `ERROR`.

## Wiring and power

Cross the pins: board hardware UART TX → module RX, module TX → board hardware
UART RX, with common GND (and VCC as the visual supply). Use 9600 baud 8N1.
Select an available hardware UART and beware of using a board's console UART for
both the terminal and the modem. Placement follows the circuit's UART fabric;
there is no fallback to a different port when a pin is not connected. Power is
not electrically simulated: a running board supplies the virtual module; stop,
reset or removal clears volatile state and local messages. Actual SIM800L power,
logic levels, current and antenna requirements are **not** modeled or validated.
Remote-engine UART timing uses wall time if the engine provides no guest clock.

## Supported commands

Commands end in CR (CRLF also accepted). Echo starts **off** in this model,
though real modules often default to on. `ATE1` enables and `ATE0` disables it.
The subset is deliberately exact and does not implement all optional arguments:

* `AT`, `ATE0`, `ATE1`: `OK`.
* `AT+CPIN?`, `AT+CSQ`, `AT+CREG?`, `AT+COPS?`: fixed simulated READY,
  20/0, registered home, and operator `LOCAL` respectively. These do not
  indicate any real service.
* `AT+CMGF?`, `AT+CMGF=1`: query/set SMS text mode. Initially mode 0;
  PDU-mode commands and `AT+CMGF=0` are not implemented.
* `AT+CNMI=2,1,0,0,0` enables `+CMTI: "SM",<index>` notifications;
  `AT+CNMI=0,0,0,0,0` disables them (default).
* `AT+CMGS="+15550000001"`: in text mode, prompt `> `; then send up to
  160 ASCII characters followed by Ctrl-Z (byte 0x1a). ESC cancels. The
  message is stored **only in this same instance's local inbox**, with the
  same synthetic sender number. Any other destination returns `ERROR` and
  nothing leaves the simulation. Success returns `+CMGS: <reference>`,
  `OK`, and, if enabled, the `+CMTI` notification.
* `AT+CMGR=<index>` reads an inbox message and marks it read;
  `AT+CMGD=<index>` deletes it. Timestamps are a fixed placeholder. The inbox
  holds at most eight messages; full inbox and missing indexes return `ERROR`.

Example (the `>` is the modem's prompt, not typed):

```text
AT
OK
AT+CMGF=1
OK
AT+CNMI=2,1,0,0,0
OK
AT+CMGS="+15550000001"
> hello<Ctrl-Z>
+CMGS: 1
OK
+CMTI: "SM",1
AT+CMGR=1
+CMGR: "REC UNREAD","+15550000001",,"00/01/01,00:00:00+00"
hello
OK
```

This loopback is a local test stimulus, **not** inter-device messaging. Responses
are paced at 9600 baud against the guest clock when available. The model has a
200-byte command limit and accepts printable ASCII plus CR/LF in message bodies;
there is no Unicode/GSM character-set conversion. Control characters other
than Ctrl-Z and ESC make a draft fail.

The UART transmit queue holds at most 4096 bytes. If a response chunk will not
fit, that whole chunk and all subsequent chunks are dropped until the queue
fully drains; then responses resume. No overrun marker is injected. Commands
and their side effects still execute while output is being dropped, so software
should pace commands and allow their responses to drain. Reset, stop, or removal
clears the queue and the overrun state.
