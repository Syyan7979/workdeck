// STUB — replaced by web-landing / web-workspace in G2 round 2.
//
// Minimally real landing chrome: the reference topbar (brand, no demo
// label), the Sessions heading and the approved empty state. No fetches,
// no fabricated sessions — the round-2 landing wires the real query hooks.
import Icon from '../../components/Icon';

export default function LandingPage() {
  return (
    <div className="layout">
      <header className="topbar landing">
        <div className="row grow">
          <div className="brand">
            <span className="brand-mark">
              <Icon name="terminal" />
            </span>
            workdeck
          </div>
        </div>
      </header>
      <main className="home">
        <div className="home-head">
          <h1>Sessions</h1>
          <div className="home-actions" />
        </div>
        <div className="session-grid">
          <div className="home-empty">No sessions yet.</div>
        </div>
      </main>
    </div>
  );
}
