/**
 * One sessions card, matching the reference's homeCards() markup exactly
 * (article.session-card with session-title / session-location / metrics /
 * session-recent). Every value comes from the real Project DTO; the whole
 * card is the open target and the ⋮ button opens the session options menu.
 */
import type { MouseEvent } from 'react';
import type { Project } from '@workdeck/shared';
import Icon from '../../components/Icon';
import type { AnchorRect } from '../../store/ui';
import { hostLine, openedAtLine, shortPath } from './format';

export interface SessionCardProps {
  project: Project;
  onOpen(project: Project): void;
  onMenu(project: Project, anchorRect: AnchorRect): void;
}

export default function SessionCard({ project, onOpen, onMenu }: SessionCardProps) {
  const open = () => onOpen(project);

  return (
    <article
      className="session-card"
      role="button"
      tabIndex={0}
      aria-label={`Open ${project.name}`}
      onClick={open}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          open();
        }
      }}
    >
      <div className="session-title row">
        <span className="project-icon">
          <Icon name="folder" />
        </span>
        <h2 className="grow truncate">{project.name}</h2>
        <button
          type="button"
          className="icon ghost"
          aria-label="Session options"
          onClick={(event: MouseEvent<HTMLButtonElement>) => {
            // The menu button never opens the project.
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            onMenu(project, {
              left: rect.left,
              top: rect.top,
              right: rect.right,
              bottom: rect.bottom,
              width: rect.width,
              height: rect.height,
            });
          }}
        >
          <Icon name="more" />
        </button>
      </div>
      <div className="session-location">
        <div className="row small">
          <Icon name={project.host.kind === 'ssh' ? 'server' : 'monitor'} />
          <span>{hostLine(project.host)}</span>
        </div>
        <div className="path mono truncate" title={project.rootPath}>
          {shortPath(project.rootPath)}
        </div>
      </div>
      <div className="metrics">
        <span className="row small">
          <Icon name="terminal" />
          {project.terminalCount} terminal{project.terminalCount === 1 ? '' : 's'}
        </span>
        {project.workingCount > 0 && (
          <span className="status green">
            <span className="dot" />
            {project.workingCount} working
          </span>
        )}
        {project.attentionCount > 0 && (
          <span className="status yellow">
            <span className="dot" />
            {project.attentionCount} {project.attentionCount === 1 ? 'needs' : 'need'} attention
          </span>
        )}
        {project.unreadCount > 0 && (
          <span className="status blue">
            <span className="dot" />
            {project.unreadCount} unread
          </span>
        )}
      </div>
      <div className="session-recent small">{openedAtLine(project.lastOpenedAt)}</div>
    </article>
  );
}
