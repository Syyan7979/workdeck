import { useState } from 'react';
import type { Activity, Terminal } from '@workdeck/shared';
import { useActivity, useMarkActivityRead, useMarkAllActivityRead } from '../../api/hooks';

interface ActivityDrawerProps {
  projectId: string;
  terminals: Terminal[];
  onClose(): void;
  onSelect(activity: Activity): void;
}

function eventTime(value: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

export default function ActivityDrawer({ projectId, terminals, onClose, onSelect }: ActivityDrawerProps) {
  const [unreadOnly, setUnreadOnly] = useState(false);
  const feed = useActivity(projectId, unreadOnly);
  const markRead = useMarkActivityRead();
  const markAll = useMarkAllActivityRead();
  const activity = feed.data;

  function handleEvent(event: Activity): void {
    if (event.readAt === null) markRead.mutate({ projectId, eventId: event.id });
    onSelect(event);
  }

  return (
    <aside className="activity-panel" aria-label="Project activity">
      <div className="activity-head">
        <div className="row">
          <h2 className="grow">Activity</h2>
          <button type="button" className="icon ghost" aria-label="Close activity" onClick={onClose}>×</button>
        </div>
        <div className="row" style={{ justifyContent: 'space-between', marginTop: 12 }}>
          <div className="activity-tabs" role="tablist" aria-label="Activity filter">
            <button type="button" role="tab" aria-selected={!unreadOnly} className={!unreadOnly ? 'active' : ''} onClick={() => setUnreadOnly(false)}>All</button>
            <button type="button" role="tab" aria-selected={unreadOnly} className={unreadOnly ? 'active' : ''} onClick={() => setUnreadOnly(true)}>Unread</button>
          </div>
          <button type="button" className="ghost" disabled={!activity?.unreadCount || markAll.isPending}
            onClick={() => markAll.mutate({ projectId, through: new Date().toISOString() })}>
            Mark all read
          </button>
        </div>
      </div>
      <div className="activity-feed">
        {feed.isPending ? <div className="activity-empty">Loading activity…</div> : null}
        {feed.isError ? <div className="activity-empty">Activity could not be loaded.</div> : null}
        {activity?.items.map((event) => {
          const isArtifactActivity = event.kind === 'artifacts_available';
          const available = event.terminalId !== null && terminals.some((terminal) => terminal.id === event.terminalId);
          const targetName = isArtifactActivity
            ? event.terminalName ?? (event.terminalId === null ? 'Project' : 'Removed terminal')
            : event.terminalName ?? 'Project';
          const ariaTarget = isArtifactActivity
            ? event.terminalId === null
              ? 'Project artifacts'
              : targetName
            : available
              ? event.terminalName ?? 'Terminal'
              : 'terminal unavailable';
          return (
            <button type="button" key={event.id} className={`activity-event${event.readAt === null ? ' unread' : ''}`}
              aria-label={`${event.title}, ${ariaTarget}, ${eventTime(event.observedAt)}`}
              onClick={() => handleEvent(event)}>
              <span className="row" style={{ justifyContent: 'space-between' }}>
                <strong>{targetName}</strong>
                {!isArtifactActivity && !available && event.terminalId !== null ? <span>Unavailable</span> : null}
              </span>
              <h3>{event.title}</h3>
              {event.detail ? <p>{event.detail}</p> : null}
              <span className="row" style={{ justifyContent: 'space-between' }}>
                <span>{event.branch ?? ''}</span><time dateTime={event.observedAt}>{eventTime(event.observedAt)}</time>
              </span>
            </button>
          );
        })}
        {activity && activity.items.length === 0 ? <div className="activity-empty">No activity yet.</div> : null}
      </div>
    </aside>
  );
}
