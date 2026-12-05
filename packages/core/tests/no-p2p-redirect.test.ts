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
});
