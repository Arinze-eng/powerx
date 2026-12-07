# Auth test harnesses

- `auth_interop.py` + `auth_interop_node.cjs` — cross-runtime proof that the
  Python primitives match the Node implementation that owns `users`
  (`make` → node verifies → python verifies), plus `db` mode which decrypts real
  stored recovery codes.
- `auth_live_flow.py` — full flow against the live shared database through a
  real uvicorn: signup, stored-format assertions, confirm code, signin,
  duplicate/reserved/validation, recovery reset, admin list/reveal/block, and
  cleanup of its own rows.

Both need `rg_keys.json` (JWT_SECRET / RECOVERY_CODE_KEY) at the workspace root
and network access to the database. They are run manually, not in CI.
