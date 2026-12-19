/**
 * Settings dialog (reference settingsForm): the two autosave notification
 * switches — no Done CTA, no footer. Mounted ONCE by App.tsx and driven by
 * the UI store's settingsOpen flag (the workspace only toggles the flag,
 * it never imports this component).
 *
 * The reference styles this dialog as `.dialog.settings-dialog` (narrow
 * variant). ModalShell cannot carry a custom dialog class, so the shell
 * markup below mirrors ModalShell exactly — backdrop-click/Escape close,
 * .dialog-head/.dialog-body slots — with the sanctioned settings-dialog
 * class applied. Styling comes only from original.css.
 *
 * Autosave: each toggle PATCHes /preferences immediately with the loaded
 * version. Failures roll the switch back visually and toast the safe
 * server message; VERSION_CONFLICT refetches the authoritative settings
 * (the real hook invalidates on every ApiError) and re-syncs honestly.
 * Push delivery itself is not claimed: Web Push activates in G5.
 */
import { useEffect, useState } from 'react';
import type { PreferencesPatch } from '@workdeck/shared';
import { ApiError } from '../../api/client';
import {
  isVersionConflict,
  usePreferences,
  useUpdatePreferences,
} from '../../api/hooks';
import Icon from '../Icon';
import { showToast } from '../toast';
import { useUiStore } from '../../store/ui';

type PreferenceKey = 'sounds' | 'pushEnabled';

function SettingsDialogBody({ onClose }: { onClose: () => void }) {
  const preferencesQuery = usePreferences();
  const update = useUpdatePreferences();
  // Optimistic values shown until the server answers; cleared on success
  // (the hook caches the authoritative response) and on failure (rollback).
  const [overrides, setOverrides] = useState<Partial<Record<PreferenceKey, boolean>>>({});

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  const version = preferencesQuery.data?.version;

  const clearOverride = (key: PreferenceKey) => {
    setOverrides((current) => {
      const copy: Partial<Record<PreferenceKey, boolean>> = { ...current };
      delete copy[key];
      return copy;
    });
  };

  const toggle = (key: PreferenceKey, next: boolean) => {
    if (version === undefined) {
      // No confirmed version yet — the optimistic patch cannot be built.
      return;
    }
    setOverrides((current) =>
      key === 'sounds' ? { ...current, sounds: next } : { ...current, pushEnabled: next },
    );
    const body: PreferencesPatch =
      key === 'sounds' ? { sounds: next, version } : { pushEnabled: next, version };
    update.mutate(body, {
      onSuccess: () => clearOverride(key),
      onError: (error) => {
        // Roll the switch back to the saved value.
        clearOverride(key);
        if (isVersionConflict(error)) {
          // The hook already invalidated the query; the refetched state is
          // the truth — say so instead of pretending the toggle landed.
          showToast('Settings were changed elsewhere. Showing the saved values.');
        } else {
          showToast(error instanceof ApiError ? error.message : 'Saving settings failed.');
        }
      },
    });
  };

  const sounds = overrides.sounds ?? preferencesQuery.data?.sounds ?? false;
  const pushEnabled = overrides.pushEnabled ?? preferencesQuery.data?.pushEnabled ?? false;
  const inputsDisabled = version === undefined;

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
      <section className="dialog settings-dialog" role="dialog" aria-modal="true" aria-label="Settings">
        <div className="dialog-head">
          <div className="row space wizard-title">
            <h2>Settings</h2>
            <button
              type="button"
              className="icon ghost"
              aria-label="Close"
              title="Close"
              onClick={onClose}
            >
              <Icon name="close" />
            </button>
          </div>
        </div>
        <div className="dialog-body">
          <section className="notification-settings">
            <h3>Notifications</h3>
            <label className="setting-row">
              <span className="setting-copy">
                <span className="setting-name" id="settings-sounds-label">
                  Sound alerts
                </span>
                <span className="setting-description" id="settings-sounds-description">
                  Play a sound when a terminal requires attention.
                </span>
              </span>
              <span className="switch-control">
                <input
                  type="checkbox"
                  role="switch"
                  aria-labelledby="settings-sounds-label"
                  aria-describedby="settings-sounds-description"
                  checked={sounds}
                  disabled={inputsDisabled}
                  onChange={(event) => toggle('sounds', event.target.checked)}
                />
                <span className="switch-track" aria-hidden="true" />
              </span>
            </label>
            <label className="setting-row">
              <span className="setting-copy">
                <span className="setting-name" id="settings-push-label">
                  Push notifications
                </span>
                <span className="setting-description" id="settings-push-description">
                  Receive notifications when away from Workdeck. Web Push delivery activates in
                  G5.
                </span>
              </span>
              <span className="switch-control">
                <input
                  type="checkbox"
                  role="switch"
                  aria-labelledby="settings-push-label"
                  aria-describedby="settings-push-description"
                  checked={pushEnabled}
                  disabled={inputsDisabled}
                  onChange={(event) => toggle('pushEnabled', event.target.checked)}
                />
                <span className="switch-track" aria-hidden="true" />
              </span>
            </label>
          </section>
          {preferencesQuery.error !== null && (
            <div className="error" role="alert">
              {preferencesQuery.error instanceof ApiError
                ? preferencesQuery.error.message
                : 'Settings could not be loaded.'}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

/** Store-driven mount: renders nothing while the settings flag is closed. */
export default function SettingsDialog() {
  const settingsOpen = useUiStore((state) => state.workspace.settingsOpen);
  const setSettingsOpen = useUiStore((state) => state.setSettingsOpen);
  if (!settingsOpen) {
    return null;
  }
  return <SettingsDialogBody onClose={() => setSettingsOpen(false)} />;
}
