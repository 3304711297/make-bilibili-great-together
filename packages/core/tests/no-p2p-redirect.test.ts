import { describe, it, expect, vi, afterEach } from 'vitest';
import { createCore } from '../src/engine/scheduler';
import { createLogger, type MinimalConsole } from '../src/logger';
import noP2P from '../src/modules/no-p2p';

class FakeXHR {
  protected _response = '';
  get response() { return this._response; }
  set response(v: unknown) { this._response = v as string; }
  open() {}
  send() {}
  setRequestHeader() {}
}

function fakeLogger(): MinimalConsole {
  return {
    log() {}, warn() {}, error() {}, info() {}, debug() {}, trace() {},
    group() {}, groupCollapsed() {}, groupEnd() {}
  };
}

function makeFakeWindow(fetchImpl: ReturnType<typeof vi.fn>, hosts: string[]): Window & typeof globalThis {
  class FakeHTMLMediaElement {}
  Object.defineProperty(FakeHTMLMediaElement.prototype, 'src', {
    configurable: true,
    get() { return ''; },
    set() {}
  });
  return {
    fetch: fetchImpl,
    console: fakeLogger(),
    location: { hostname: 'www.bilibili.com', pathname: '/video/BV1', href: 'https://www.bilibili.com/video/BV1' },
    XMLHttpRequest: FakeXHR,
    HTMLMediaElement: FakeHTMLMediaElement,
    __playinfo__: {
      data: {
        dash: {
          video: [{
            baseUrl: `https://${hosts[0]}/upgcxcode/9/9/x/x.m4s?os=upos&trid=1`,
            backupUrl: hosts.slice(1).map(h => `https://${h}/upgcxcode/9/9/x/x.m4s?os=upos&trid=1`)
          }],
          audio: []
        }
      }
    },
    document: {
      readyState: 'complete',
      adoptedStyleSheets: [] as unknown[],
      createElement: () => ({}),
      head: { appendChild: () => {} }
    },
    CSSStyleSheet: class { replaceSync() {} }
  } as unknown as Window & typeof globalThis;
}

function makeFakeResponse(opts: { redirected: boolean; url: string; bodyText: string }) {
  const cancelSpy = vi.fn(async () => {});
  const res = new Response(opts.bodyText, { status: 200 });
  Object.defineProperty(res, 'redirected', { value: opts.redirected });
  Object.defineProperty(res, 'url', { value: opts.url });
  Object.defineProperty(res, 'body', {
    value: { cancel: cancelSpy }
  });
  return { res, cancelSpy };
}

describe('no-p2p P2P redirect defusal', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('mirror 宿主重定向到 P2P 域名时取消原响应体并重试其他 mirror 宿主', async () => {
    const hosts = ['upos-sz-mirrortest01.bilivideo.com', 'upos-sz-mirrortest02.bilivideo.com'];
    const calls: string[] = [];
    let firstCancelSpy: ReturnType<typeof vi.fn> | null = null;

    const nativeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (calls.length === 1) {
        const { res, cancelSpy } = makeFakeResponse({
          redirected: true,
          url: 'https://cdn1.yirujs.com/upgcxcode/9/9/x/x.m4s',
          bodyText: 'p2p-redirected'
        });
        firstCancelSpy = cancelSpy;
        return res;
      }
      const { res } = makeFakeResponse({
        redirected: false,
        url,
        bodyText: 'clean-mirror'
      });
      return res;
    });

    const w = makeFakeWindow(nativeFetch, hosts);
    vi.stubGlobal('unsafeWindow', w);
    const logger = createLogger(fakeLogger());
    const core = createCore({ modules: [noP2P(logger)], console: fakeLogger(), unsafeWindow: w });

    const out = await w.fetch(`https://${hosts[0]}/upgcxcode/9/9/x/x.m4s?os=upos&trid=1`);
    expect(calls.length).toBe(2);
    expect(new URL(calls[1]).hostname).not.toBe(new URL(calls[0]).hostname);
    expect(firstCancelSpy).toHaveBeenCalledTimes(1);
    expect(out.redirected).toBe(false);
    core.onUnload();
  });

  it('未发生 P2P 重定向时直接返回原响应，不额外重试', async () => {
    const hosts = ['upos-sz-mirrortest01.bilivideo.com', 'upos-sz-mirrortest02.bilivideo.com'];
    const nativeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return makeFakeResponse({ redirected: false, url, bodyText: 'ok' }).res;
    });

    const w = makeFakeWindow(nativeFetch, hosts);
    vi.stubGlobal('unsafeWindow', w);
    const logger = createLogger(fakeLogger());
    const core = createCore({ modules: [noP2P(logger)], console: fakeLogger(), unsafeWindow: w });

    const out = await w.fetch(`https://${hosts[0]}/upgcxcode/9/9/x/x.m4s?os=upos&trid=1`);
    expect(nativeFetch).toHaveBeenCalledTimes(1);
    expect(out.redirected).toBe(false);
    core.onUnload();
  });

  it('非 Akamai 视频宿主强制 redirect: manual；收到 opaqueredirect 时封禁并切换宿主', async () => {
    const hosts = ['upos-sz-mirrortest01.bilivideo.com', 'upos-sz-mirrortest02.bilivideo.com'];
    const calls: { url: string; redirect?: RequestRedirect }[] = [];
    const nativeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, redirect: init?.redirect });
      if (calls.length === 1) {
        const res = new Response(null, { status: 200 });
        Object.defineProperty(res, 'type', { value: 'opaqueredirect' });
        Object.defineProperty(res, 'status', { value: 0 });
        Object.defineProperty(res, 'redirected', { value: false });
        Object.defineProperty(res, 'url', { value: '' });
        return res;
      }
      return makeFakeResponse({ redirected: false, url, bodyText: 'clean' }).res;
    });

    const w = makeFakeWindow(nativeFetch, hosts);
    vi.stubGlobal('unsafeWindow', w);
    const logger = createLogger(fakeLogger());
    const core = createCore({ modules: [noP2P(logger)], console: fakeLogger(), unsafeWindow: w });

    const out = await w.fetch(`https://${hosts[0]}/upgcxcode/9/9/x/x.m4s?os=upos&trid=1`);
    expect(calls.length).toBe(2);
    expect(calls[0].redirect).toBe('manual');
    expect(calls[1].redirect).toBe('manual');
    expect(new URL(calls[1].url).hostname).not.toBe(new URL(calls[0].url).hostname);
    expect(out.type).not.toBe('opaqueredirect');
    core.onUnload();
  });

  it('Akamai 宿主保留 redirect: follow；非视频 URL 不篡改 redirect', async () => {
    const hosts = ['upos-hz-mirrorakam.akamaized.net'];
    const calls: { url: string; redirect?: RequestRedirect }[] = [];
    const nativeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, redirect: init?.redirect });
      return makeFakeResponse({ redirected: false, url, bodyText: 'ok' }).res;
    });

    const w = makeFakeWindow(nativeFetch, hosts);
    vi.stubGlobal('unsafeWindow', w);
    const logger = createLogger(fakeLogger());
    const core = createCore({ modules: [noP2P(logger)], console: fakeLogger(), unsafeWindow: w });

    await w.fetch(`https://${hosts[0]}/upgcxcode/9/9/x/x.m4s?os=upos&trid=1`);
    await w.fetch('https://api.bilibili.com/x/web-interface/nav');
    expect(calls[0].redirect).toBe('follow');
    expect(calls[1].redirect).toBeUndefined();
    core.onUnload();
  });

  it('网络/CORS 抛错时自动故障转移并冷却故障宿主，后续请求直走健康宿主', async () => {
    const hosts = ['upos-sz-mirrortest01.bilivideo.com', 'upos-sz-mirrortest02.bilivideo.com'];
    const probe = {
      ensureProbe: () => {},
      getBestHost: () => ({ host: hosts[0], expiresAt: Date.now() + 300_000 }),
      getStatus: () => null,
      destroy: () => {}
    };
    const calls: string[] = [];
    const nativeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (new URL(url).hostname === hosts[0]) {
        throw new TypeError('Failed to fetch');
      }
      return makeFakeResponse({ redirected: false, url, bodyText: 'healthy' }).res;
    });

    const w = makeFakeWindow(nativeFetch, hosts);
    vi.stubGlobal('unsafeWindow', w);
    const logger = createLogger(fakeLogger());
    const core = createCore({ modules: [noP2P(logger, { current: { probe } })], console: fakeLogger(), unsafeWindow: w });

    const out1 = await w.fetch(`https://${hosts[0]}/upgcxcode/9/9/x/x.m4s?os=upos&trid=1`);
    expect(await out1.text()).toBe('healthy');
    expect(calls.map(u => new URL(u).hostname)).toEqual([hosts[0], hosts[1]]);

    calls.length = 0;
    const out2 = await w.fetch(`https://${hosts[0]}/upgcxcode/9/9/x/x.m4s?os=upos&trid=1`);
    expect(await out2.text()).toBe('healthy');
    expect(calls.map(u => new URL(u).hostname)).toEqual([hosts[1]]);
    core.onUnload();
  });

  it('慢超时 (>3s) 失败在备用宿主成功后重放 deferred failure 并冷却故障宿主', async () => {
    let now = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const hosts = ['upos-sz-mirrortest01.bilivideo.com', 'upos-sz-mirrortest02.bilivideo.com'];
    const probe = {
      ensureProbe: () => {},
      getBestHost: () => ({ host: hosts[0], expiresAt: Date.now() + 300_000 }),
      getStatus: () => null,
      destroy: () => {}
    };
    const calls: string[] = [];
    const nativeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push(new URL(url).hostname);
      if (new URL(url).hostname === hosts[0]) {
        now += 3_500;
        throw new TypeError('Timed out');
      }
      now += 100;
      return makeFakeResponse({ redirected: false, url, bodyText: 'recovered' }).res;
    });

    const w = makeFakeWindow(nativeFetch, hosts);
    vi.stubGlobal('unsafeWindow', w);
    const logger = createLogger(fakeLogger());
    const core = createCore({ modules: [noP2P(logger, { current: { probe } })], console: fakeLogger(), unsafeWindow: w });

    const out1 = await w.fetch(`https://${hosts[0]}/upgcxcode/9/9/x/x.m4s?os=upos&trid=1`);
    expect(await out1.text()).toBe('recovered');
    expect(calls).toEqual([hosts[0], hosts[1]]);

    calls.length = 0;
    const out2 = await w.fetch(`https://${hosts[0]}/upgcxcode/9/9/x/x.m4s?os=upos&trid=1`);
    expect(await out2.text()).toBe('recovered');
    expect(calls).toEqual([hosts[1]]);
    core.onUnload();
  });

  it('可重试 HTTP 错误 (503/500) 自动换源；全部失败时保留最后一个 HTTP 错误响应', async () => {
    const hosts = ['upos-sz-mirrortest01.bilivideo.com', 'upos-sz-mirrortest02.bilivideo.com'];
    const probe = {
      ensureProbe: () => {},
      getBestHost: () => ({ host: hosts[0], expiresAt: Date.now() + 300_000 }),
      getStatus: () => null,
      destroy: () => {}
    };
    const calls: string[] = [];
    let failAll = false;
    const cancelSpies: ReturnType<typeof vi.fn>[] = [];
    const nativeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const host = new URL(url).hostname;
      calls.push(host);
      if (failAll || host === hosts[0]) {
        const status = host === hosts[0] ? 503 : 500;
        const res = new Response(`err-${status}`, { status });
        const cancelSpy = vi.fn(async () => {});
        cancelSpies.push(cancelSpy);
        Object.defineProperty(res, 'body', { value: { cancel: cancelSpy } });
        return res;
      }
      return makeFakeResponse({ redirected: false, url, bodyText: 'ok-after-503' }).res;
    });

    const w = makeFakeWindow(nativeFetch, hosts);
    vi.stubGlobal('unsafeWindow', w);
    const logger = createLogger(fakeLogger());
    const core = createCore({ modules: [noP2P(logger, { current: { probe } })], console: fakeLogger(), unsafeWindow: w });

    const out1 = await w.fetch(`https://${hosts[0]}/upgcxcode/9/9/x/x.m4s?os=upos&trid=1`);
    expect(await out1.text()).toBe('ok-after-503');
    expect(calls).toEqual([hosts[0], hosts[1]]);
    expect(cancelSpies[0]).toHaveBeenCalledTimes(1);

    // 全部宿主返回 HTTP 错误：返回最后一份 HTTP 错误响应而非抛 TypeError
    failAll = true;
    calls.length = 0;
    cancelSpies.length = 0;
    const hosts2 = ['upos-sz-mirrortest03.bilivideo.com', 'upos-sz-mirrortest04.bilivideo.com'];
    const w2 = makeFakeWindow(nativeFetch, hosts2);
    vi.stubGlobal('unsafeWindow', w2);
    const core2 = createCore({ modules: [noP2P(logger)], console: fakeLogger(), unsafeWindow: w2 });
    const out2 = await w2.fetch(`https://${hosts2[0]}/upgcxcode/9/9/x/x.m4s?os=upos&trid=1`);
    expect(out2.status).toBe(500);
    expect(calls.length).toBe(2);
    expect(cancelSpies[0]).toHaveBeenCalledTimes(1);
    expect(cancelSpies[1]).not.toHaveBeenCalled();
    core.onUnload();
    core2.onUnload();
  });

  it('所有候选均触发 P2P 重定向时抛出 TypeError', async () => {
    const hosts = ['upos-sz-mirrortest01.bilivideo.com', 'upos-sz-mirrortest02.bilivideo.com'];
    const nativeFetch = vi.fn(async () => {
      const res = new Response(null, { status: 200 });
      Object.defineProperty(res, 'type', { value: 'opaqueredirect' });
      Object.defineProperty(res, 'status', { value: 0 });
      Object.defineProperty(res, 'redirected', { value: false });
      Object.defineProperty(res, 'url', { value: '' });
      return res;
    });

    const w = makeFakeWindow(nativeFetch, hosts);
    vi.stubGlobal('unsafeWindow', w);
    const logger = createLogger(fakeLogger());
    const core = createCore({ modules: [noP2P(logger)], console: fakeLogger(), unsafeWindow: w });

    await expect(w.fetch(`https://${hosts[0]}/upgcxcode/9/9/x/x.m4s?os=upos&trid=1`)).rejects.toThrow('Failed to fetch');
    expect(nativeFetch).toHaveBeenCalledTimes(2);
    core.onUnload();
  });

  it('AbortError 直接透传且不重试', async () => {
    const hosts = ['upos-sz-mirrortest01.bilivideo.com', 'upos-sz-mirrortest02.bilivideo.com'];
    const nativeFetch = vi.fn(async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    });

    const w = makeFakeWindow(nativeFetch, hosts);
    vi.stubGlobal('unsafeWindow', w);
    const logger = createLogger(fakeLogger());
    const core = createCore({ modules: [noP2P(logger)], console: fakeLogger(), unsafeWindow: w });

    await expect(w.fetch(`https://${hosts[0]}/upgcxcode/9/9/x/x.m4s?os=upos&trid=1`)).rejects.toMatchObject({ name: 'AbortError' });
    expect(nativeFetch).toHaveBeenCalledTimes(1);
    core.onUnload();
  });

  it('非 GET 请求仅改写 URL 并设 redirect: manual；live-bvc 直播流不被 onFetch 接管', async () => {
    const hosts = ['upos-sz-mirrortest01.bilivideo.com', 'upos-sz-mirrortest02.bilivideo.com'];
    const seen: { url: string; redirect?: RequestRedirect }[] = [];
    const nativeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      seen.push({ url, redirect: init?.redirect });
      return makeFakeResponse({ redirected: false, url, bodyText: 'ok' }).res;
    });

    const w = makeFakeWindow(nativeFetch, hosts);
    vi.stubGlobal('unsafeWindow', w);
    const logger = createLogger(fakeLogger());
    const onRespSpy = vi.fn(res => res);
    const respObserver = { name: 'observer', description: '观察 onResponse', any(h: { onResponse: (cb: typeof onRespSpy) => void }) { h.onResponse(onRespSpy); } };
    const core = createCore({ modules: [noP2P(logger), respObserver], console: fakeLogger(), unsafeWindow: w });

    await w.fetch(`https://${hosts[0]}/upgcxcode/9/9/x/x.m4s?os=upos&trid=1`, { method: 'POST', body: 'x' });
    expect(seen[0].redirect).toBe('manual');
    expect(onRespSpy).toHaveBeenCalledTimes(1);

    await w.fetch('https://d1--cn-gotcha204.bilivideo.com/live-bvc/123/live_1_2.m3u8');
    expect(seen[1].redirect).toBeUndefined();
    expect(onRespSpy).toHaveBeenCalledTimes(2);
    core.onUnload();
  });
});
