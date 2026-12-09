# Power part artwork attribution

The SVG files in this directory are copied unmodified from the Fritzing
parts library (https://github.com/fritzing/fritzing-parts), breadboard
view, and are licensed under Creative Commons Attribution-ShareAlike 3.0
Unported (CC-BY-SA 3.0), per that repository's LICENSE.txt. These files
remain under CC-BY-SA 3.0; see https://creativecommons.org/licenses/by-sa/3.0/.

Source files (Fritzing `svg/core/`):

| File | Fritzing source |
| --- | --- |
| battery-pack-4aaa.svg | breadboard/batterypack_4xAAA.svg |
| solar-panel-6v.svg | breadboard/generic_small_6V_solar_panel.svg |
| fuse-5x20.svg | breadboard/sparkfun-passives_fuse_5mm_breadboard.svg |
| transformer.svg | breadboard/sparkfun-poweric_transformer_breadboard.svg |
| ldo-ka78r05.svg | breadboard/KA78R05_Low_Dropout_Voltage_Regulator_f20bf48_002.svg |
| boost-ncp1400.svg | breadboard/NCP1400_5V_Step-Up_v11_breadboard.svg |
| buck-lm2596.svg | breadboard/RioRand_LM2596_94ce9810d0922bc731e2f315085d46ab_1_breadboard.svg |
| lipo-charger-mcp73831.svg | breadboard/sparkfun-poweric_sot23-5_breadboard.svg |
| motor-driver-tb6612fng.svg | breadboard/SSOP24_breadboard.svg |
| ldo-lm1117.svg | breadboard/sparkfun-poweric_sot223_breadboard.svg |
| bjt-bd237.svg | breadboard/powertransistor_npn.svg |
| bjt-bd238.svg | breadboard/powertransistor_pnp.svg |

Note on `motor-driver-tb6612fng.svg`: the artwork comes from Fritzing's
SSOP-24 breadboard image, and the connector names are taken from the Fritzing
part `sparkfun-poweric-tb6621fng-.fzp`, whose title and file name read
TB6621FNG. The pinout (AIN1, AIN2, PWMA, STBY, AO1, AO2, BIN1, BIN2, PWMB,
BO1, BO2, VCC, VM, GND) is that of the TB6612FNG, which is the part modelled.

Pin positions in `frontend/src/velxio-elements/power-part-geometry.ts` are
derived from the Fritzing breadboard connectors (`scripts/power-parts/build-assets.py`).

## Additional parts added in this change

The following breadboard SVGs are copied from the Fritzing Parts Library
(https://github.com/fritzing/fritzing-parts), licensed under CC-BY-SA 3.0:

- `diode-rectifier-10a.svg` from `Rectifier Diode 10A.fzp` / `breadboard/P1000K_diode.svg`
- `tvs-sma.svg` from `sparkfun-discretesemi-tvs-.fzp` / `breadboard/sparkfun-discretesemi_sma-diode_breadboard.svg`
- `mosfet-n-power.svg` from `sparkfun-discretesemi-mosfet-nchannel-pth2.fzp` / `breadboard/powertransistor_npn.svg`
- `dc-link-capacitor.svg` from `capacitor_pp_22.5mm.fzp` / `breadboard/capacitor_pp_22.5mm_leg.svg`
- `current-sensor-acs712.svg` from `ACS712 Low Current Sensor Board v12.fzp` / `breadboard/ACS712 Low Current Sensor Board v12_breadboard.svg`
- `h-bridge-power.svg` from `h-bridge.fzp` / `breadboard/h-bridge.svg`

Source repository snapshot used: Fritzing Parts Library, retrieved for this integration.

## KiCad-aligned additions

The following five SVGs are original lightweight artwork created for PowerX. Their pin names and functional conventions follow the official KiCad library organization and symbols, especially `Diode_Bridge`, `Diode`, `Device:R_Shunt`, and `Transistor_FET:Q_PMOS_GDS`; they are not copied from KiCad or Fritzing.

- bridge-rectifier-1a.svg
- diode-schottky-power.svg
- zener-power-5v1.svg
- mosfet-p-power.svg
- current-shunt-10m.svg

- `ic-tp4056.svg`, `ic-mp1584.svg`, `ic-xl6009.svg`: original KiCad-aligned educational artwork created for PowerX.

The five requested IC artworks are original simple SVG fallback artwork created for PowerX and are not copied from KiCad. Pin naming follows KiCad symbol conventions.


## Power-component batch (original artwork)

The following artwork was drawn for PowerX and is not copied from KiCad or Fritzing. Pin names follow the corresponding KiCad device conventions or, for the MPPT module abstraction, the labeled PV/battery ports:

- igbt-ikp15n60t.svg and igbt-ikw40n120h3.svg
- scr-bt151-800r.svg and triac-bta16-600b.svg
- mppt-solar-charger.svg
- ptc-ruef090.svg and mov-v10e275p.svg
- diode-ultrafast-stth8r06.svg, diode-sic-idh10g65c5.svg, and diode-dual-schottky-mbr20100ct.svg
- bridge-rectifier-12a.svg
- battery-12v-sla.svg, battery-24v-sla.svg, and battery-48v-sla.svg

## Power management additions

The following are original PowerX package illustrations with functional pin labels,
not copied KiCad symbols or physical footprint drawings.

- `ic-lm317.svg` — schematic reference `Regulator_Linear:LM317_TO-220`.
- `ic-tl431.svg` — schematic reference `Reference_Voltage:TL431DBZ`.
- `ic-lm4040-2v5.svg` — schematic reference `Reference_Voltage:LM4040DBZ-2.5`.
- `ic-ina180a1.svg` — schematic reference `Amplifier_Current:INA180A1`.
- `ic-tps22919.svg` — schematic reference `Power_Management:TPS22919DCK`.
- `ic-mcp100-300.svg` — schematic reference `Power_Supervisor:MCP100-300D`.
- `ic-icl7660.svg` — schematic reference `Regulator_SwitchedCapacitor:ICL7660`.
