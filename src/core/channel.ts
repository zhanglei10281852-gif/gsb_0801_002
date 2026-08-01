/**
 * Cross-window channel.
 * -----------------------------------------------------------------------------
 * When the same project is open in two windows/tabs, each append is announced
 * on a BroadcastChannel so the other window can re-read the log and re-reduce.
 * This is a *notification* only — the source of truth is always the persisted
 * op log, never the message payload. That means even if a broadcast is missed
 * (channel unsupported, window was closed), reopening still recovers the full
 * state from storage, and conflicts are detected by the reducer's baseRev rule
 * rather than by relying on message delivery.
 */

export interface ChannelMessage {
  type: 'op-appended';
  projectId: string;
  seq: number;
  origin: string;
}

export type ChannelListener = (msg: ChannelMessage) => void;

export interface CrossWindowChannel {
  post(msg: ChannelMessage): void;
  subscribe(listener: ChannelListener): () => void;
  close(): void;
}

export class BroadcastChannelBus implements CrossWindowChannel {
  private channel: BroadcastChannel | null;
  private listeners = new Set<ChannelListener>();

  constructor(name = 'media-review-station') {
    const Ctor = (globalThis as { BroadcastChannel?: typeof BroadcastChannel }).BroadcastChannel;
    this.channel = Ctor ? new Ctor(name) : null;
    if (this.channel) {
      this.channel.onmessage = (ev: MessageEvent<ChannelMessage>) => {
        for (const l of this.listeners) l(ev.data);
      };
    }
  }

  post(msg: ChannelMessage): void {
    this.channel?.postMessage(msg);
  }

  subscribe(listener: ChannelListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    this.channel?.close();
    this.channel = null;
    this.listeners.clear();
  }
}

/** No-op channel used in tests / environments without BroadcastChannel. */
export class NullChannel implements CrossWindowChannel {
  post(): void {}
  subscribe(): () => void {
    return () => {};
  }
  close(): void {}
}
