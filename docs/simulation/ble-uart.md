# Virtual BLE-like UART module

This is a **simulator protocol**, not an HM-10, BLE stack, or a real radio. Modules attached to the same active editor workspace can exchange messages in memory; changing workspace or account revokes the old session; no operating-system Bluetooth, network, inter-tab, phone, pairing, GATT, RF, range or security is implemented. Separate editor tabs/processes do not communicate. Power, antenna, logic levels and common-ground electrical behavior are not modeled. The VCC/GND pins are present for representative wiring only.

Connect each module RX to its board's UART TX, TX to UART RX, and GND to GND. Use 9600 baud 8N1. The regular UART fabric routes real firmware bytes over the actual wires; unconnected/miswired legs do not use a console fallback. On UARTs without readable guest clocks, output pacing uses the host clock. The module has no transparent mode; all commands and received data are framed ASCII lines.

Commands are case-sensitive, terminated by CR, LF or CRLF. Responses are surrounded by CRLF, with `OK` or `ERROR`; asynchronous events have no `OK`. Names are 1–16 case-sensitive ASCII letters, digits or underscores; all modules start named `BLE`, not advertising. Names can be changed only while neither advertising nor connected. No persistence across resets.

| Command | Effect |
|---|---|
| `AT` | `OK` |
| `AT+NAME?` | `+NAME:<name>`, `OK` |
| `AT+NAME=<name>` | Set name |
| `AT+ADV=1` | Advertise if disconnected and no other active advertiser uses the name |
| `AT+ADV=0` | Stop advertising |
| `AT+SCAN` | Zero or more sorted `+DEVICE:<name>` lines followed by `OK`; excludes self and non-advertisers |
| `AT+CONNECT=<name>` | Connect to an available advertiser. Initiator gets `+CONNECTED:<name>` then `OK`; peer gets `+CONNECTED:<name>`. Both stop advertising. |
| `AT+SEND=<hex>` | Send 1–64 bytes as an even number of hex digits; peer gets `+DATA:<uppercase hex>`; sender gets `OK` if the whole notification was queued, otherwise `ERROR`. |
| `AT+DISCONNECT` | Connected peer receives `+DISCONNECTED`, requester `OK`; neither advertises automatically. |

Unknown, malformed, unavailable, or overlong (more than 160 characters) commands return `ERROR`. Commands may arrive in fragments. Links are one-to-one. Each module's transmit queue holds 4096 bytes; whole responses/events that don't fit are dropped. A successful send means the event was queued, **not** that firmware read it: disconnected TX wiring, FIFO overrun, reset or stop can still lose bytes. Connection/disconnection notifications and command responses can also be dropped when the queue is full. Reset, stop, removal, rewiring, or editor reattachment disconnect and clear local state/queues; a live peer is notified where possible. Modules resume unadvertised after restart. Simulation clock and UART frame behavior are those of the common UART fabric.

Example using two boards/modules (read all responses before sending the next command): on A `AT+NAME=A`; on B `AT+NAME=B`, `AT+ADV=1`; on A `AT+SCAN`, `AT+CONNECT=B`, `AT+SEND=4869`. B receives `+DATA:4869` (bytes `Hi`). B can reply with `AT+SEND=...`.
