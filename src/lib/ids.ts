import type { Micros } from './time';
import { wallClockNowUs } from './time';

/** 每个打开窗口的稳定标识，用于冲突追溯（"这条修改来自哪个窗口"）。 */
export function getTabId(): string {
  try {
    const existing = sessionStorage.getItem('frd.tabId');
    if (existing) return existing;
    const id = `tab-${randomToken(6)}`;
    sessionStorage.setItem('frd.tabId', id);
    return id;
  } catch {
    return `tab-${randomToken(6)}`;
  }
}

export function newProjectId(): string {
  return `prj_${randomToken(16)}`;
}

export function wallNow(): Micros {
  return wallClockNowUs();
}

export function randomToken(len: number): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  const buf = new Uint8Array(len);
  const c = globalThis.crypto;
  if (c?.getRandomValues) {
    c.getRandomValues(buf);
    for (let i = 0; i < len; i++) out += alphabet[buf[i] % alphabet.length];
  } else {
    for (let i = 0; i < len; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
}

export function shortTabId(tabId: string): string {
  return tabId.replace(/^tab-/, '#');
}
