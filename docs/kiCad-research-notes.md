# KiCad library references

The official KiCad library download page identifies the maintained KiCad 10.x repositories as GitLab libraries for schematic symbols, PCB footprints, 3D models, and templates:

- https://www.kicad.org/libraries/download/
- https://gitlab.com/kicad/libraries/kicad-symbols
- https://gitlab.com/kicad/libraries/kicad-footprints
- https://gitlab.com/kicad/libraries/kicad-packages3d

KiCad Library Conventions state that libraries are organized by functionality and that symbol names should use standard characters and manufacturer part numbers where appropriate:

- https://klc.kicad.org/

PowerX implementation decision: add a focused first batch of common power-management ICs using the existing KiCad-aligned custom power-part pattern, with educational behavioral SPICE models and explicit warnings that these are not switch-level or datasheet-compliance models.

## Power-family comparison (KiCad symbol snapshot)

Compared with [official KiCad Symbols revision `63659d9`](https://gitlab.com/kicad/libraries/kicad-symbols/-/tree/63659d9742145fe38f5a04081971d3ca3944c313).
Counts are `.kicad_sym` files in the indicated upstream libraries, not numbers
of unique circuit behaviors. They include package aliases and variants. KiCad
schematic symbols and pin definitions are not SPICE models. PowerX uses original
art and implementations; it does not import KiCad schematic graphics.

| KiCad symbol family | Files | PowerX before this batch | Added / still missing |
| --- | ---: | --- | --- |
| `Regulator_Linear` | 1,630 | KA78R05, LM1117, AMS1117 and L7812 approximations | Adjustable LM317; negative regulators such as LM337 remain |
| `Regulator_Switching` / `Regulator_Controller` | 1,074 / 154 | Buck and boost examples including LM2596, MP1584, XL6009; SG3525 PWM | More controllers, isolated topologies and validated switching models remain |
| `Regulator_SwitchedCapacitor` | 40 | No ICL7660 model | ICL7660 internal-clock negative-rail inverter |
| `Regulator_Current` / `Reference_Current` | 2 / 12 | General-purpose sources and loads | Programmable current references such as LM334 remain |
| `Reference_Voltage` | 355 | Power Zener and converter-internal references | Adjustable TL431 and fixed 2.5 V LM4040 shunt references |
| `Amplifier_Current` / `Sensor_Energy` | 152 / 46 | Shunt and Hall current sensing (ACS712/ACS714) | Analog INA180A1; digital INA219 register/bus modeling remains |
| `Power_Management` / `Power_Protection` | 286 / 144 | Existing fuses, PTC, TVS, MOV and selected power parts | TPS22919 load switch; dedicated eFuses, power muxes and ideal-diode controllers remain |
| `Power_Supervisor` | 94 | No MCP100-300 model | MCP100-300 brownout and timed reset |
| `Battery_Management` | 159 | MCP73831 and TP4056 plus generic MPPT | Power-path charging and multi-cell protection/balancing remain |
| `Diode_Bridge` / `Transformer` / `Triac_Thyristor` | 214 / 117 / 52 | Bridge rectifiers, coupled transformer, SCR and TRIAC examples | Remaining package and device variants not expanded into duplicate entries |
| `power` | 102 | Supply sources and ground components | Upstream net labels and ERC flags are not active devices and were not imported as models |

### Simulator scope of this batch

These parts emit electrical solver cards; they are not static images or
ERC-only markers. Pin names are functional canvas labels, not PCB pin numbers.
The models are educational, not qualified for hardware design signoff:

- **TL431 / LM4040:** biased shunt references with finite sink behavior and a
  series feed resistor required. No temperature, noise, or stability curves.
- **INA180A1:** nominal 20 V/V DC gain with analog clipping and finite output
  impedance. No accuracy, bandwidth, or full common-mode specification.
- **LM317:** resistor-divider setpoint, dropout, finite pass current; no
  thermal/SOA or loop-stability model.
- **TPS22919:** enable gating, finite on-resistance and QOD modeled strapped to
  VOUT. NC/QOD are not separately exposed; no surge or thermal protection model.
- **MCP100-300:** steady-state reset plus nominal hysteresis and recovery delay
  in a transient. Separate operating-point solves do not preserve timer history.
- **ICL7660:** switches move charge from the supply through the external flying
  and reservoir capacitors. For a 5 V example, leave NC, LV and OSC open, connect
  10 µF across CAP+/CAP− and 10 µF from GND (positive) to VOUT (negative).
  Only internal clock mode is modeled. No parasitic or temperature behavior.
