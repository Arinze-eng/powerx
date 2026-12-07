import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CreditBalanceBadge } from '../components/billing/CreditBalanceBadge';
import { creditsApi, type CreditPack, type CreditWallet } from '../lib/creditsApi';
import './CreditsPage.css';

type PacksResult = Awaited<ReturnType<typeof creditsApi.packs>>;

export function CreditsPage() {
  const [packs, setPacks] = useState<PacksResult | null>(null);
  const [wallet, setWallet] = useState<CreditWallet | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    setError('');
    try {
      const [catalog, current] = await Promise.all([creditsApi.packs(), creditsApi.balance()]);
      setPacks(catalog);
      setWallet(current);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load credit information.');
    }
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.all([creditsApi.packs(), creditsApi.balance()])
      .then(([catalog, current]) => {
        if (!active) return;
        setPacks(catalog);
        setWallet(current);
      })
      .catch((e: unknown) => {
        if (active) setError(e instanceof Error ? e.message : 'Could not load credit information.');
      });
    return () => {
      active = false;
    };
  }, []);

  const amount = (pack: CreditPack) => `₦${pack.amount_ngn.toLocaleString('en-NG')}`;

  return (
    <main className="credits-page">
      <header className="credits-page__header">
        <Link className="credits-page__back" to="/editor">
          ← Back to editor
        </Link>
        <CreditBalanceBadge />
      </header>
      <section className="credits-card">
        <p className="credits-eyebrow">AI CREDITS</p>
        <h1>Choose a credit pack</h1>
        <p className="credits-lead">
          Free today:{' '}
          <strong>{wallet === null ? '…' : wallet.freeCredits.toLocaleString()}</strong> of{' '}
          {wallet === null ? '…' : wallet.dailyFreeCredits.toLocaleString()} credits
          {wallet && (
            <span className="credits-reset">
              {' '}
              · resets {new Date(wallet.freeCreditsResetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} UTC
            </span>
          )}
        </p>
        <p className="credits-lead">
          Paid balance: <strong>{wallet === null ? '…' : wallet.credits.toLocaleString()}</strong>{' '}
          credits
        </p>
        <p className="credits-copy">
          Each AI assistant request uses 1 credit. You get free daily credits first; paid credits
          are only used after today's free credits run out. Compiling and simulation are not
          charged.
        </p>
        {error && <p className="credits-alert credits-alert--error">{error}</p>}
        {notice && <p className="credits-alert">{notice}</p>}
        <div className="credits-grid">
          {packs?.packs.map((pack) => (
            <article className="credits-pack" key={pack.id}>
              <div className="credits-pack__quantity">{pack.credits.toLocaleString()}</div>
              <div className="credits-pack__label">credits</div>
              <div className="credits-pack__price">{amount(pack)}</div>
              <a
                className="credits-pack__button"
                href={packs.paymentUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() =>
                  setNotice(
                    `On Flutterwave, pay exactly ${amount(pack)} and use the email address on your account. Credits are added after Flutterwave confirms the payment.`,
                  )
                }
              >
                Buy {pack.credits.toLocaleString()}
              </a>
            </article>
          ))}
        </div>
        <p className="credits-footnote">
          Pay the exact pack amount shown above and enter the same email used for your account.
          Other amounts and unrecognized payer emails are not automatically credited. If your
          verified payment is unmatched, contact the administrator.
        </p>
        <button className="credits-refresh" type="button" onClick={() => void refresh()}>
          Refresh balance
        </button>
      </section>
    </main>
  );
}
