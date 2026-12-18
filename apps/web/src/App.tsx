// Minimal REAL shell for G0, built from the reference's classes and tokens
// (design/reference/v1.1/frontend/): charcoal --page background, brand
// topbar, "Sessions" heading and the honest empty state. No mock data, no
// router — React Router wiring arrives with the real UI in G2.
const terminalIcon = (
  <svg className="ico" viewBox="0 0 24 24" aria-hidden="true">
    <path d="m4 6 6 6-6 6m9 0h7" />
  </svg>
);

export default function App() {
  return (
    <div className="layout">
      <header className="topbar landing">
        <div className="row grow">
          <div className="brand">
            <span className="brand-mark">{terminalIcon}</span>
            workdeck
          </div>
        </div>
      </header>
      <main className="home">
        <div className="home-head">
          <h1>Sessions</h1>
        </div>
        <div className="session-grid">
          <div className="home-empty">No sessions yet.</div>
        </div>
      </main>
    </div>
  );
}
