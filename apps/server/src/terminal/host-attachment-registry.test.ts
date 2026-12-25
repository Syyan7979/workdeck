import { describe, expect, it, vi } from 'vitest';
import { HostAttachmentRegistry } from './host-attachment-registry.js';

describe('HostAttachmentRegistry', () => {
  it('closes all attachments for one host without affecting another host', () => {
    const registry = new HostAttachmentRegistry();
    const closeHostA1 = vi.fn();
    const closeHostA2 = vi.fn();
    const closeHostB = vi.fn();
    registry.register('host-a', closeHostA1);
    registry.register('host-a', closeHostA2);
    registry.register('host-b', closeHostB);

    expect(registry.closeByHost('host-a')).toBe(2);
    expect(closeHostA1).toHaveBeenCalledOnce();
    expect(closeHostA2).toHaveBeenCalledOnce();
    expect(closeHostB).not.toHaveBeenCalled();
    expect(registry.closeByHost('host-a')).toBe(0);
    expect(registry.closeByHost('host-b')).toBe(1);
    expect(closeHostB).toHaveBeenCalledOnce();
  });

  it('unregisters an attachment idempotently', () => {
    const registry = new HostAttachmentRegistry();
    const close = vi.fn();
    const unregister = registry.register('host-a', close);

    unregister();
    unregister();

    expect(registry.closeByHost('host-a')).toBe(0);
    expect(close).not.toHaveBeenCalled();
  });

  it('continues closing attachments when a callback throws', () => {
    const registry = new HostAttachmentRegistry();
    const closeFirst = vi.fn(() => {
      throw new Error('close failed');
    });
    const closeSecond = vi.fn();
    registry.register('host-a', closeFirst);
    registry.register('host-a', closeSecond);

    expect(registry.closeByHost('host-a')).toBe(2);
    expect(closeFirst).toHaveBeenCalledOnce();
    expect(closeSecond).toHaveBeenCalledOnce();
  });

  it('closes the full snapshot when a callback unregisters another attachment', () => {
    const registry = new HostAttachmentRegistry();
    const closeFirst = vi.fn();
    const closeSecond = vi.fn();
    const closeThird = vi.fn();
    let unregisterSecond = (): void => {};
    registry.register('host-a', () => {
      closeFirst();
      unregisterSecond();
    });
    unregisterSecond = registry.register('host-a', closeSecond);
    registry.register('host-a', closeThird);

    expect(registry.closeByHost('host-a')).toBe(3);
    expect(closeFirst).toHaveBeenCalledOnce();
    expect(closeSecond).toHaveBeenCalledOnce();
    expect(closeThird).toHaveBeenCalledOnce();
  });
});
