import { isAkamaiHost, isP2PRedirect, type ProbeFetch } from '@mbgt/core';

// isolated world 的裸 fetch（无任何 hook 改写）——探测必须走这条通道，
// 否则 MAIN world 的 no-p2p onBeforeFetch 会把候选宿主改写成最优宿主（探测退化）。
export function createExtensionProbeFetch(): ProbeFetch {
  return (url, timeoutMs, signal) => new Promise(resolve => {
    const started = performance.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    // destroy 取消（backlog #1）：外部 signal 并入内部超时 ctrl，fetch 原生支持
    signal?.addEventListener('abort', () => ctrl.abort(), { once: true });
    let redirect: RequestRedirect = 'manual';
    try {
      redirect = isAkamaiHost(new URL(url).hostname) ? 'follow' : 'manual';
    } catch { /* fallback manual */ }
    fetch(url, { headers: { Range: 'bytes=0-1023' }, redirect, signal: ctrl.signal })
      .then((res) => {
        res.body?.cancel().catch(() => {});
        if (isP2PRedirect(res)) {
          resolve({ ok: false, ms: Math.round(performance.now() - started) });
          return;
        }
        resolve({ ok: true, ms: Math.round(performance.now() - started) });
      })
      .catch(() => resolve({ ok: false, ms: Math.round(performance.now() - started) }))
      .finally(() => clearTimeout(timer));
  });
}
