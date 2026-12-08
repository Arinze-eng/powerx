# KiCad library references

The official KiCad library download page identifies the maintained KiCad 10.x repositories as GitLab libraries for schematic symbols, PCB footprints, 3D models, and templates:

- https://www.kicad.org/libraries/download/
- https://gitlab.com/kicad/libraries/kicad-symbols
- https://gitlab.com/kicad/libraries/kicad-footprints
- https://gitlab.com/kicad/libraries/kicad-packages3d

KiCad Library Conventions state that libraries are organized by functionality and that symbol names should use standard characters and manufacturer part numbers where appropriate:

- https://klc.kicad.org/

PowerX implementation decision: add a focused first batch of common power-management ICs using the existing KiCad-aligned custom power-part pattern, with educational behavioral SPICE models and explicit warnings that these are not switch-level or datasheet-compliance models.
