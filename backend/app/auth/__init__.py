"""Account system shared with the existing ReceiptGuard deployment.

Sign up, sign in, recovery codes and the admin view over the same ``users``
table the Node app uses. Nothing here activates unless AUTH_DATABASE_URL is set.
"""

from app.auth.routes import router as auth_router

__all__ = ["auth_router"]
