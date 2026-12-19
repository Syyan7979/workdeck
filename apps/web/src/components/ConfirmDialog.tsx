/**
 * Confirmation dialog matching the reference's "confirm" modal: title,
 * detail text, Cancel (ghost) and Confirm (primary) in the foot slot.
 * Closing (Cancel, Escape, backdrop, X) and confirming are distinct
 * callbacks — the caller decides what "confirm" means.
 */
import type { ReactNode } from 'react';
import ModalShell from './ModalShell';

export interface ConfirmDialogProps {
  title: string;
  detail: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm: () => void;
  /** Cancel / Escape / backdrop / X — the dialog was dismissed, not confirmed. */
  onClose: () => void;
}

export default function ConfirmDialog({
  title,
  detail,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  onConfirm,
  onClose,
}: ConfirmDialogProps) {
  return (
    <ModalShell
      title={title}
      onClose={onClose}
      foot={
        <>
          <button type="button" className="ghost" onClick={onClose}>
            {cancelLabel}
          </button>
          <button type="button" className="primary" onClick={onConfirm}>
            {confirmLabel}
          </button>
        </>
      }
    >
      <div>{detail}</div>
    </ModalShell>
  );
}
