export class HostAttachmentRegistry {
  private readonly attachments = new Map<string, Set<{ close: () => void }>>();

  register(hostId: string, close: () => void): () => void {
    const registration = { close };
    const hostAttachments = this.attachments.get(hostId) ?? new Set();
    hostAttachments.add(registration);
    this.attachments.set(hostId, hostAttachments);

    let registered = true;
    return () => {
      if (!registered) return;
      registered = false;
      hostAttachments.delete(registration);
      if (hostAttachments.size === 0 && this.attachments.get(hostId) === hostAttachments) {
        this.attachments.delete(hostId);
      }
    };
  }

  closeByHost(hostId: string): number {
    const hostAttachments = this.attachments.get(hostId);
    if (hostAttachments === undefined) return 0;

    const registrations = [...hostAttachments];
    this.attachments.delete(hostId);
    for (const attachment of registrations) {
      try {
        attachment.close();
      } catch {
        // One failed local close must not prevent other attachments from closing.
      }
    }
    return registrations.length;
  }
}
