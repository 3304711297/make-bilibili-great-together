// Ported from SukkaW/Make-Bilibili-Great-Than-Ever-Before (MIT) © SukkaW
import { isAbortErrorLike } from 'foxts/abort-error';
import { noop } from 'foxts/noop';
import type { ModuleMeta } from '../types';
import type { Logger } from '../logger';
import { defineReadonlyProperty } from '../utils/define-readonly-property';
import { createCDNUtil, isAkamaiHost, isP2PRedirect, MediaOutcome, type CdnUtilHooks } from '../utils/get-cdn-url';
import { getUrlFromRequest } from '../utils/get-url-from-request';
import { createRetrieKeywordFilter } from 'foxts/retrie';
import { onDOMContentLoaded } from '../utils/on-load-event';
import { recordInterception } from '../features/stats/registry';

const knownNonVideoPattern = createRetrieKeywordFilter([
  'bilibili.com',
  'hdslb.com',
  'bvc.bilivideo.com',
  'bvc-drm.bilivideo.com'
]);
function isKnownNonVideoUrl(url: string | URL): boolean {
  const urlStr = url.toString();
  if (knownNonVideoPattern(urlStr)) {
    return true;
  }
  if (typeof url === 'string') {
    return url.startsWith('data:') || url.startsWith('blob:');
  }
  return url.protocol === 'data:' || url.protocol === 'blob:';
}

declare global {
  interface Window {
    __playinfo__?: unknown
  }
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function classifyHttpFailure(status: number): MediaOutcome | null {
  if (status >= 200 && status < 300) return null;
  if (status === 401 || status === 403) return MediaOutcome.Refused;
  if (status === 404 || status === 410) return MediaOutcome.Missing;
  if (status === 412 || status === 429 || status === 503) return MediaOutcome.Throttled;
  if (status === 408 || status >= 500) return MediaOutcome.ServerError;
  return null;
}

export default function noP2P(logger: Logger, cdnHooksRef?: { current?: CdnUtilHooks }): ModuleMeta {
  // 上游为 utils/get-cdn-url 中的模块级懒加载单例 getCDNUtil()；core 内 logger 需注入，
  // 故改为工厂作用域内持有一个 createCDNUtil(logger) 实例（每次 getDefaultModules 调用各创建一次）
  const cdnUtil = createCDNUtil(logger, cdnHooksRef);

  // 把 cdnUtil 回填给接线层：扩展形态 probe 晚挂载时经 replayPendingProbe 补探首载候选
  if (cdnHooksRef) cdnHooksRef.current = { ...(cdnHooksRef.current ?? {}), cdnUtil: { replayPendingProbe: () => cdnUtil.replayPendingProbe() } };

  const recordReplacedIfChanged = (fromUrl: string, toUrl: string): void => {
    try {
      if (toUrl !== fromUrl) recordInterception('p2p-replaced');
    } catch { /* 统计不影响替换 */ }
  };

  // 统计埋点：只在 URL 实际被改写时计数（包装不改变替换语义与错误路径）
  const replaceCdnUrl = (url: string | URL, meta: string): string => {
    const out = cdnUtil.getReplacementCdnUrl(url, meta);
    recordReplacedIfChanged(typeof url === 'string' ? url : url.href, out);
    return out;
  };

  return {
    name: 'no-p2p',
    description: '防止叔叔用 P2P CDN 省下纸钱',
    any({ onXhrOpen, onFetch, onXhrResponse }) {
      class MockPCDNLoader { }

      class MockBPP2PSDK {
        on = noop;
      }

      class MockSeederSDK { }

      defineReadonlyProperty(unsafeWindow, 'PCDNLoader', MockPCDNLoader);
      defineReadonlyProperty(unsafeWindow, 'BPP2PSDK', MockBPP2PSDK);
      defineReadonlyProperty(unsafeWindow, 'SeederSDK', MockSeederSDK);

      if (isObject(unsafeWindow.__playinfo__)) {
        cdnUtil.saveAndParsePlayerInfo(unsafeWindow.__playinfo__, 'unsafeWindow.__playinfo__');
      } else {
        logger.warn('No unsafeWindow.__playinfo__ found, waiting for a microtask and check again.', { json: unsafeWindow.__playinfo__ });

        Promise.resolve().finally(() => {
          if (isObject(unsafeWindow.__playinfo__)) {
            cdnUtil.saveAndParsePlayerInfo(unsafeWindow.__playinfo__, 'unsafeWindow.__playinfo__ (microtask)');
          } else {
            logger.warn('No unsafeWindow.__playinfo__ found in microtask either, waiting for DOMContentLoaded and check again.', { json: unsafeWindow.__playinfo__ });
            onDOMContentLoaded(() => {
              if (isObject(unsafeWindow.__playinfo__)) {
                cdnUtil.saveAndParsePlayerInfo(unsafeWindow.__playinfo__, 'unsafeWindow.__playinfo__ (DOMContentLoaded)');
              }
            });
          }
        });
      }

      onXhrResponse((_method, url, response, _xhr) => {
        if (typeof response === 'string' && url.toString().includes('api.bilibili.com/x/player/wbi/playurl')) {
          try {
            cdnUtil.saveAndParsePlayerInfo(JSON.parse(response), 'playurl XHR API');
          } catch (e) {
            logger.error('Failed to parse playinfo XHR API JSON', e, { response });
          }
        }

        return response;
      });

      // Patch new Native Player
      (function (HTMLMediaElementPrototypeSrcDescriptor) {
        Object.defineProperty(unsafeWindow.HTMLMediaElement.prototype, 'src', {
          ...HTMLMediaElementPrototypeSrcDescriptor,
          set(value: string) {
            if (typeof value !== 'string') {
              // 上游 lint 指令（本仓库未启用该规则）：sukka/unicorn/no-useless-coercion -- fuck typescript-eslint about never
              value = String(value);
            }

            if (!value.startsWith('blob:') && !value.startsWith('data:')) {
              // we don't care about blob urls
              // they will use another way to fetch the real url and turn it into blob url anyway
              // we can intercept that fetch/XHR instead
              try {
                value = replaceCdnUrl(value, 'HTMLMediaElement.prototype.src');
              } catch (e) {
                logger.error('Failed to handle HTMLMediaElement.prototype.src setter', e, { value });
              }
            }

            HTMLMediaElementPrototypeSrcDescriptor?.set?.call(this, value);
          }
        });
      })(Object.getOwnPropertyDescriptor(unsafeWindow.HTMLMediaElement.prototype, 'src'));

      onXhrOpen((xhrOpenArgs) => {
        const xhrUrl = xhrOpenArgs[1];
        if (isKnownNonVideoUrl(xhrUrl)) {
          return xhrOpenArgs;
        }

        try {
          xhrOpenArgs[1] = replaceCdnUrl(xhrUrl, 'XMLHttpRequest.prototype.open');
        } catch (e) {
          logger.error('Failed to replace P2P for XMLHttpRequest.prototype.open', e, { xhrUrl });
        }

        return xhrOpenArgs;
      });

      const MAX_HOST_RETRIES = 4;

      async function fetchMedia(
        rawUrl: string,
        initial: { url: string; fileKey: string | null },
        send: (targetUrl: string) => Promise<Response>,
        signal: AbortSignal | null | undefined
      ): Promise<Response> {
        cdnUtil.beginFlight(performance.now());
        let lastErrorResponse: Response | null = null;
        let deferredFailures: Array<[{ hostname: string; href: string }, MediaOutcome]> | null = null;
        const tried = new Set<string>();
        let currentUrl: string | null = initial.url;

        try {
          for (let attempt = 0; currentUrl !== null && attempt <= MAX_HOST_RETRIES; attempt++) {
            if (signal?.aborted) {
              signal.throwIfAborted();
            }

            let currentAddr: { hostname: string; href: string };
            try {
              const parsed = new URL(currentUrl);
              currentAddr = { hostname: parsed.hostname, href: parsed.href };
            } catch {
              break;
            }
            tried.add(currentAddr.hostname);
            const attemptStart = performance.now();
            let res: Response;
            try {
              res = await send(currentAddr.href);
            } catch (e) {
              if (signal?.aborted || isAbortErrorLike(e)) {
                throw e;
              }
              const now = performance.now();
              const outcome = now - attemptStart < 150 ? MediaOutcome.ConnectFail : MediaOutcome.Network;
              cdnUtil.recordOutcome(currentAddr, initial.fileKey, outcome, now);
              if (!cdnUtil.isCoolingDown(currentAddr.hostname, now)) {
                (deferredFailures ??= []).push([currentAddr, outcome]);
              }
              const next = attempt < MAX_HOST_RETRIES
                ? cdnUtil.resolveMediaUrl(rawUrl, 'fetch failover', tried)
                : null;
              if (next === null) {
                if (lastErrorResponse !== null) {
                  break;
                }
                throw e;
              }
              logger.warn('[no-p2p] fetch failed, retrying on another host', {
                from: currentAddr.hostname,
                outcome
              });
              currentUrl = next.url;
              continue;
            }

            const now = performance.now();
            cdnUtil.noteBytes(now);
            if (deferredFailures !== null) {
              for (let i = 0, len = deferredFailures.length; i < len; i++) {
                cdnUtil.recordOutcome(deferredFailures[i][0], initial.fileKey, deferredFailures[i][1], now);
              }
              deferredFailures = null;
            }

            const redirectFailure = isP2PRedirect(res);
            const outcome = redirectFailure ? MediaOutcome.Redirect : classifyHttpFailure(res.status);
            if (outcome !== null) {
              if (redirectFailure) {
                res.body?.cancel().catch(noop);
              } else {
                lastErrorResponse?.body?.cancel().catch(noop);
                lastErrorResponse = res;
              }
              cdnUtil.recordOutcome(currentAddr, initial.fileKey, outcome, now);
              logger.warn(
                redirectFailure
                  ? '[no-p2p] P2P redirect detected in fetch, retrying on another host'
                  : '[no-p2p] fetch HTTP error, retrying on another host',
                redirectFailure
                  ? { from: currentAddr.hostname, to: res.type === 'opaqueredirect' ? 'opaqueredirect' : res.url }
                  : { from: currentAddr.hostname, status: res.status, outcome }
              );
              const next = attempt < MAX_HOST_RETRIES
                ? cdnUtil.resolveMediaUrl(rawUrl, 'fetch failover', tried)
                : null;
              if (next !== null && redirectFailure) {
                recordReplacedIfChanged(currentAddr.href, next.url);
              }
              currentUrl = next?.url ?? null;
              continue;
            }

            lastErrorResponse?.body?.cancel().catch(noop);
            lastErrorResponse = null;
            if (res.ok) {
              cdnUtil.recordOutcome(currentAddr, initial.fileKey, MediaOutcome.Ok, now);
            }
            return res;
          }

          if (signal?.aborted) {
            signal.throwIfAborted();
          }
          if (lastErrorResponse !== null) {
            const fallback = lastErrorResponse;
            lastErrorResponse = null;
            return fallback;
          }
          const TypeErrCtor = unsafeWindow.TypeError ?? TypeError;
          throw new TypeErrCtor('Failed to fetch');
        } finally {
          lastErrorResponse?.body?.cancel().catch(noop);
          cdnUtil.endFlight();
        }
      }

      onFetch((fetchArgs, $fetch) => {
        const [input, init] = fetchArgs;
        const rawUrl = getUrlFromRequest(input);
        if (!rawUrl || isKnownNonVideoUrl(rawUrl)) {
          return null;
        }

        const initial = cdnUtil.resolveMediaUrl(rawUrl, 'fetch');
        if (initial === null) {
          return null;
        }
        recordReplacedIfChanged(rawUrl, initial.url);

        const req = typeof input === 'object' && 'url' in input ? input : null;
        const ReqCtor = unsafeWindow.Request ?? Request;
        const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
        if (method !== 'GET' || init?.body != null || (req !== null && (req.body !== null || req.bodyUsed))) {
          if (initial.url !== rawUrl) {
            fetchArgs[0] = req ? new ReqCtor(initial.url, req) : initial.url;
          }
          try {
            const targetHost = new URL(initial.url).hostname;
            // Only Akamai is allowed to redirect to an edge; non-Akamai hosts use `manual` so the
            // browser stops at the 3xx (`opaqueredirect`) without ever contacting a PCDN target
            fetchArgs[1] = {
              ...init,
              redirect: isAkamaiHost(targetHost) ? 'follow' : 'manual'
            };
          } catch { /* ignore invalid URL */ }
          return null;
        }

        const signal = init?.signal === undefined ? req?.signal : init.signal;
        return fetchMedia(
          rawUrl,
          initial,
          (targetUrl) => {
            let targetHost = '';
            try {
              targetHost = new URL(targetUrl).hostname;
            } catch { /* fallback manual */ }
            const nextInput = req
              ? (targetUrl === req.url ? req : new ReqCtor(targetUrl, req))
              : targetUrl;
            const nextInit: RequestInit = {
              ...init,
              redirect: isAkamaiHost(targetHost) ? 'follow' : 'manual'
            };
            return $fetch(nextInput, nextInit);
          },
          signal
        );
      });
    }
  };
}
