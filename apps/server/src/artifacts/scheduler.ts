/**
 * Bounded periodic discovery scheduler for configured artifact roots.
 *
 * Local roots use periodic rescans and remote roots use safe scoped polling
 * over the same bounded TargetRunner scripts — no remote daemon is required.
 * Each project refresh is single-flight; failures apply exponential backoff
 * (capped), and the timer is unref'd + cleared on app close.
 */
import type { ArtifactRegistryService } from './registry.js';

export interface ArtifactDiscoverySchedulerOptions {
  service: ArtifactRegistryService;
  intervalMs: number;
  maxBackoffMs?: number;
}

export class ArtifactDiscoveryScheduler {
  private readonly service: ArtifactRegistryService;
  private readonly intervalMs: number;
  private readonly maxBackoffMs: number;
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<void> | null = null;
  private disposed = false;
  private readonly failures = new Map<string, number>();
  private readonly nextAllowedAt = new Map<string, number>();

  constructor(options: ArtifactDiscoverySchedulerOptions) {
    this.service = options.service;
    this.intervalMs = options.intervalMs;
    this.maxBackoffMs = options.maxBackoffMs ?? Math.max(options.intervalMs * 8, 5 * 60_000);
  }

  start(): void {
    if (this.disposed || this.intervalMs <= 0 || this.timer !== undefined) return;
    this.timer = setInterval(() => {
      if (this.disposed || this.current !== null) return;
      this.current = this.tick().finally(() => {
        this.current = null;
      });
    }, this.intervalMs);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    let projectIds: string[];
    try {
      projectIds = this.service.projectIdsWithDiscoveryRoots();
    } catch {
      return;
    }
    // Bounded retention for CLI registration idempotency records runs with
    // discovery polling so stale records are pruned even without new
    // registrations. Best-effort only: retention never blocks discovery.
    try {
      this.service.pruneStaleRegistrationRecords();
    } catch {
      // ignore retention failures
    }
    const now = Date.now();
    for (const projectId of projectIds) {
      if (this.disposed) return;
      const nextAllowed = this.nextAllowedAt.get(projectId) ?? 0;
      if (nextAllowed > now) continue;
      try {
        await this.service.runDiscovery(projectId);
        this.failures.delete(projectId);
        this.nextAllowedAt.delete(projectId);
      } catch {
        const count = (this.failures.get(projectId) ?? 0) + 1;
        this.failures.set(projectId, count);
        const delay = Math.min(this.intervalMs * 2 ** Math.min(count, 8), this.maxBackoffMs);
        this.nextAllowedAt.set(projectId, Date.now() + delay);
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.current !== null) {
      try {
        await this.current;
      } catch {
        // Disposal never fails; the bounded refresh has already stopped.
      }
    }
  }
}
