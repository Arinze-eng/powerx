import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { authApi, type PublicUser } from '../lib/authApi';
import {
  listAnnouncements,
  publishAnnouncement,
  retractAnnouncement,
  type Announcement,
} from '../lib/announcements';
import './AdminPage.css';

export function AnnouncementsAdminPage() {
  const retracted = useRef(new Set<string>());
  const [viewer, setViewer] = useState<PublicUser | null>(null);
  const [checking, setChecking] = useState(true);
  const [posts, setPosts] = useState<Announcement[]>([]);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    void authApi
      .me()
      .then(({ user }) => {
        if (!active) return;
        setViewer(user);
        if (user?.role === 'admin') {
          void listAnnouncements()
            .then((items) => {
              if (active)
                setPosts((current) =>
                  [
                    ...current,
                    ...items.filter(
                      (item) =>
                        !retracted.current.has(item.id) &&
                        !current.some((post) => post.id === item.id),
                    ),
                  ].slice(0, 20),
                );
            })
            .catch(() => {
              if (active) setError('Could not load announcements.');
            });
        }
      })
      .catch(() => {
        if (active) setError('Could not check your account session.');
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError('');
    setNotice('');
    if (!title.trim() || !body.trim()) {
      setError('Enter a title and message.');
      return;
    }
    setBusy(true);
    try {
      const post = await publishAnnouncement(title.trim(), body.trim());
      setPosts((items) => [post, ...items].slice(0, 20));
      setTitle('');
      setBody('');
      setNotice('Announcement published. It will appear to users in the editor.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not publish announcement.');
    } finally {
      setBusy(false);
    }
  }

  async function retract(post: Announcement) {
    if (busy || !window.confirm(`Retract "${post.title}"? It will no longer appear in the feed.`))
      return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await retractAnnouncement(post.id);
      retracted.current.add(post.id);
      setPosts((items) => items.filter((item) => item.id !== post.id));
      setNotice('Announcement retracted.');
    } catch {
      setError('Could not retract announcement.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="admin-page">
      <header className="admin-header">
        <h1>Announcements</h1>
        <Link to="/admin">Assistant admin</Link>
      </header>
      {checking ? (
        <p>Checking account…</p>
      ) : viewer?.role !== 'admin' ? (
        <section className="admin-card">
          <p>An administrator account is required.</p>
          <Link to="/login" state={{ from: '/admin/announcements' }}>
            Sign in
          </Link>
        </section>
      ) : (
        <>
          <form className="admin-card" onSubmit={submit}>
            <h2>Post an announcement</h2>
            <p className="admin-muted">
              Published immediately as plain text. The latest 20 are available in the editor.
            </p>
            <label className="admin-field">
              <span>Title</span>
              <input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                maxLength={200}
                required
              />
            </label>
            <label className="admin-field">
              <span>Message</span>
              <textarea
                value={body}
                onChange={(e) => setBody(e.target.value)}
                maxLength={10000}
                required
                rows={7}
              />
            </label>
            <button className="admin-btn admin-btn--primary" disabled={busy} type="submit">
              {busy ? 'Publishing…' : 'Publish'}
            </button>
            {notice && (
              <p role="status" className="admin-notice admin-notice--ok">
                {notice}
              </p>
            )}
          </form>
          <section className="admin-card">
            <h2>Recent announcements</h2>
            {posts.length === 0 ? (
              <p className="admin-muted">No announcements yet.</p>
            ) : (
              posts.map((post) => (
                <article key={post.id}>
                  <h3>{post.title}</h3>
                  <p className="admin-muted">{new Date(post.created_at).toLocaleString()}</p>
                  <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{post.body}</p>
                  <button
                    type="button"
                    className="admin-btn"
                    disabled={busy}
                    onClick={() => void retract(post)}
                  >
                    Retract
                  </button>
                </article>
              ))
            )}
          </section>
        </>
      )}
      {error && (
        <p role="alert" className="admin-notice admin-notice--error">
          {error}
        </p>
      )}
    </main>
  );
}
