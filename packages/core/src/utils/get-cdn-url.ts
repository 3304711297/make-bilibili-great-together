/**
 * IMPORTANT NOTICE for those who want to implement similar functionality:
 *
 * "Make Bilibili Great Than Ever Before" does not have control of the Bilibili web player, we can
 * only hijack the HTTP request fired by the Bilibili web player and replace the URL on the fly,
 * thus we must implement such complex logic.
 *
 * If you are implementing a third-party Bilibili player or Bilibili video downloader, you already
 * have all the control. You can just choose one best URL from the full CDN information and then
 * move on.
 */

// Ported from SukkaW/Make-Bilibili-Great-Than-Ever-Before (MIT) © SukkaW
import { pickOne } from 'foxts/pick-random';
import { createRetrieKeywordFilter } from 'foxts/retrie';
import type { Logger } from '../logger';
import type { CdnProbe } from '../features/cdn-probe/probe';
import flru from 'flru';
import { split0th } from 'foxts/split-nth';

export interface CdnUtilHooks {
  /** 懒挂载的探测实例（接线层异步读取设置后回填，见 Plan 4 Task 6） */
  probe?: CdnProbe;
  /** noP2P 工厂回填：接线层 probe 后挂时调用 replayPendingProbe 补探首载候选 */
  cdnUtil?: { replayPendingProbe(): void };
}

const PROXY_TF = 'proxy-tf-all-ws.bilivideo.com';
const FALLBACK_CDN_HOST = 'upos-sz-mirrorali.bilivideo.com';

const MCDN_UPGCXCODE_URL_HOSTNAME_TO_BE_REPLACED = 'make-bilibili-great-than-ever-before.secret-internal-do-not-use-or-you-will-be-fired.nxdomain.skk.moe';

const mirrorRegex = /^https?:\/\/(?:upos-\w+-(?!302)[\w-]+|(?:upos|proxy)-tf-[^/]+)\.(?:bilivideo|akamaized)\.(?:com|net)\/upgcxcode/;
const mCdnTfRegex = /^https?:\/\/(?:(?:\d{1,3}\.){3}\d{1,3}|[^/]+\.mcdn\.bilivideo\.(?:com|cn|net))(?::\d{1,5})?\/v\d\/resource/;

const knownP2pCdnDomainPattern = createRetrieKeywordFilter([
  '302ppio',
  '302kodo',
  '.mcdn.bilivideo',
  'szbdyd.com',
  '.nexusedgeio.com',
  '.ahdohpiechei.com', // 七牛云 PCDN
  '.mountaintoys.cn',
  '.bvmlt.top',
  'yirujs.com',

  'upos-sz-mirror14b.bilivideo.com' // mirror type, upgcxcode, but it has no valid SSL cert, its SSL cert is for PCDN (*.bilivideo.cn)
]);

export function isP2PCDNDomain(hostname: string): boolean {
  if (knownP2pCdnDomainPattern(hostname)) {
    return true;
  }
  // upos-sz-302ppio.bilivideo.com -> *.nexusedgeio.com
  // upos-sz-302kodo.bilivideo.com -> *.ahdohpiechei.com
  // pattern: *-*302*.*
  const subdomain = split0th(hostname, '.');
  return subdomain.includes('302');
}

export function isAkamaiHost(hostname: string): boolean {
  return hostname.endsWith('.akamaized.net');
}

/** Whether a response is a blocked redirect: an opaque manual redirect, or a followed redirect landing on a known P2P / PCDN domain */
export function isP2PRedirect(response: Pick<Response, 'redirected' | 'url'> & Partial<Pick<Response, 'type' | 'status'>>): boolean {
  if (
    response.type === 'opaqueredirect'
    || response.status === 301
    || response.status === 302
    || response.status === 303
    || response.status === 307
    || response.status === 308
  ) {
    return true;
  }
  if (!response.redirected) {
    return false;
  }
  try {
    return isP2PCDNDomain(new URL(response.url).hostname);
  } catch {
    return false;
  }
}

/** How a media request ended, used by the host cooldown / exclusion model */
export enum MediaOutcome {
  Ok = 'ok',
  Redirect = 'redirect',
  Refused = 'refused',
  Missing = 'missing',
  Throttled = 'throttled',
  ServerError = 'server-error',
  ConnectFail = 'connect-fail',
  Network = 'network'
}

/** Nothing arrived from any host for this long while requests ran: failures may be the viewer's network */
const NETWORK_DOWN_MS = 3000;
const CONNECTION_FAILURES = new Set<MediaOutcome>([
  MediaOutcome.ConnectFail,
  MediaOutcome.Network
]);

interface HostRecord {
  lastUsedAt: number;
  cooldownUntil: number;
  failureStreak: number;
}

export interface CdnUrlData {
  replacementType: string,
  getReplacementUrl(incomingUrl: string | URL): string,
  getFailoverUrl?(incomingUrl: string | URL, excludeHosts: ReadonlySet<string>): string | null,
  // Optional meta
  mirror_urls?: Set<string>,
  bcache_urls?: Set<string>,
  mcdn_upgcxcode_urls?: Set<string>,
  szbdyd_urls?: Set<string>,
  mcdn_tf_urls?: Set<string>
}

function parseCdnUrl(url: string | URL): URL {
  if (typeof url === 'string') {
    return new URL(url.startsWith('//') ? 'https:' + url : url);
  }
  return url;
}

function getFileKey(url: string | URL): string | null {
  try {
    const parsed = parseCdnUrl(url);
    return parsed.pathname + parsed.search;
  } catch {
    return null;
  }
}

export function createCDNUtil(logger: Logger, hooksRef?: { current?: CdnUtilHooks }) {
  // All upgcxcode hosts are interchangeable, so we collect them here
  const mirror_type_upgcxcode_hosts = new Set<string>();
  const bcache_type_upgcxcode_hosts = new Set<string>();
  const redirectedP2pHosts = new Set<string>();
  const hostRecords = new Map<string, HostRecord>();
  const exclusions = flru<Map<string, number>>(256);
  /** Last time bytes arrived from any host, or work resumed after idle */
  let lastBytesAt = -Infinity;
  /** Media requests currently in flight */
  let inFlight = 0;

  const cdnDatas = flru<CdnUrlData>(200);

  // 冻结#1：只保留最新一次未探测输入（覆盖式）；replay 先清后探（幂等）
  let pendingProbe: { hosts: string[]; sampleUrl: string } | null = null;

  function noteBytes(now: number) {
    if (now > lastBytesAt) {
      lastBytesAt = now;
    }
  }

  function beginFlight(now: number) {
    if (inFlight === 0) {
      noteBytes(now);
    }
    inFlight++;
  }

  function endFlight() {
    if (inFlight > 0) {
      inFlight--;
    }
  }

  function isCoolingDown(hostname: string, now: number): boolean {
    return (hostRecords.get(hostname)?.cooldownUntil ?? 0) > now;
  }

  function isExcluded(address: { hostname: string; href: string }, fileKey: string | null, now: number): boolean {
    if (fileKey === null) return false;
    const byHost = exclusions.get(fileKey);
    return byHost !== undefined && ((byHost.get(address.hostname) ?? 0) > now || (byHost.get(address.href) ?? 0) > now);
  }

  function isCandidateBlocked(candidateUrl: string, fileKey: string | null, now: number, excludeHosts?: ReadonlySet<string>): boolean {
    let parsed: URL;
    try {
      parsed = new URL(candidateUrl);
    } catch {
      return true;
    }
    const host = parsed.hostname;
    if (redirectedP2pHosts.has(host)) return true;
    if (excludeHosts?.has(host)) return true;
    if (isCoolingDown(host, now)) return true;
    if (isExcluded(parsed, fileKey, now)) return true;
    return false;
  }

  function applyCooldown(host: HostRecord, now: number, ms: number) {
    host.failureStreak++;
    host.cooldownUntil = Math.max(host.cooldownUntil, now + ms);
  }

  function exclude(key: string, fileKey: string, until: number) {
    let byHost = exclusions.get(fileKey);
    if (!byHost) {
      byHost = new Map<string, number>();
      exclusions.set(fileKey, byHost);
    }
    byHost.set(key, until);
  }

  function markRedirectedHost(hostname: string) {
    redirectedP2pHosts.add(hostname);
    mirror_type_upgcxcode_hosts.delete(hostname);
  }

  function recordOutcome(address: { hostname: string; href: string }, fileKey: string | null, outcome: MediaOutcome, now: number) {
    const { hostname } = address;
    let host = hostRecords.get(hostname);
    if (!host) {
      host = { lastUsedAt: -Infinity, cooldownUntil: 0, failureStreak: 0 };
      hostRecords.set(hostname, host);
    }
    host.lastUsedAt = now;
    if (CONNECTION_FAILURES.has(outcome) && now - lastBytesAt > NETWORK_DOWN_MS) return;
    switch (outcome) {
      case MediaOutcome.Ok:
        noteBytes(now);
        host.failureStreak = 0;
        break;
      case MediaOutcome.Redirect:
        markRedirectedHost(hostname);
        break;
      case MediaOutcome.Missing:
        if (fileKey !== null) exclude(hostname, fileKey, Infinity);
        break;
      case MediaOutcome.Refused:
        // A host may refuse one signed address while accepting others
        if (fileKey !== null) exclude(address.href, fileKey, now + 60 * 1000);
        break;
      case MediaOutcome.Throttled:
        applyCooldown(host, now, 2000 * (2 ** Math.min(host.failureStreak, 3)));
        break;
      case MediaOutcome.ServerError:
      case MediaOutcome.Network:
        applyCooldown(host, now, 1000 * (2 ** Math.min(host.failureStreak, 5)));
        break;
      case MediaOutcome.ConnectFail:
        applyCooldown(host, now, 60 * 1000 * (2 ** Math.min(host.failureStreak, 2)));
        break;
    }
  }

  return {
    saveAndParsePlayerInfo(json: object, meta: string) {
      let dash;

      if (
        'data' in json && typeof json.data === 'object' && json.data !== null
        && 'dash' in json.data && typeof json.data.dash === 'object' && json.data.dash !== null
      ) {
        // normal video player
        dash = json.data.dash;
      } else if (
        // bangumi video player
        'result' in json && typeof json.result === 'object' && json.result !== null
        && 'video_info' in json.result && typeof json.result.video_info === 'object' && json.result.video_info !== null
        && 'dash' in json.result.video_info && typeof json.result.video_info.dash === 'object' && json.result.video_info.dash !== null
      ) {
        dash = json.result.video_info.dash;
      } else {
        logger.warn('Invalid Bilibili Playinfo data', { json });
        return;
      }

      if ('video' in dash && Array.isArray(dash.video)) {
        extractCDNFromVideoOrAudio(dash.video);
      }
      if ('audio' in dash && Array.isArray(dash.audio)) {
        extractCDNFromVideoOrAudio(dash.audio);
      }

      logger.info('CDN URLs extracted', { meta });

      return cdnDatas;
    },
    getReplacementCdnUrl(url: string | URL, meta: string): string {
      const urlObj = parseCdnUrl(url);
      const key = urlObj.pathname + urlObj.search;

      const data = cdnDatas.get(key);
      if (data !== undefined) {
        return data.getReplacementUrl(url);
      }

      logger.warn('No matching CDN URL Group found! Opt-in basic P2P replacement', { meta, url: urlObj.href, key });
      return basicP2PReplacement(urlObj, meta);
    },
    resolveMediaUrl(url: string | URL, meta: string, excludeHosts?: ReadonlySet<string>): { url: string; fileKey: string | null } | null {
      let urlObj: URL;
      try {
        urlObj = parseCdnUrl(url);
      } catch {
        return null;
      }
      const key = urlObj.pathname + urlObj.search;

      const data = cdnDatas.get(key);
      if (data !== undefined) {
        if (excludeHosts) {
          const next = data.getFailoverUrl?.(url, excludeHosts) ?? null;
          return next === null ? null : { url: next, fileKey: key };
        }
        return { url: data.getReplacementUrl(url), fileKey: key };
      }

      const resolved = resolveBasicMediaUrl(urlObj, key, excludeHosts);
      if (resolved === null) {
        return null;
      }
      if (!excludeHosts) {
        logger.warn('No matching CDN URL Group found! Opt-in basic P2P replacement', { meta, url: urlObj.href, key });
      }
      return { url: resolved, fileKey: key };
    },
    replayPendingProbe() {
      const probe = hooksRef?.current?.probe;
      if (!probe || !pendingProbe) return;
      const pending = pendingProbe;
      pendingProbe = null; // 先清后探：幂等
      probe.ensureProbe(pending.hosts, pending.sampleUrl);
    },
    markRedirectedHost,
    noteBytes,
    beginFlight,
    endFlight,
    isCoolingDown,
    recordOutcome
  };

  // upgcxcode 路径/签名跨镜像宿主可互换：探测缓存有效时固定换到最优宿主，否则回退上游随机
  // C 项加固：scheme/port 恒取候选 URL（收集期已 https 化），不继承 incoming——http incoming 不产 http 镜像
  function selectMirrorCandidate(
    candidates: string[],
    fileKey: string | null,
    excludeHosts?: ReadonlySet<string>
  ): string | null {
    const now = performance.now();
    const healthy = candidates.filter(c => !isCandidateBlocked(c, fileKey, now, excludeHosts));
    const best = hooksRef?.current?.probe?.getBestHost();
    if (best && !redirectedP2pHosts.has(best.host) && !excludeHosts?.has(best.host) && !isCoolingDown(best.host, now)) {
      const base = healthy.length > 0 ? pickOne(healthy) : pickOne(candidates);
      const url = new URL(base);
      url.protocol = 'https:';
      url.port = '443';
      url.hostname = best.host;
      if (!isExcluded(url, fileKey, now)) {
        return url.href;
      }
    }
    if (healthy.length > 0) {
      return pickOne(healthy);
    }
    if (candidates.length > 0) {
      const extraHosts = Array.from(mirror_type_upgcxcode_hosts).filter((host) => {
        if (redirectedP2pHosts.has(host) || excludeHosts?.has(host) || isCoolingDown(host, now)) return false;
        try {
          const url = new URL(candidates[0]);
          url.protocol = 'https:';
          url.port = '443';
          url.hostname = host;
          return !isExcluded(url, fileKey, now);
        } catch {
          return false;
        }
      });
      if (extraHosts.length > 0) {
        const url = new URL(candidates[0]);
        url.protocol = 'https:';
        url.port = '443';
        url.hostname = pickOne(extraHosts);
        return url.href;
      }
    }
    if (excludeHosts) {
      return null;
    }
    const usable = candidates.filter((candidate) => {
      try {
        return !redirectedP2pHosts.has(new URL(candidate).hostname);
      } catch {
        return true;
      }
    });
    return pickOne(usable.length > 0 ? usable : candidates);
  }

  function selectBcacheCandidate(
    candidates: string[],
    fileKey: string | null,
    excludeHosts?: ReadonlySet<string>
  ): string | null {
    const now = performance.now();
    const healthy = candidates.filter(c => !isCandidateBlocked(c, fileKey, now, excludeHosts));
    if (healthy.length > 0) {
      return pickOne(healthy);
    }
    if (excludeHosts) {
      return null;
    }
    return pickOne(candidates);
  }

  function extractCDNFromVideoOrAudio(data: unknown[]) {
    // In the data there is an array of baseUrl/backupUrl objects
    // Each array consists of different quality levels
    // We do not care about the quality levels, just extract all URLs per group
    // Which we will be matching against later
    for (let i = 0, len = data.length; i < len; i++) {
      const videoOrAudio = data[i];
      if (typeof videoOrAudio !== 'object' || videoOrAudio === null) {
        continue;
      }

      const knownUrls = new Set<string>();

      if ('baseUrl' in videoOrAudio && typeof videoOrAudio.baseUrl === 'string') {
        knownUrls.add(videoOrAudio.baseUrl);
      }
      if ('base_url' in videoOrAudio && typeof videoOrAudio.base_url === 'string') {
        knownUrls.add(videoOrAudio.base_url);
      }
      if ('backupUrl' in videoOrAudio && Array.isArray(videoOrAudio.backupUrl)) {
        videoOrAudio.backupUrl.forEach((url: string) => knownUrls.add(url));
      }
      if ('backup_url' in videoOrAudio && Array.isArray(videoOrAudio.backup_url)) {
        videoOrAudio.backup_url.forEach((url: string) => knownUrls.add(url));
      }

      // After collecting all known URLs, we can now process them
      const mirror_urls = new Set<string>();
      const bcache_urls = new Set<string>();

      const mcdn_tf_urls = new Set<string>();
      const mcdn_upgcxcode_urls = new Set<string>();
      const szbdyd_urls = new Set<string>();

      for (const urlStr of knownUrls) {
        try {
          if (urlStr.includes('/upgcxcode/')) {
            if (mirrorRegex.test(urlStr)) {
              const url = new URL(urlStr);

              // Now we know this url is both upgcxcode type url and mirror type url
              // Since all upgcxcode urls are interchangeable, we can collect its host
              if (
                // It is possible for a mirror type url to also be a p2p cdn:
                //
                // upos-sz-mirrorcoso1.bilivideo.com os=mcdn
                // upos-*-302.bilivideo.com (HTTP 302 p2p cdn)
                url.searchParams.get('os') !== 'mcdn'
                && !isP2PCDNDomain(url.hostname)
              ) {
                mirror_type_upgcxcode_hosts.add(url.hostname);

                // Now we know this url is mirror type url and not p2p cdn
                // let's ensure it is HTTPS and add to mirror urls
                url.protocol = 'https:';
                url.port = '443';

                mirror_urls.add(url.href);
              } else {
                // Now we know this url is mirror type url, upgcxcode url, and p2p cdn url
                url.protocol = 'https:';
                url.port = '443';

                // since we will replace its hostname anyway, the original hostname
                // does not matter, we use a fixed dummy hostname here, and better
                // reduce duplicates in the Set<string>.
                url.hostname = MCDN_UPGCXCODE_URL_HOSTNAME_TO_BE_REPLACED;

                mcdn_upgcxcode_urls.add(url.href);
              }
              continue;
            }

            const url = new URL(urlStr);

            // Now we know this is upgcxcode type url, but not mirror type url:
            if (isP2PCDNDomain(url.hostname)) {
              // *.mcdn.bilivideo.* (mcdn type url p2p cdn)
              // upos-\w*-302.* (HTTP 302 p2p cdn)

              url.protocol = 'https:';
              url.port = '443';

              // since we will replace its hostname anyway, the original hostname
              // does not matter, we use a fixed dummy hostname here, and better
              // reduce duplicates in the Set<string>.
              url.hostname = MCDN_UPGCXCODE_URL_HOSTNAME_TO_BE_REPLACED;

              mcdn_upgcxcode_urls.add(url.href);
            } else {
              // bcache type url (self hosted PoP):
              // cn-sccd-cu-01-01.bilivideo.com
              // (more details in https://rec.danmuji.org/dev/cdn-info/ )

              // we can collect its host for later replacement
              bcache_type_upgcxcode_hosts.add(url.hostname);

              bcache_urls.add(urlStr);
            }
            continue;
          }

          if (mCdnTfRegex.test(urlStr)) {
            // This is mcdn type url, a.k.a. pure IP cdn url or mcdn.bilivideo.*
            mcdn_tf_urls.add(urlStr);
            continue;
          }

          // szbdyd.com appears to be deprecated, but we still handle it just in case
          if (urlStr.includes('szbdyd.com')) {
            const url = new URL(urlStr);

            url.protocol = 'https:';

            // szbdyd hostname can be replaced with the value of xy_usource query param
            // and if xy_usource is missing, we can replace to upgcxcode host
            url.hostname = url.searchParams.get('xy_usource') ?? MCDN_UPGCXCODE_URL_HOSTNAME_TO_BE_REPLACED;
            url.port = '443';

            szbdyd_urls.add(url.href);
            continue;
          }

          logger.error(`Unrecognized CDN URL pattern: ${urlStr}`);
        } catch {
          logger.debug('Failed to process CDN URL, skipping.', { url: urlStr });
        }
      }

      let replacementType: string;
      let getReplacementUrl: (url: string | URL) => string;
      let getFailoverUrl: ((url: string | URL, excludeHosts: ReadonlySet<string>) => string | null) | undefined;

      switch (true) {
        // We always prefer mirror type urls when possible, so as long as we have some,
        // we always pick one from them
        case (mirror_urls.size > 0): {
          logger.info('Found ' + mirror_urls.size + ' mirror type CDN URLs, future replacement will be chosen from these URLs.', { mirror_urls });

          replacementType = 'mirror';

          const mirrorUrlsArray = Array.from(mirror_urls);
          getReplacementUrl = url => selectMirrorCandidate(mirrorUrlsArray, getFileKey(url)) ?? mirrorUrlsArray[0];
          getFailoverUrl = (url, excludeHosts) => selectMirrorCandidate(mirrorUrlsArray, getFileKey(url), excludeHosts);
          break;
        }
        // bcache urls are not as good as mirror urls, but still better than p2p cdn,
        // we pick one from them when no mirror urls are available
        case (bcache_urls.size > 0): {
          logger.info('Found ' + bcache_urls.size + ' bcache type CDN URLs, future replacement will be chosen from these URLs.', { bcache_urls });

          replacementType = 'bcache';

          const bcacheUrlsArray = Array.from(bcache_urls);
          getReplacementUrl = url => selectBcacheCandidate(bcacheUrlsArray, getFileKey(url)) ?? bcacheUrlsArray[0];
          getFailoverUrl = (url, excludeHosts) => selectBcacheCandidate(bcacheUrlsArray, getFileKey(url), excludeHosts);
          break;
        }
        // Next we try HTTP 302/MCDN upgcxcode urls, since we can replace their
        // hosts w/ bcache/mirror type upgcxcode hosts, it is not that bad
        case (mcdn_upgcxcode_urls.size > 0): {
          logger.info('Found ' + mcdn_upgcxcode_urls.size + ' mcdn upgcxcode type CDN URLs, future replacement will be chosen from these URLs with host replaced.', { mcdn_upgcxcode_urls });

          replacementType = 'mcdn upgcxcode -> host replacement';

          const mcdnUpgcxcodeUrlsArray = Array.from(mcdn_upgcxcode_urls);

          getReplacementUrl = (url) => {
            const picked = mcdnUpgcxcodeUrlsArray.length === 1 ? mcdnUpgcxcodeUrlsArray[0] : pickOne(mcdnUpgcxcodeUrlsArray);
            const replaced = replaceUpgcxcodeHost(picked, getFileKey(url));
            if (replaced !== null) return replaced;
            const fallback = new URL(picked);
            fallback.hostname = FALLBACK_CDN_HOST;
            return fallback.href;
          };
          getFailoverUrl = (url, excludeHosts) => {
            const picked = mcdnUpgcxcodeUrlsArray.length === 1 ? mcdnUpgcxcodeUrlsArray[0] : pickOne(mcdnUpgcxcodeUrlsArray);
            return replaceUpgcxcodeHost(picked, getFileKey(url), excludeHosts);
          };
          break;
        }
        // Next we try szbdyd.com urls with either xy_usource or upgcxcode host replacement
        case (szbdyd_urls.size > 0): {
          logger.info('Found ' + szbdyd_urls.size + ' szbdyd.com type CDN URLs, future replacement will be chosen from these URLs with xy_usource or upgcxcode host replacement.', { szbdyd_urls });

          replacementType = 'szbdyd.com -> xy_usource or upgcxcode host replacement';

          const xyusourceUrlsArray = Array.from(szbdyd_urls);

          const resolveSzbdyd = (incoming: string | URL, excludeHosts?: ReadonlySet<string>): string | null => {
            const fileKey = getFileKey(incoming);
            const now = performance.now();
            const picked = pickOne(xyusourceUrlsArray);
            const url = new URL(picked);
            if (url.hostname === MCDN_UPGCXCODE_URL_HOSTNAME_TO_BE_REPLACED) {
              return replaceUpgcxcodeHost(url, fileKey, excludeHosts);
            }
            if (!isCandidateBlocked(url.href, fileKey, now, excludeHosts)) {
              return url.href;
            }
            const healthy = xyusourceUrlsArray.filter(c => !c.includes(MCDN_UPGCXCODE_URL_HOSTNAME_TO_BE_REPLACED) && !isCandidateBlocked(c, fileKey, now, excludeHosts));
            if (healthy.length > 0) {
              return pickOne(healthy);
            }
            const replaced = replaceUpgcxcodeHost(url, fileKey, excludeHosts);
            if (replaced !== null) {
              return replaced;
            }
            return excludeHosts ? null : url.href;
          };

          getReplacementUrl = url => resolveSzbdyd(url) ?? xyusourceUrlsArray[0];
          getFailoverUrl = (url, excludeHosts) => resolveSzbdyd(url, excludeHosts);
          break;
        }
        // We are left with pure IP cdn urls, or mcdn.bilivideo.* urls that are not
        // upgcxcode type, we can return proxy-wrapped mcdn tf url
        case (mcdn_tf_urls.size > 0): {
          logger.info('Found ' + mcdn_tf_urls.size + ' mcdn tf type CDN URLs, future replacement will be proxy-wrapped.', { mcdn_tf_urls });

          replacementType = 'mcdn tf -> proxy-wrapped';

          const mcdnTfUrlsArray = Array.from(mcdn_tf_urls);

          getReplacementUrl = () => {
            const proxyUrl = new URL(`https://${PROXY_TF}`);
            proxyUrl.searchParams.set('url', pickOne(mcdnTfUrlsArray));
            return proxyUrl.href;
          };
          getFailoverUrl = (_url, excludeHosts) => {
            if (excludeHosts.has(PROXY_TF) || isCoolingDown(PROXY_TF, performance.now())) {
              return null;
            }
            const proxyUrl = new URL(`https://${PROXY_TF}`);
            proxyUrl.searchParams.set('url', pickOne(mcdnTfUrlsArray));
            return proxyUrl.href;
          };
          break;
        }
        default: {
          logger.error('Failed to get replacement CDN URL', { knownUrls });

          replacementType = 'none';

          getReplacementUrl = (url: string | URL) => basicP2PReplacement(parseCdnUrl(url), 'getReplacementCdnUrl fallback');
          getFailoverUrl = (url, excludeHosts) => {
            try {
              const parsed = parseCdnUrl(url);
              return resolveBasicMediaUrl(parsed, parsed.pathname + parsed.search, excludeHosts);
            } catch {
              return null;
            }
          };
          break;
        }
      }

      knownUrls.forEach((url) => {
        // 未识别模式的 URL 未经过上面的 new URL 解析：非法输入在此抛错会向上传播，
        // 而 unsafeWindow.__playinfo__ 路径的 saveAndParsePlayerInfo 调用未包 try/catch，
        // 会导致整个 no-p2p 模块初始化中断（后续 hook 注册全部丢失）。跳过即可。
        let urlObj: URL;
        try {
          urlObj = new URL(url);
        } catch {
          logger.debug('Skipping unparseable CDN URL for key registration.', { url });
          return;
        }
        const key = urlObj.pathname + urlObj.search;

        cdnDatas.set(key, {
          replacementType,
          getReplacementUrl,
          getFailoverUrl,
          // Optional meta
          mirror_urls,
          bcache_urls,
          mcdn_upgcxcode_urls,
          szbdyd_urls,
          mcdn_tf_urls
        });
      });

      const probe = hooksRef?.current?.probe;
      if (mirror_urls.size > 0) {
        const input = { hosts: Array.from(mirror_type_upgcxcode_hosts), sampleUrl: Array.from(mirror_urls)[0] };
        if (probe) probe.ensureProbe(input.hosts, input.sampleUrl);
        else pendingProbe = input; // probe 未挂载（扩展首跳）：覆盖式记 pending，回填后 replay
      }
    }
  }

  function replaceUpgcxcodeHost(url: string | URL, fileKey: string | null = null, excludeHosts?: ReadonlySet<string>): string | null {
    const urlObj = typeof url === 'string' ? new URL(url) : new URL(url.href);
    urlObj.protocol = 'https:';
    urlObj.port = '443';
    const now = performance.now();

    const isHostUsable = (host: string) => {
      if (redirectedP2pHosts.has(host) || excludeHosts?.has(host) || isCoolingDown(host, now)) return false;
      const candidate = new URL(urlObj.href);
      candidate.hostname = host;
      return !isExcluded(candidate, fileKey, now);
    };

    if (mirror_type_upgcxcode_hosts.size > 0) {
      const mirrorHosts = Array.from(mirror_type_upgcxcode_hosts).filter(isHostUsable);
      if (mirrorHosts.length > 0) {
        urlObj.hostname = pickOne(mirrorHosts);
        return urlObj.href;
      }
    }
    if (bcache_type_upgcxcode_hosts.size > 0) {
      const bcacheHosts = Array.from(bcache_type_upgcxcode_hosts).filter(isHostUsable);
      if (bcacheHosts.length > 0) {
        urlObj.hostname = pickOne(bcacheHosts);
        return urlObj.href;
      }
    }
    if (isHostUsable(FALLBACK_CDN_HOST)) {
      urlObj.hostname = FALLBACK_CDN_HOST;
      return urlObj.href;
    }
    if (excludeHosts) {
      return null;
    }
    urlObj.hostname = FALLBACK_CDN_HOST;
    return urlObj.href;
  }

  function resolveBasicMediaUrl(url: URL, fileKey: string | null, excludeHosts?: ReadonlySet<string>): string | null {
    const urlStr = url.href;
    const now = performance.now();

    if (urlStr.includes('/upgcxcode/')) {
      // Even if we have not collected any CDN info yet, we can still try our best to avoid P2P CDNs
      if (mirrorRegex.test(urlStr)) {
        // Now we know this url is both upgcxcode type url and mirror type url
        // Since all upgcxcode urls are interchangeable, we can collect its host
        if (
          // It is possible for a mirror type url to also be a p2p cdn:
          //
          // upos-sz-mirrorcoso1.bilivideo.com os=mcdn
          // upos-*-302.bilivideo.com (HTTP 302 p2p cdn)
          url.searchParams.get('os') !== 'mcdn'
          && !isP2PCDNDomain(url.hostname)
        ) {
          if (!excludeHosts) {
            mirror_type_upgcxcode_hosts.add(url.hostname);
          }

          // Now we know this url is mirror type url and not p2p cdn
          // let's ensure it is HTTPS and add to mirror urls
          const normalized = new URL(urlStr);
          normalized.protocol = 'https:';
          normalized.port = '443';

          if (!isCandidateBlocked(normalized.href, fileKey, now, excludeHosts)) {
            return normalized.href;
          }
          const fallback = replaceUpgcxcodeHost(normalized, fileKey, excludeHosts);
          if (fallback !== null) {
            return fallback;
          }
          return excludeHosts ? null : normalized.href;
        }

        // Now we know this url is os=mcdn/http 302 url, let's replace its host
        return replaceUpgcxcodeHost(url, fileKey, excludeHosts);
      }

      // Now we know this is upgcxcode type url, but not mirror type url:
      if (isP2PCDNDomain(url.hostname)) {
        // *.mcdn.bilivideo.* (mcdn type url p2p cdn)
        // upos-\w*-302.* (HTTP 302 p2p cdn)
        return replaceUpgcxcodeHost(url, fileKey, excludeHosts);
      }

      // bcache type url (self hosted PoP):
      // cn-sccd-cu-01-01.bilivideo.com
      // (more details in https://rec.danmuji.org/dev/cdn-info/ )

      // we can collect its host for later replacement
      if (!excludeHosts) {
        bcache_type_upgcxcode_hosts.add(url.hostname);
      }
      if (!isCandidateBlocked(urlStr, fileKey, now, excludeHosts)) {
        return urlStr;
      }
      const fallback = replaceUpgcxcodeHost(url, fileKey, excludeHosts);
      if (fallback !== null) {
        return fallback;
      }
      return excludeHosts ? null : urlStr;
    }

    // szbdyd.com appears to be deprecated, but we still handle it just in case
    if (urlStr.includes('szbdyd.com')) {
      const xy_usource = url.searchParams.get('xy_usource');
      if (xy_usource) {
        const candidate = new URL(urlStr);
        candidate.protocol = 'https:';
        candidate.port = '443';
        candidate.hostname = xy_usource;
        if (!isCandidateBlocked(candidate.href, fileKey, now, excludeHosts)) {
          return candidate.href;
        }
      }

      return replaceUpgcxcodeHost(url, fileKey, excludeHosts);
    }

    if (mCdnTfRegex.test(urlStr)) {
      if (excludeHosts && (excludeHosts.has(PROXY_TF) || isCoolingDown(PROXY_TF, now))) {
        return null;
      }
      const proxyUrl = new URL(`https://${PROXY_TF}`);
      proxyUrl.searchParams.set('url', urlStr);
      return proxyUrl.href;
    }

    return null;
  }

  function basicP2PReplacement(url: URL, meta: string): string {
    const resolved = resolveBasicMediaUrl(url, url.pathname + url.search);
    if (resolved !== null) {
      return resolved;
    }

    logger.error('Basic P2P replacement failed!', { meta, url: url.href });

    return url.href;
  }
}

// 上游此处为模块级懒加载单例 getCDNUtil（依赖全局 logger 单例）；
// core 内 logger 需注入，故由调用方（模块移植）自行 createCDNUtil(logger)。
export type CDNUtilInstance = ReturnType<typeof createCDNUtil>;
