// STUB — replaced by web-landing / web-workspace in G2 round 2.
//
// Minimally real workspace shell: the reference topbar with the
// back-to-sessions link, the TERMINALS sidebar heading and the approved
// empty state. No fetches, no fabricated terminals — the round-2
// workspace wires the real query hooks and terminal pane.
import { Link } from 'react-router';
import Icon from '../../components/Icon';

export default function WorkspacePage() {
  return (
    <div className="layout">
      <header className="topbar">
        <div className="row grow">
          <Link to="/" className="icon ghost" aria-label="All sessions" title="All sessions">
            <Icon name="back" />
          </Link>
          <span className="desktop-only">
            <Icon name="folder" />
          </span>
        </div>
        <div className="row" />
      </header>
      <main className="workspace">
        <aside className="sidebar">
          <div className="sidebar-heading">
            <span>TERMINALS</span>
            <span>0</span>
          </div>
          <div className="terminal-list">
            <div className="empty-list">No terminals yet</div>
          </div>
        </aside>
        <section className="empty-workspace">
          <div>
            <div className="empty-icon">
              <Icon name="terminal" />
            </div>
            <h2>No terminals yet</h2>
            <p>Create a terminal to start working on this project.</p>
          </div>
        </section>
      </main>
    </div>
  );
}
