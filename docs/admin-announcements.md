# Instance announcements

An account with the server's `admin` role can sign in at `/login` and open
`/admin/announcements` (also linked from Assistant admin). Enter a title and
plain-text message and select **Publish**. Posting is immediate. The assistant
admin password alone does not grant posting access; the account token is
validated on every write and blocked or demoted users cannot post.

Announcements are stored in the account PostgreSQL database in
`powerx_announcements`. The account database must be configured, and its role
must be able to create the announcement and retraction tables on first use.
Without a PostgreSQL account database the public feed is empty and posting is
unavailable. Configure `JWT_SECRET` for account authentication before enabling
admin access. It must be a unique, high-entropy secret generated with a
cryptographically secure random generator; keep it private and consistent
across workers. Do not rely on the insecure development fallback. The read
endpoint is public: do not include private or sensitive
information. Admins can retract an announcement after confirmation; its original
record is retained. Retraction prevents future delivery but cannot recall a
message already displayed.

The latest 20 announcements are offered, newest first, to visitors entering the
editor. At most one unseen item is shown per editor entry, ahead of product news;
a late response is deferred until a later entry rather than overlapping the
starter dialog. Seen state is kept in that browser's local storage, scoped to
the API base, not per account or device. The first visit after upgrading may
repeat an announcement because older unscoped state cannot be attributed to
an instance. The last item shown can be reopened from Help → What's new during
that editor session. A local announcement does not consume the product-news daily
quota. Older posts beyond the 20-item feed may not be shown.

Inaccessible feeds are skipped after two seconds so they do not block the
editor. Feed responses are cached per server worker for 15 seconds, including
empty results on failure; other workers may take that long to see a publish or
retraction. A same-worker change during a read triggers one retry; if another
change races that retry, the response is empty rather than potentially stale. No polling or extra worker is used. Announcement bodies are
rendered as plain text, not HTML or Markdown, and are not sent to the
product-news engagement sink.
