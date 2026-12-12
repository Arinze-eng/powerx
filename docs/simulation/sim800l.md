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
* `AT+CMGS="<number>"`: in text mode, prompt `> `; then send up to
  160 ASCII characters followed by Ctrl-Z (byte 0x1a); ESC cancels. The
  destination is a currently running local instance with that exact number.
  Delivery stores the message in the receiver's inbox, with the sender's number;
  only the receiver emits a notification if it enabled CNMI. Success returns
  `+CMGS: <reference>` and `OK` to the sender. Unknown, ambiguous, invalid or
  stopped destinations return `ERROR`. Destination and capacity are checked
  again at Ctrl-Z, so a disappearing or full receiver fails without delivery.
* `AT+CMGR=<index>` reads an inbox message and marks it read;
  `AT+CMGD=<index>` deletes it. Timestamps are a fixed placeholder. Each receiver inbox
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

## Local addressing

Set each component's `phoneNumber` property in the editor (or via the AI
component-property tool). Use `+` followed by 1–15 digits, the first nonzero;
matching is exact, with no normalization. Instances default to `+15550000001`
for backward-compatible self-loopback: a send to one's own number always
returns to that same instance, even if other instances retain that default.
For peer SMS, **both** sender and receiver must have unique valid numbers among
running instances. Duplicate sender or destination numbers reject peer sends
rather than selecting a recipient. Invalid numbers cannot send or receive.
Number changes apply immediately, even during a draft; delivery rechecks the
current address at Ctrl-Z. No routing occurs across tabs, processes, editors,
users, or real phones. The network is an in-memory registry for the current
editor workspace, not external networking. Workspace replacement or account changes
revoke it. Removal unregisters the modem;
stopping or resetting clears its inbox, draft, settings and queued UART output.

Responses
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
