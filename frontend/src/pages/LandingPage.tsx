/**
 * Landing page for the Minis Electronics Compiler — the public face of the site.
 *
 * Every claim here is checked against this build: board list from
 * types/board.ts, part count from components-metadata.json, example count from
 * src/data/examples*.ts, AI tool list from backend/app/ai/tools.py. If a number
 * changes, change it here too rather than inflating it.
 */

import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { authApi, getToken, type PublicUser } from '../lib/authApi';
import './LandingPage.css';

const STATS = [
  { value: '30', label: 'boards emulated' },
  { value: '158', label: 'components' },
  { value: '1,166', label: 'worked examples' },
  { value: '20', label: 'AI actions' },
];

const BOARDS = [
  ['Arduino', 'Uno · Nano · Mega · ATtiny85'],
  ['ESP32', 'S3 · C3 · CAM · Nano ESP32 · XIAO'],
  ['Raspberry Pi', 'Pico · Pico W · Pi 1 → 5'],
  ['STM32', 'Blue Pill · Black Pill · F4 Discovery'],
];

const FEATURES = [
  {
    title: 'Real silicon, not a toy model',
    body: 'AVR boards run actual machine code through an AVR8 core, so GPIO, timers, interrupts and USART behave the way they do on hardware. ESP32 and STM32 boot real firmware under QEMU.',
    tag: 'CPU emulation',
  },
  {
    title: 'Analog circuits that actually solve',
    body: 'A transistor bias network, an op-amp filter or a rectifier is solved by an ngspice MNA engine in your browser — with voltmeter and ammeter probes you can place anywhere.',
    tag: 'SPICE engine',
  },
  {
    title: 'Wires that route themselves',
    body: 'Drop a part and connect pins; the wire finds its own path around everything else on the board and you can still drag any segment afterwards.',
    tag: 'Auto-routing',
  },
  {
    title: 'Libraries, resolved for you',
    body: 'Search and install Arduino libraries, compile them into the project, and IntelliSense completes the headers you just added.',
    tag: 'arduino-cli',
  },
  {
    title: 'Nothing leaves your machine',
    body: 'Projects are single .vlx files. No account is needed to keep one, no server holds your work, and the whole stack is self-hostable.',
    tag: 'AGPL-3.0',
  },
  {
    title: 'Serial monitor built in',
    body: 'Read what your sketch prints, type back into it, and watch baud-rate mismatches surface immediately instead of as mystery characters.',
    tag: 'USART',
  },
];

const AI_STEPS = [
  ['Describe it', '"Build a traffic light with a pedestrian button and a 7-segment countdown."'],
  ['It draws the circuit', 'Places every part, picks real component IDs, routes the wires.'],
  ['It writes the sketch', 'Creates the .ino, adds the libraries it needs.'],
  ['It builds and debugs', 'Compiles, reads the errors, patches the code, compiles again.'],
  ['It runs and verifies', 'Starts the simulation, reads the serial output, answers prompts.'],
];

export function LandingPage() {
  const [user, setUser] = useState<PublicUser | null>(null);

  useEffect(() => {
    if (!getToken()) return;
    void authApi
      .me()
      .then((r) => setUser(r.user))
      .catch(() => undefined);
  }, []);

  return (
    <div className="lp">
      <header className="lp-nav">
        <div className="lp-wrap lp-nav__in">
          <span className="lp-brand">
            <span className="lp-brand__mark">⚡</span> Minis Electronics Compiler
          </span>
          <nav className="lp-nav__links">
            <a href="#capabilities">Capabilities</a>
            <a href="#boards">Boards</a>
            <a href="#ai">AI assistant</a>
            <a href="#examples">Examples</a>
          </nav>
          <div className="lp-nav__cta">
            {user ? (
              <>
                {user.role === 'admin' && <Link className="lp-btn lp-btn--ghost" to="/admin">Admin</Link>}
                <Link className="lp-btn lp-btn--primary" to="/editor">
                  Open editor
                </Link>
              </>
            ) : (
              <>
                <Link className="lp-btn lp-btn--ghost" to="/login">
                  Sign in
                </Link>
                <Link className="lp-btn lp-btn--primary" to="/signup">
                  Create account
                </Link>
              </>
            )}
          </div>
        </div>
      </header>

      <main>
        <section className="lp-hero">
          <div className="lp-wrap">
            <p className="lp-kicker">Circuit simulator · Arduino · ESP32 · STM32 · SPICE</p>
            <h1 className="lp-h1">
              Design a circuit. Write the code.
              <br />
              <span className="lp-h1__accent">Watch it actually run.</span>
            </h1>
            <p className="lp-lede">
              A full electronics workbench in your browser — real CPU emulation, a SPICE solver for analog, and an AI
              assistant that draws the wiring, writes the firmware, compiles it and debugs it with you.
            </p>
            <div className="lp-actions">
              {/* A real anchor, not a button+onClick: it can be hovered,
                  middle-clicked into a new tab and crawled. RequireAuth sends an
                  anonymous visitor to /login from here, which is the point. */}
              <Link className="lp-btn lp-btn--lg lp-btn--primary" to="/editor">
                Launch the simulator
              </Link>
              <a className="lp-btn lp-btn--lg lp-btn--ghost" href="#ai">
                See what the AI does
              </a>
            </div>
            {!user && (
              <p className="lp-note">
                Free account required —{' '}
                <Link to="/signup">sign up</Link> or <Link to="/login">sign in</Link>. Your projects stay on your
                device either way.
              </p>
            )}

            <dl className="lp-stats">
              {STATS.map((s) => (
                <div key={s.label}>
                  <dt>{s.value}</dt>
                  <dd>{s.label}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>

        <section className="lp-section" id="capabilities">
          <div className="lp-wrap">
            <h2 className="lp-h2">What this thing can do</h2>
            <p className="lp-sub">
              Not a schematic drawer with a fake play button. The code you write executes, the analog nodes solve, and
              a wrong connection fails the way it would fail on a bench.
            </p>
            <div className="lp-grid lp-grid--3">
              {FEATURES.map((f) => (
                <article key={f.title} className="lp-card">
                  <span className="lp-card__tag">{f.tag}</span>
                  <h3>{f.title}</h3>
                  <p>{f.body}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section className="lp-section lp-section--alt" id="boards">
          <div className="lp-wrap">
            <h2 className="lp-h2">Boards on the bench</h2>
            <p className="lp-sub">Each family runs on the engine that matches its silicon.</p>
            <div className="lp-grid lp-grid--4">
              {BOARDS.map(([name, list]) => (
                <div key={name} className="lp-board">
                  <strong>{name}</strong>
                  <span>{list}</span>
                </div>
              ))}
            </div>
            <p className="lp-footnote">
              Plus breadboards, LEDs, resistors, capacitors, transistors, MOSFETs, op-amps, logic gates, displays,
              motors and sensors — 158 parts in total.
            </p>
          </div>
        </section>

        <section className="lp-section" id="ai">
          <div className="lp-wrap">
            <h2 className="lp-h2">The assistant does the whole job</h2>
            <p className="lp-sub">
              It is not a chatbot giving advice. It has 20 tools wired into the live editor and can take a sentence all
              the way to a running simulation — up to 700 steps per request, so it can iterate until it works.
            </p>

            <ol className="lp-steps">
              {AI_STEPS.map(([title, body], i) => (
                <li key={title}>
                  <span className="lp-steps__n">{i + 1}</span>
                  <div>
                    <strong>{title}</strong>
                    <p>{body}</p>
                  </div>
                </li>
              ))}
            </ol>

            <div className="lp-split">
              <div className="lp-split__col">
                <h3>Three modes, because three jobs</h3>
                <ul className="lp-modes">
                  <li>
                    <b>Draw</b> — places parts and wires only. Fast, for when you want the picture.
                  </li>
                  <li>
                    <b>Act</b> — full control: edit files, add boards, compile, run, read and answer the serial port.
                  </li>
                  <li>
                    <b>Suggest</b> — text and code proposals you apply yourself, nothing touched without you.
                  </li>
                </ul>
                <p className="lp-small">
                  Everything it changes goes through the same undoable actions the toolbar uses, so Ctrl+Z reverts the
                  assistant like any other edit.
                </p>
              </div>
              <div className="lp-split__col">
                <h3>Be straight about the limits</h3>
                <ul className="lp-limits">
                  <li>It cannot see the canvas — it reasons from coordinates and pin names, so layout is correct before it is pretty.</li>
                  <li>No image input yet: you cannot drop in a photo of a schematic and have it copied.</li>
                  <li>Quality depends on the model you configure in the admin panel.</li>
                  <li>Long runs cost tokens; it stops at 700 steps or when you press Stop.</li>
                </ul>
              </div>
            </div>
          </div>
        </section>

        <section className="lp-section lp-section--alt" id="examples">
          <div className="lp-wrap">
            <h2 className="lp-h2">1,166 working examples</h2>
            <p className="lp-sub">
              Blink sketches through WiFi-controlled robot cars, I²C sensor networks, SPI between two boards, op-amp
              filters and rectifiers. Each opens straight into the editor with the wiring already done.
            </p>
            <Link className="lp-btn lp-btn--primary" to="/examples">
              Browse examples
            </Link>
          </div>
        </section>

        <section className="lp-cta">
          <div className="lp-wrap lp-cta__in">
            <div>
              <h2 className="lp-h2">Ready when you are</h2>
              <p className="lp-sub lp-sub--tight">
                An account keeps nothing from you — it exists so the site knows who is using it. Your circuits stay in
                your browser and in the .vlx file you download.
              </p>
            </div>
            <div className="lp-cta__btns">
              <Link className="lp-btn lp-btn--lg lp-btn--primary" to={user ? '/editor' : '/signup'}>
                {user ? 'Open the editor' : 'Create your account'}
              </Link>
              {!user && (
                <Link className="lp-btn lp-btn--lg lp-btn--ghost" to="/login">
                  I already have one
                </Link>
              )}
            </div>
          </div>
        </section>
      </main>

      <footer className="lp-foot">
        <div className="lp-wrap lp-foot__in">
          <span className="lp-brand">
            <span className="lp-brand__mark">⚡</span> Minis Electronics Compiler
          </span>
          <span>Built on Minis Electronics Compiler · AGPL-3.0 · runs entirely in your browser</span>
        </div>
      </footer>
    </div>
  );
}

export default LandingPage;