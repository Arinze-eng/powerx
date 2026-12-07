"""Admin-managed OpenAI-compatible model + the in-editor assistant.

Modules:
  store.py    SQLite config (endpoints, keys encrypted at rest, settings)
  pool.py     round-robin key pool with cooldowns
  client.py   one non-streaming /chat/completions call
  service.py  rotation, retries, error mapping
  auth.py     admin password -> signed token
  context.py  pluggable context sources (project first)
  tools.py    tool surface per mode
  routes.py   /api/admin/* and /api/assistant/*
"""
