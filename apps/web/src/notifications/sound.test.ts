import { afterEach, describe, expect, it, vi } from 'vitest';

class FakeAudioParam {
  setValueAtTime = vi.fn();
  exponentialRampToValueAtTime = vi.fn();
}

class FakeOscillator {
  type = 'sine';
  frequency = new FakeAudioParam();
  connect = vi.fn();
  start = vi.fn();
  stop = vi.fn();
}

class FakeGain {
  gain = new FakeAudioParam();
  connect = vi.fn();
}

function makeFakeContext(options: { resumeLeavesSuspended?: boolean; resumeRejects?: boolean } = {}) {
  const oscillators: FakeOscillator[] = [];
  const gains: FakeGain[] = [];
  class FakeAudioContext {
    state: AudioContextState = 'suspended';
    currentTime = 0;
    destination = {};
    resume = vi.fn(async () => {
      if (options.resumeRejects) {
        throw new Error('autoplay blocked');
      }
      if (!options.resumeLeavesSuspended) {
        this.state = 'running';
      }
    });
    createOscillator = vi.fn(() => {
      const oscillator = new FakeOscillator();
      oscillators.push(oscillator);
      return oscillator;
    });
    createGain = vi.fn(() => {
      const gain = new FakeGain();
      gains.push(gain);
      return gain;
    });
  }
  return { FakeAudioContext, oscillators, gains };
}

async function loadSoundModule() {
  vi.resetModules();
  return import('./sound');
}

const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalVisibility === undefined) {
    delete (document as unknown as Record<string, unknown>)['visibilityState'];
  } else {
    Object.defineProperty(document, 'visibilityState', originalVisibility);
  }
});

describe('notification sound', () => {
  it('unlocks AudioContext on a user gesture and schedules a real oscillator', async () => {
    const { FakeAudioContext, oscillators, gains } = makeFakeContext();
    vi.stubGlobal('AudioContext', FakeAudioContext);
    setVisibility('visible');
    const sound = await loadSoundModule();

    sound.unlockNotificationAudio();
    expect(oscillators).toHaveLength(0);

    const played = await sound.playNotificationSound();
    expect(played).toBe(true);
    expect(oscillators).toHaveLength(1);
    expect(oscillators[0]?.start).toHaveBeenCalledTimes(1);
    expect(oscillators[0]?.stop).toHaveBeenCalledTimes(1);
    expect(oscillators[0]?.frequency.setValueAtTime).toHaveBeenCalledTimes(2);
    expect(gains).toHaveLength(1);
    expect(gains[0]?.gain.exponentialRampToValueAtTime).toHaveBeenCalledTimes(2);
    expect(gains[0]?.connect).toHaveBeenCalledWith(expect.objectContaining({}));
  });

  it('stays silent when the page is hidden', async () => {
    const { FakeAudioContext, oscillators } = makeFakeContext();
    vi.stubGlobal('AudioContext', FakeAudioContext);
    setVisibility('hidden');
    const sound = await loadSoundModule();
    sound.unlockNotificationAudio();

    const played = await sound.playNotificationSound();
    expect(played).toBe(false);
    expect(oscillators).toHaveLength(0);
  });

  it('stays silent when autoplay policy keeps the context suspended or resume rejects', async () => {
    const { FakeAudioContext, oscillators } = makeFakeContext({ resumeLeavesSuspended: true });
    vi.stubGlobal('AudioContext', FakeAudioContext);
    setVisibility('visible');
    const sound = await loadSoundModule();
    expect(await sound.playNotificationSound()).toBe(false);
    expect(oscillators).toHaveLength(0);

    const rejecting = makeFakeContext({ resumeRejects: true });
    vi.stubGlobal('AudioContext', rejecting.FakeAudioContext);
    const rejectingSound = await loadSoundModule();
    expect(await rejectingSound.playNotificationSound()).toBe(false);
    expect(rejecting.oscillators).toHaveLength(0);
  });

  it('returns false when Web Audio is unavailable', async () => {
    vi.stubGlobal('AudioContext', undefined);
    const sound = await loadSoundModule();
    expect(await sound.playNotificationSound()).toBe(false);
    expect(() => sound.unlockNotificationAudio()).not.toThrow();
  });

  it('installs user-gesture listeners that unlock the AudioContext', async () => {
    const { FakeAudioContext, oscillators } = makeFakeContext();
    vi.stubGlobal('AudioContext', FakeAudioContext);
    setVisibility('visible');
    const sound = await loadSoundModule();
    const flagWindow = window as unknown as Record<string, unknown>;
    delete flagWindow['__workdeckNotificationSoundUnlockInstalled'];
    sound.installNotificationSoundUnlock();
    expect(flagWindow['__workdeckNotificationSoundUnlockInstalled']).toBe(true);

    window.dispatchEvent(new Event('pointerdown'));
    expect(await sound.playNotificationSound()).toBe(true);
    expect(oscillators).toHaveLength(1);
  });
});
