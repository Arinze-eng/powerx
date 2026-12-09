# Vendored js-sha256

`js-sha256.js` is adapted from Chen, Yi-Cyuan's js-sha256 v0.11.1, MIT licensed: https://github.com/emn178/js-sha256/blob/v0.11.1/src/sha256.js. The copyright notice and complete license are retained in `js-sha256.LICENSE.txt` (which matches the upstream tag). Include that notice in distributions.

Compared with the tagged source, this copy wraps the IIFE in a `const`, forces the browser implementation (`NODE_JS = false`), and replaces the CommonJS/AMD/global export block with an ES module default export. The implementation body was compared against the tagged source; it is not an unmodified upstream file. `js-sha256.d.ts` is a local declaration for the incremental API used here. This comparison is a provenance review, not an independent cryptographic security audit.
