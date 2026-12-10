"""Shared effective-access SQL; aliases must refer to the users row as ``u``."""

# Bulk overrides are independent of the underlying entitlement. A deny wins;
# a time-limited allow augments (never shortens) an active paid/admin period.
ESP32_EXPIRY_SQL = """CASE
  WHEN u.blocked OR o.allowed = FALSE THEN NULL
  ELSE GREATEST(
    CASE WHEN o.allowed = TRUE AND o.expires_at > now() THEN o.expires_at END,
    CASE WHEN e.active AND e.expires_at > now() THEN e.expires_at END)
  END"""
ESP32_JOINS_SQL = """LEFT JOIN powerx_entitlements e ON e.user_id = u.id AND e.entitlement = 'esp32_compile'
LEFT JOIN powerx_esp32_bulk_overrides o ON o.user_id = u.id"""


def is_esp32_fqbn(fqbn: str) -> bool:
    parts = fqbn.strip().lower().split(':')
    return parts[0] == 'esp32' or parts[:2] == ['arduino', 'esp32']
