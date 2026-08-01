/**
 * 跨窗口同步：同一项目的 op 通过 BroadcastChannel 广播。
 * 广播可能因页面休眠而丢失，因此窗口重新聚焦时还需通过
 * adapter.appliedOpsSince 补齐，二者结合保证最终一致。
 */

import type { Op } from '../lib/types';

export class TabSync {
  private channel: BroadcastChannel | null = null;

  constructor(
    projectId: string,
    private readonly tabId: string,
    private readonly onRemoteOp: (op: Op) => void,
  ) {
    if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(`frd-project-${projectId}`);
      this.channel.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as { tabId?: string; op?: Op };
        if (msg?.op && msg.tabId !== this.tabId) {
          this.onRemoteOp(msg.op);
        }
      };
    }
  }

  publish(op: Op): void {
    this.channel?.postMessage({ tabId: this.tabId, op });
  }

  close(): void {
    this.channel?.close();
    this.channel = null;
  }
}
