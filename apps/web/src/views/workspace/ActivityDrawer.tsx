import { useEffect, useRef, useState } from 'react';
import type { Activity, Terminal } from '@workdeck/shared';
import { useActivity, useMarkActivityRead, useMarkAllActivityRead } from '../../api/hooks';

interface ActivityDrawerProps {
  projectId: string;
  terminals: Terminal[];
  onClose(): void;
  onSelect(activity: Activity): void;
  mode?: 'drawer' | 'popover';
  onOpenFullView?(): void;
}

function eventTime(value: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

export default function ActivityDrawer({ projectId, terminals, onClose, onSelect, mode = 'drawer', onOpenFullView }: ActivityDrawerProps) {
  const [unreadOnly, setUnreadOnly] = useState(false);
  const feed = useActivity(projectId, unreadOnly);
  const markRead = useMarkActivityRead();
  const markAll = useMarkAllActivityRead();
  const panelRef = useRef<HTMLElement>(null);
  const activity = feed.data;
  const popover = mode === 'popover';

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !panelRef.current?.contains(event.target)) onClose();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [onClose]);

  useEffect(() => {
    if (!popover) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, popover]);

  function handleEvent(event: Activity): void {
    if (event.readAt === null) markRead.mutate({ projectId, eventId: event.id });
    onSelect(event);
  }

  return (
    <aside ref={panelRef} className={`activity-panel${popover ? ' activity-popover' : ''}`}
      data-max-height={popover ? 'calc(100dvh - 72px)' : undefined}
      data-scrollable={popover ? 'true' : undefined}
      role={popover ? 'dialog' : undefined}
      aria-label={popover ? 'Notifications' : 'Project activity'}
      aria-modal={popover ? false : undefined}>
      <div className="activity-head">
        <div className="row">
          <h2 className="grow">{popover ? 'Notifications' : 'Activity'}</h2>
          {popover ? <button type="button" className="ghost popover-history" aria-label="Open full activity history" title="History" onClick={onOpenFullView}>History</button> : null}
          <button type="button" className="icon ghost" aria-label={popover ? 'Close notifications' : 'Close activity'} onClick={onClose}>×</button>
        </div>
        <div className="row" style={{ justifyContent: 'space-between', marginTop: 12 }}>
          <div className="activity-tabs" role="tablist" aria-label="Activity filter">
            <button type="button" role="tab" aria-selected={!unreadOnly} className={!unreadOnly ? 'active' : ''} onClick={() => setUnreadOnly(false)}>All</button>
            <button type="button" role="tab" aria-selected={unreadOnly} className={unreadOnly ? 'active' : ''} onClick={() => setUnreadOnly(true)}>Unread</button>
          </div>
          {popover ? null : <button type="button" className="ghost" disabled={!activity?.unreadCount || markAll.isPending}
            onClick={() => markAll.mutate({ projectId, through: new Date().toISOString() })}>
            Mark all read
          </button>}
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
              <h3 className="activity-event-text">{event.title}</h3>
              {event.detail ? <p className="activity-event-text">{event.detail}</p> : null}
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
