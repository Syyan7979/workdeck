/**
 * Modal chrome matching the reference's dialog markup exactly:
 * .dialog-backdrop > section.dialog[role=dialog][aria-modal] with
 * .dialog-head / .dialog-body / .dialog-foot slots and the `.wide` variant.
 * Escape and a click on the backdrop itself close the dialog; clicks inside
 * the dialog never do. Styling comes only from original.css.
 */
import { useEffect, useRef, type ReactNode } from 'react';
import Icon from './Icon';

export interface ModalShellProps {
  /** Dialog name: aria-label and the default head row's h2. */
  title: string;
  /** Uses the reference's wider `.dialog.wide` variant. */
  wide?: boolean;
  onClose: () => void;
  /** Replaces the default title + close-button head row. */
  head?: ReactNode;
  /** Body slot (.dialog-body). */
  children: ReactNode;
  /** Footer slot (.dialog-foot); omitted entirely when not provided. */
  foot?: ReactNode;
}

export default function ModalShell({ title, wide = false, onClose, head, children, foot }: ModalShellProps) {
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  return (
    <div
      className="dialog-backdrop"
      onClick={(event) => {
        // Reference rule: only a click on the backdrop itself closes.
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <section
        className={wide ? 'dialog wide' : 'dialog'}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="dialog-head">
          {head ?? (
            <div className="row space wizard-title">
              <h2>{title}</h2>
              <button type="button" className="icon ghost" aria-label="Close" title="Close" onClick={onClose}>
                <Icon name="close" />
              </button>
            </div>
          )}
        </div>
        <div className="dialog-body">{children}</div>
        {foot !== undefined && foot !== null ? <div className="dialog-foot">{foot}</div> : null}
      </section>
    </div>
  );
}
