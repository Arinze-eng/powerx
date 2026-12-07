import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getToken } from '../../lib/authApi';
import { creditsApi } from '../../lib/creditsApi';
import './CreditBalanceBadge.css';

export function CreditBalanceBadge() {
  const [credits, setCredits] = useState<number | null>(null);
  const signedIn = !!getToken();

  useEffect(() => {
    if (!signedIn) return;
    let live = true;
    const load = () =>
      creditsApi
        .balance()
        .then((r) => {
          if (live) setCredits(r.credits);
        })
        .catch(() => undefined);
    void load();
    const timer = window.setInterval(load, 30_000);
    window.addEventListener('focus', load);
    window.addEventListener('credits-balance-update', load);
    return () => {
      live = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', load);
      window.removeEventListener('credits-balance-update', load);
    };
  }, [signedIn]);

  if (!signedIn) return null;
  return (
    <Link className="credit-balance-badge" to="/credits" title="View and buy AI credits">
      <span className="credit-balance-badge__mark" aria-hidden="true">
        ◈
      </span>
      <span>{credits === null ? 'Credits' : `${credits.toLocaleString()} credits`}</span>
      <span className="credit-balance-badge__plus" aria-hidden="true">
        +
      </span>
    </Link>
  );
}
