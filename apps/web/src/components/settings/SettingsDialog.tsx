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
 * version. Sounds failures roll the switch back visually and toast the safe
 * server message; VERSION_CONFLICT refetches the authoritative settings (the
 * real hook invalidates on every ApiError) and re-syncs honestly.
 *
 * Push opt-in is a direct user action: browser support/HTTPS check → server
 * public key → Notification.requestPermission() → existing PushManager
 * subscription or subscribe() → POST /push/subscriptions → PATCH
 * pushEnabled:true. Permission is never requested outside a click and the
 * preference is only enabled after both permission and subscription succeed.
 * Disable PATCHes pushEnabled:false first (stopping sends), then removes the
 * matching browser subscription by endpoint. Browser/API failures keep the
 * authoritative preference and report the real status without leaking
 * endpoints or keys.
 */
import { useEffect, useRef, useState } from 'react';
import type { PreferencesPatch } from '@workdeck/shared';
import {
  ApiError,
  createPushSubscription,
  deletePushSubscription,
  fetchPushPublicKey,
  listPushSubscriptions,
} from '../../api/client';
import {
  isVersionConflict,
  usePreferences,
  useUpdatePreferences,
} from '../../api/hooks';
import {
  ensureBrowserPushSubscription,
  getExistingBrowserPushEndpoint,
  getPushSupport,
  requestPushPermission,
} from '../../push/browserPush';
import Icon from '../Icon';
import { showToast } from '../toast';
import { useUiStore } from '../../store/ui';

type PreferenceKey = 'sounds' | 'pushEnabled';
type PushBusy = 'enable' | 'disable' | null;
interface PushNotice {
  tone: 'info' | 'error';
  message: string;
}

const VERSION_CONFLICT_MESSAGE = 'Settings were changed elsewhere. Showing the saved values.';

/** Safe user-facing push message; never embeds endpoints or subscription keys. */
function pushErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.code === 'VERSION_CONFLICT') {
      return VERSION_CONFLICT_MESSAGE;
    }
    if (error.code === 'PUSH_NOT_CONFIGURED') {
      return 'Push notifications are not configured on the server.';
    }
    if (error.code === 'PUSH_SUBSCRIPTION_REQUIRED') {
      return 'Push notifications require an active browser subscription.';
    }
    return error.message.replace(/https?:\/\/\S+/gi, 'the push endpoint');
  }
  return fallback;
}

function unavailableMessage(reason: 'unsupported' | 'insecure'): string {
  return reason === 'insecure'
    ? 'Push notifications require HTTPS.'
    : 'Push notifications are not supported in this browser.';
}

function SettingsDialogBody({ onClose }: { onClose: () => void }) {
  const preferencesQuery = usePreferences();
  const update = useUpdatePreferences();
  // Optimistic values shown until the server answers; cleared on success
  // (the hook caches the authoritative response) and on failure (rollback).
  const [overrides, setOverrides] = useState<Partial<Record<PreferenceKey, boolean>>>({});
  const [pushBusy, setPushBusy] = useState<PushBusy>(null);
  // Synchronous guard: two clicks in the same tick cannot start two flows.
  const pushBusyRef = useRef<PushBusy>(null);
  const [pushNotice, setPushNotice] = useState<PushNotice | null>(null);
  const [localSubscription, setLocalSubscription] = useState<{
    id: string;
    endpoint: string;
  } | null>(null);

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

  const refreshAuthoritative = () => {
    const refetch = (preferencesQuery as { refetch?: () => unknown }).refetch;
    if (typeof refetch === 'function') {
      void Promise.resolve(refetch()).catch(() => {});
    }
  };

  const reportPushProblem = (message: string, refresh = true) => {
    setPushNotice({ tone: 'error', message });
    showToast(message);
    if (refresh) {
      refreshAuthoritative();
    }
  };

  const toggleSounds = (next: boolean) => {
    if (version === undefined || pushBusy !== null || pushBusyRef.current !== null) {
      return;
    }
    setOverrides((current) => ({ ...current, sounds: next }));
    const body: PreferencesPatch = { sounds: next, version };
    update.mutate(body, {
      onSuccess: () => clearOverride('sounds'),
      onError: (error) => {
        // Roll the switch back to the saved value.
        clearOverride('sounds');
        if (isVersionConflict(error)) {
          // The hook already invalidated the query; the refetched state is
          // the truth — say so instead of pretending the toggle landed.
          showToast(VERSION_CONFLICT_MESSAGE);
        } else {
          showToast(error instanceof ApiError ? error.message : 'Saving settings failed.');
        }
      },
    });
  };

  async function enablePush(): Promise<void> {
    if (version === undefined || pushBusy !== null || pushBusyRef.current !== null) {
      return;
    }
    setPushNotice(null);
    const support = getPushSupport();
    if (support.kind !== 'supported') {
      reportPushProblem(unavailableMessage(support.kind));
      return;
    }
    pushBusyRef.current = 'enable';
    setPushBusy('enable');
    try {
      let publicKey: string;
      try {
        publicKey = await fetchPushPublicKey();
      } catch (error) {
        reportPushProblem(
          pushErrorMessage(error, 'Push notifications could not be configured.'),
        );
        return;
      }

      const permission = await requestPushPermission();
      if (!permission.ok) {
        const message =
          permission.reason === 'denied'
            ? 'Notification permission was denied. Allow notifications in browser settings to enable push.'
            : permission.reason === 'default'
              ? 'Notification permission was not granted. Push notifications were not enabled.'
              : permission.reason === 'insecure'
                ? 'Push notifications require HTTPS.'
                : permission.reason === 'unsupported'
                  ? 'Push notifications are not supported in this browser.'
                  : 'Notification permission could not be requested.';
        reportPushProblem(message);
        return;
      }

      const subscription = await ensureBrowserPushSubscription(publicKey);
      if (!subscription.ok) {
        const message =
          subscription.reason === 'unsupported'
            ? 'Push notifications are not supported in this browser.'
            : subscription.reason === 'insecure'
              ? 'Push notifications require HTTPS.'
              : subscription.reason === 'invalid-subscription'
                ? 'The browser returned an invalid push subscription.'
                : 'The browser push subscription could not be created.';
        reportPushProblem(message);
        return;
      }

      let created: { id: string; endpoint: string };
      try {
        created = await createPushSubscription(subscription.body);
      } catch (error) {
        reportPushProblem(
          pushErrorMessage(error, 'The push subscription could not be saved.'),
        );
        return;
      }

      try {
        await update.mutateAsync({ pushEnabled: true, version });
      } catch (error) {
        reportPushProblem(
          pushErrorMessage(error, 'Push notifications could not be enabled.'),
        );
        return;
      }

      setLocalSubscription({ id: created.id, endpoint: created.endpoint });
      setPushNotice({ tone: 'info', message: 'Push notifications are enabled.' });
    } finally {
      if (pushBusyRef.current === 'enable') {
        pushBusyRef.current = null;
      }
      setPushBusy((current) => (current === 'enable' ? null : current));
    }
  }

  async function disablePush(): Promise<void> {
    if (version === undefined || pushBusy !== null || pushBusyRef.current !== null) {
      return;
    }
    setPushNotice(null);
    setOverrides((current) => ({ ...current, pushEnabled: false }));
    pushBusyRef.current = 'disable';
    setPushBusy('disable');
    try {
      try {
        await update.mutateAsync({ pushEnabled: false, version });
      } catch (error) {
        reportPushProblem(
          pushErrorMessage(error, 'Push notifications could not be disabled.'),
        );
        return;
      }

      try {
        let matchId: string | null = localSubscription?.id ?? null;
        if (matchId === null) {
          const endpoint =
            localSubscription?.endpoint ?? (await getExistingBrowserPushEndpoint());
          if (endpoint !== null) {
            const items = await listPushSubscriptions();
            matchId = items.find((item) => item.endpoint === endpoint)?.id ?? null;
          }
        }
        if (matchId !== null) {
          await deletePushSubscription(matchId);
          setLocalSubscription(null);
        }
        setPushNotice({
          tone: 'info',
          message:
            matchId !== null
              ? 'Push notifications are disabled and this browser subscription was removed.'
              : 'Push notifications are disabled.',
        });
      } catch (error) {
        const detail = pushErrorMessage(
          error,
          'The browser subscription could not be removed.',
        );
        const message = `Push notifications are disabled, but the browser subscription could not be removed: ${detail}`;
        reportPushProblem(message);
      }
    } finally {
      clearOverride('pushEnabled');
      if (pushBusyRef.current === 'disable') {
        pushBusyRef.current = null;
      }
      setPushBusy((current) => (current === 'disable' ? null : current));
    }
  }

  const sounds = overrides.sounds ?? preferencesQuery.data?.sounds ?? false;
  const pushEnabled = overrides.pushEnabled ?? preferencesQuery.data?.pushEnabled ?? false;
  const inputsDisabled = version === undefined || pushBusy !== null;

  const support = getPushSupport();
  let pushStatus: PushNotice | null = pushNotice;
  if (pushStatus === null) {
    if (pushBusy === 'enable') {
      pushStatus = { tone: 'info', message: 'Requesting browser notification permission…' };
    } else if (pushBusy === 'disable') {
      pushStatus = { tone: 'info', message: 'Disabling push notifications…' };
    } else if (support.kind === 'insecure') {
      pushStatus = { tone: 'error', message: unavailableMessage('insecure') };
    } else if (support.kind === 'unsupported') {
      pushStatus = { tone: 'error', message: unavailableMessage('unsupported') };
    } else if (preferencesQuery.data?.pushEnabled === true) {
      pushStatus = {
        tone: 'info',
        message:
          support.permission === 'denied'
            ? 'Push notifications are enabled, but notifications are blocked by this browser.'
            : 'Push notifications are enabled.',
      };
    } else if (support.permission === 'denied') {
      pushStatus = {
        tone: 'error',
        message:
          'Notifications are blocked by this browser. Allow them in browser settings to enable push.',
      };
    } else if (support.permission === 'granted') {
      pushStatus = {
        tone: 'info',
        message: 'Browser notifications are allowed. Turn on Push notifications to enable push.',
      };
    }
  }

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
                  onChange={(event) => toggleSounds(event.target.checked)}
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
                  Receive notifications when away from Workdeck.
                </span>
                {pushStatus !== null ? (
                  <span
                    className="setting-description"
                    role={pushStatus.tone === 'error' ? 'alert' : 'status'}
                    data-testid="wd-push-status"
                  >
                    {pushStatus.message}
                  </span>
                ) : null}
              </span>
              <span className="switch-control">
                <input
                  type="checkbox"
                  role="switch"
                  aria-labelledby="settings-push-label"
                  aria-describedby="settings-push-description"
                  checked={pushEnabled}
                  disabled={inputsDisabled}
                  aria-busy={pushBusy !== null}
                  onChange={(event) => {
                    if (event.target.checked) {
                      void enablePush();
                    } else {
                      void disablePush();
                    }
                  }}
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
