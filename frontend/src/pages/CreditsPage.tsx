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
  const [transactionId, setTransactionId] = useState('');
  const [requeryBusy, setRequeryBusy] = useState(false);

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
          Free today: <strong>{wallet === null ? '…' : wallet.freeCredits.toLocaleString()}</strong>{' '}
          of {wallet === null ? '…' : wallet.dailyFreeCredits.toLocaleString()} credits
          {wallet && (
            <span className="credits-reset">
              {' '}
              · resets{' '}
              {new Date(wallet.freeCreditsResetAt).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
              })}{' '}
              UTC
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
        <section className="credits-esp32">
          <p className="credits-eyebrow">ESP32 COMPILE PLAN</p>
          <h2>Unlock ESP32 compilation · ₦15,000 per month</h2>
          <p className="credits-copy">
            This plan unlocks manual and AI-assisted ESP32 compilation. Arduino and Raspberry Pi
            compilation remains free.
          </p>
          <p className="credits-copy">
            ESP32 access:{' '}
            <strong>
              {wallet?.esp32CompileAccess
                ? `active until ${new Date(wallet.esp32CompileExpiresAt ?? '').toLocaleDateString()}`
                : 'not active'}
            </strong>
          </p>
          {packs?.plans?.[0] && (
            <a
              className="credits-pack__button"
              href={packs.plans[0].paymentUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() =>
                setNotice(
                  'Pay exactly ₦15,000 with the email on your account, then re-query the transaction below.',
                )
              }
            >
              Pay ₦15,000 for one month of ESP32 access
            </a>
          )}
          <div className="credits-requery">
            <label htmlFor="flutterwave-transaction">Flutterwave transaction ID</label>
            <input
              id="flutterwave-transaction"
              value={transactionId}
              onChange={(e) => setTransactionId(e.target.value)}
              placeholder="Enter the transaction ID after payment"
              maxLength={120}
            />
            <button
              className="credits-refresh"
              type="button"
              disabled={requeryBusy || !transactionId.trim()}
              onClick={async () => {
                setRequeryBusy(true);
                setError('');
                setNotice('');
                try {
                  const result = await creditsApi.requeryPayment(transactionId.trim());
                  if (result.entitlement === 'esp32_compile') {
                    setNotice('Payment verified. ESP32 compilation is now unlocked.');
                    await refresh();
                  } else if (result.status === 'credited') {
                    setNotice(
                      result.duplicate
                        ? 'This payment was already processed.'
                        : 'Payment verified. Credits have been added to your balance.',
                    );
                    await refresh();
                  } else if (result.status === 'pending') {
                    setNotice(
                      'Flutterwave still reports this payment as pending. Re-query again after it completes.',
                    );
                  } else if (result.status === 'wrong_user') {
                    setError('That payment was made with a different account email.');
                  } else if (result.status === 'failed') {
                    setError('Flutterwave reports that payment failed.');
                  } else {
                    setNotice(
                      result.duplicate
                        ? 'This payment was already processed.'
                        : 'The payment did not match this account or an exact plan price.',
                    );
                  }
                } catch (e) {
                  setError(e instanceof Error ? e.message : 'Could not re-query the payment.');
                } finally {
                  setRequeryBusy(false);
                }
              }}
            >
              {requeryBusy ? 'Checking…' : 'Re-query payment'}
            </button>
          </div>
        </section>
        <button className="credits-refresh" type="button" onClick={() => void refresh()}>
          Refresh balance
        </button>
      </section>
    </main>
  );
}
