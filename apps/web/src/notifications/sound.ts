/**
 * In-app notification sound via the real Web Audio API (a short synthesized
 * two-tone chime — no external audio asset or fake playback).
 *
 * AudioContext is created/resumed from a user gesture so autoplay policies
 * allow it. Playback only happens while the page is foreground; a blocked or
 * unavailable AudioContext returns false rather than claiming a sound played.
 */

interface WindowWithAudio extends Window {
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
}

const UNLOCK_FLAG = '__workdeckNotificationSoundUnlockInstalled';

let sharedContext: AudioContext | null = null;

function getContextConstructor(): typeof AudioContext | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const win = window as unknown as WindowWithAudio;
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

function getOrCreateContext(): AudioContext | null {
  if (sharedContext !== null) {
    return sharedContext;
  }
  const Constructor = getContextConstructor();
  if (Constructor === null) {
    return null;
  }
  try {
    sharedContext = new Constructor();
    return sharedContext;
  } catch {
    return null;
  }
}

/** Create and resume the shared AudioContext from a user gesture. */
export function unlockNotificationAudio(): void {
  if (typeof window === 'undefined') {
    return;
  }
  const context = getOrCreateContext();
  if (context === null) {
    return;
  }
  if (context.state === 'suspended') {
    try {
      void context.resume().catch(() => {});
    } catch {
      // Autoplay policy or a closed context — stay silent honestly.
    }
  }
}

/** Install one-time global gesture listeners that unlock notification audio. */
export function installNotificationSoundUnlock(): void {
  if (typeof window === 'undefined') {
    return;
  }
  const win = window as unknown as Record<string, unknown>;
  if (win[UNLOCK_FLAG] === true) {
    return;
  }
  win[UNLOCK_FLAG] = true;
  const unlock = () => {
    unlockNotificationAudio();
  };
  window.addEventListener('pointerdown', unlock, { passive: true });
  window.addEventListener('keydown', unlock);
}

/**
 * Play the chime if the page is foreground and the AudioContext is (or can
 * become) running. Returns true only after scheduling a real oscillator.
 */
export async function playNotificationSound(): Promise<boolean> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return false;
  }
  if (document.visibilityState !== 'visible') {
    return false;
  }
  const context = getOrCreateContext();
  if (context === null) {
    return false;
  }
  try {
    if (context.state !== 'running') {
      if (context.state === 'suspended') {
        await context.resume();
      }
    }
    if (context.state !== 'running') {
      return false;
    }
    const now = context.currentTime;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(880, now);
    oscillator.frequency.setValueAtTime(660, now + 0.12);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.12, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.3);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start(now);
    oscillator.stop(now + 0.32);
    return true;
  } catch {
    return false;
  }
}
