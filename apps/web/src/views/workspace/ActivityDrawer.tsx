import { useEffect, useRef, useState } from 'react';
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
  const panelRef = useRef<HTMLElement>(null);
  const activity = feed.data?.pages.flatMap((page) => page.items) ?? [];
  const unreadCount = feed.data?.pages[0]?.unreadCount ?? 0;

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('.activity-trigger') !== null) return;
      if (event.target instanceof Node && !panelRef.current?.contains(event.target)) onClose();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [onClose]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  function handleEvent(event: Activity): void {
    if (event.readAt === null) markRead.mutate({ projectId, eventId: event.id });
    onSelect(event);
  }

  return (
    <aside id="notifications-popover" ref={panelRef} className="activity-panel activity-popover"
      aria-label="Notifications" role="region">
      <div className="activity-head">
        <div className="row">
          <h2 className="grow">Notifications</h2>
          <button type="button" className="icon ghost" aria-label="Close notifications" onClick={onClose}>×</button>
        </div>
        <div className="row" style={{ justifyContent: 'space-between', marginTop: 12 }}>
          <div className="activity-tabs" role="tablist" aria-label="Activity filter">
            <button type="button" role="tab" aria-selected={!unreadOnly} className={!unreadOnly ? 'active' : ''} onClick={() => setUnreadOnly(false)}>All</button>
            <button type="button" role="tab" aria-selected={unreadOnly} className={unreadOnly ? 'active' : ''} onClick={() => setUnreadOnly(true)}>Unread</button>
          </div>
          <span className="activity-unread-count" aria-live="polite">{unreadCount} unread</span>
          <button type="button" className="ghost" disabled={!unreadCount || markAll.isPending}
            onClick={() => markAll.mutate({ projectId, through: new Date().toISOString() })}>
            {markAll.isPending ? 'Marking…' : 'Mark all read'}
          </button>
        </div>
      </div>
      <div className="activity-feed">
        {feed.isPending ? <div className="activity-empty" role="status">Loading notifications…</div> : null}
        {feed.isError ? <div className="activity-empty" role="alert">Notifications could not be loaded. <button type="button" className="ghost" onClick={() => void feed.refetch()}>Retry</button></div> : null}
        {activity.map((event) => {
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
        {!feed.isPending && !feed.isError && activity.length === 0 ? <div className="activity-empty">No notifications yet.</div> : null}
        {feed.hasNextPage ? <button type="button" className="ghost activity-older" disabled={feed.isFetchingNextPage}
          onClick={() => void feed.fetchNextPage()}>
          {feed.isFetchingNextPage ? 'Loading older notifications…' : feed.isFetchNextPageError ? 'Retry loading older notifications' : 'Load older notifications'}
        </button> : null}
        {feed.isFetchNextPageError ? <p className="activity-page-error" role="alert">Older notifications could not be loaded.</p> : null}
      </div>
    </aside>
  );
}
