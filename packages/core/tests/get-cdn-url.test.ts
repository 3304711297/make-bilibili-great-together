import { describe, it, expect, vi, afterEach } from 'vitest';
// 以 Step 1 探明的实际导出为准，典型形态：
import { isAkamaiHost, isP2PCDNDomain, isP2PRedirect, createCDNUtil, MediaOutcome } from '../src/utils/get-cdn-url';
import type { CdnUtilHooks } from '../src/utils/get-cdn-url';
import type { MinimalConsole } from '../src/logger';

describe('isP2PCDNDomain', () => {
  it('识别已知 P2P/PCDN 域名', () => {
    expect(isP2PCDNDomain('upos-sz-302ppio.bilivideo.com')).toBe(true);
    expect(isP2PCDNDomain('xy.mcdn.bilivideo.com')).toBe(true);
    expect(isP2PCDNDomain('upos-sz-mirror14b.bilivideo.com')).toBe(true);
    expect(isP2PCDNDomain('xxx.szbdyd.com')).toBe(true);
    expect(isP2PCDNDomain('cdn1.yirujs.com')).toBe(true);
    expect(isP2PCDNDomain('node.mountaintoys.cn')).toBe(true);
    expect(isP2PCDNDomain('node.bvmlt.top')).toBe(true);
  });
  it('正常镜像不是 P2P', () => {
    expect(isP2PCDNDomain('upos-sz-mirrorali.bilivideo.com')).toBe(false);
    expect(isP2PCDNDomain('upos-sz-mirror08c.bilivideo.com')).toBe(false);
  });
});

describe('isP2PRedirect', () => {
  it('未重定向返回 false', () => {
    expect(isP2PRedirect({ redirected: false, url: 'https://cdn1.yirujs.com/video.m4s' })).toBe(false);
  });
  it('重定向到已知 P2P/PCDN 域名返回 true', () => {
    expect(isP2PRedirect({ redirected: true, url: 'https://cdn1.yirujs.com/video.m4s' })).toBe(true);
    expect(isP2PRedirect({ redirected: true, url: 'https://xy.mcdn.bilivideo.com/video.m4s' })).toBe(true);
  });
  it('重定向到正常镜像返回 false', () => {
    expect(isP2PRedirect({ redirected: true, url: 'https://upos-sz-mirrorali.bilivideo.com/video.m4s' })).toBe(false);
  });
  it('非法 URL 返回 false', () => {
    expect(isP2PRedirect({ redirected: true, url: 'not-a-url' })).toBe(false);
  });
  it('opaqueredirect 或 3xx 状态码返回 true', () => {
    expect(isP2PRedirect({ type: 'opaqueredirect', status: 0, redirected: false, url: '' })).toBe(true);
    for (const status of [301, 302, 303, 307, 308]) {
      expect(isP2PRedirect({ status, redirected: false, url: 'https://upos-sz-mirrorali.bilivideo.com/video.m4s' })).toBe(true);
    }
    expect(isP2PRedirect({ status: 200, redirected: false, url: 'https://upos-sz-mirrorali.bilivideo.com/video.m4s' })).toBe(false);
  });
});

describe('isAkamaiHost', () => {
  it('识别 Akamai 域名与非 Akamai 域名', () => {
    expect(isAkamaiHost('upos-hz-mirrorakam.akamaized.net')).toBe(true);
    expect(isAkamaiHost('upos-sz-mirrorali.bilivideo.com')).toBe(false);
  });
});

describe('mirrorRegex 连字符宿主兼容', () => {
  it('包含连字符的 mirror 宿主也能被识别为镜像候选', () => {
    const util = createCDNUtil(logger2());
    util.saveAndParsePlayerInfo({
      data: {
        dash: {
          video: [{
            baseUrl: 'https://xy.mcdn.bilivideo.com/upgcxcode/9/9/x/x.m4s?os=mcdn&trid=1',
            backupUrl: ['https://upos-sz-mirrorcos-01.bilivideo.com/upgcxcode/9/9/x/x.m4s?os=upos&trid=1']
          }],
          audio: []
        }
      }
    }, 't');
    const out = util.getReplacementCdnUrl('https://xy.mcdn.bilivideo.com/upgcxcode/9/9/x/x.m4s?os=mcdn&trid=1', 't');
    expect(out).toBe('https://upos-sz-mirrorcos-01.bilivideo.com/upgcxcode/9/9/x/x.m4s?os=upos&trid=1');
  });
});

describe('cdnUtil probe 选优接线', () => {
  it('探测缓存有效时镜像替换固定到最优宿主；无 probe 时保持随机', () => {
    const _sampleUrl = 'https://upos-sz-mirrortest01.bilivideo.com/upgcxcode/9/9/x/x.m4s?os=upos&trid=1&upsig=s&uparams=e,os';
    const makePlayinfo = (hosts: string[]) => ({
      data: {
        dash: {
          video: hosts.map(h => ({ baseUrl: `https://${h}/upgcxcode/9/9/x/x.m4s?os=upos&trid=1&upsig=s&uparams=e,os` })),
          audio: []
        }
      }
    });
    const util = createCDNUtil(logger2());
    util.saveAndParsePlayerInfo(makePlayinfo(['upos-sz-mirrortest01.bilivideo.com', 'upos-sz-mirrortest02.bilivideo.com']), 't1');
    const url = 'https://upos-sz-mirrortest01.bilivideo.com/upgcxcode/9/9/x/x.m4s?os=upos&trid=1&upsig=s&uparams=e,os';
    // 无 probe：返回值仍是镜像形态（随机宿主在候选集内）
    const out1 = util.getReplacementCdnUrl(url, 't');
    expect(out1).toMatch(/upgcxcode\/9\/9\/x\/x\.m4s/);
    expect(out1.startsWith('https://upos-sz-mirrortest0')).toBe(true);

    // 有 probe（缓存有效）：固定最优宿主
    const probe = {
      ensureProbe: () => {},
      getBestHost: () => ({ host: 'upos-sz-mirrortest02.bilivideo.com', expiresAt: Date.now() + 300_000 }),
      getStatus: () => null,
      destroy: () => {}
    };
    const util2 = createCDNUtil(logger2(), { current: { probe } });
    util2.saveAndParsePlayerInfo(makePlayinfo(['upos-sz-mirrortest01.bilivideo.com', 'upos-sz-mirrortest02.bilivideo.com']), 't2');
    expect(util2.getReplacementCdnUrl(url, 't')).toContain('upos-sz-mirrortest02.bilivideo.com');
  });
});

describe('pendingProbe 首载补探（Plan 5 冻结#1）', () => {
  const makePlayinfo = (hosts: string[]) => ({
    data: { dash: { video: hosts.map(h => ({ baseUrl: `https://${h}/upgcxcode/9/9/x/x.m4s?os=upos&trid=1` })), audio: [] } }
  });
  const URL_A = 'https://upos-sz-mirrortest01.bilivideo.com/upgcxcode/9/9/x/x.m4s?os=upos&trid=1';

  it('probe 缺失时 parse 记 pending；回放触发 ensureProbe；重复回放幂等', () => {
    const calls: { hosts: string[]; sample: string }[] = [];
    const probe = { ensureProbe: (hosts: string[], sample: string) => calls.push({ hosts, sample }), getBestHost: () => null, getStatus: () => null, destroy: () => {} };
    const hooksRef: { current?: CdnUtilHooks } = {};
    const util = createCDNUtil(logger2(), hooksRef);
    util.saveAndParsePlayerInfo(makePlayinfo(['upos-sz-mirrortest01.bilivideo.com']), 't1'); // probe 缺失 → pending
    util.replayPendingProbe(); // probe 仍缺失 → no-op
    expect(calls).toHaveLength(0);
    hooksRef.current = { ...hooksRef.current, probe };
    util.replayPendingProbe();
    expect(calls).toHaveLength(1);
    expect(calls[0].sample).toBe(URL_A);
    util.replayPendingProbe(); // 幂等：pending 已清
    expect(calls).toHaveLength(1);
  });

  it('多次 playinfo 只保留最新 pending（覆盖式）', () => {
    const calls: string[] = [];
    const probe = { ensureProbe: (_h: string[], sample: string) => calls.push(sample), getBestHost: () => null, getStatus: () => null, destroy: () => {} };
    const hooksRef: { current?: CdnUtilHooks } = {};
    const util = createCDNUtil(logger2(), hooksRef);
    util.saveAndParsePlayerInfo(makePlayinfo(['upos-sz-mirrortest01.bilivideo.com']), 't1');
    util.saveAndParsePlayerInfo(makePlayinfo(['upos-sz-mirrortest02.bilivideo.com']), 't2');
    hooksRef.current = { ...hooksRef.current, probe };
    util.replayPendingProbe();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe('https://upos-sz-mirrortest02.bilivideo.com/upgcxcode/9/9/x/x.m4s?os=upos&trid=1');
  });

  it('selectMirrorUrl：候选副本构造，incoming http/https 输出恒 https', () => {
    const probe = { ensureProbe: () => {}, getBestHost: () => ({ host: 'upos-sz-mirrortest02.bilivideo.com', expiresAt: Date.now() + 300_000 }), getStatus: () => null, destroy: () => {} };
    const util = createCDNUtil(logger2(), { current: { probe } });
    util.saveAndParsePlayerInfo(makePlayinfo(['upos-sz-mirrortest01.bilivideo.com', 'upos-sz-mirrortest02.bilivideo.com']), 't');
    const httpIncoming = 'http://upos-sz-mirrortest01.bilivideo.com/upgcxcode/9/9/x/x.m4s?os=upos&trid=1';
    const httpsIncoming = 'https://upos-sz-mirrortest01.bilivideo.com/upgcxcode/9/9/x/x.m4s?os=upos&trid=1';
    for (const incoming of [httpIncoming, httpsIncoming]) {
      const out = util.getReplacementCdnUrl(incoming, 't');
      expect(out.startsWith('https://upos-sz-mirrortest02.bilivideo.com/upgcxcode/')).toBe(true);
      expect(out.endsWith('/upgcxcode/9/9/x/x.m4s?os=upos&trid=1')).toBe(true);
    }
  });

  it('selectMirrorUrl：单条目多候选（baseUrl+backup_url）时 http incoming 输出恒 https（候选副本化路径）', () => {
    const probe = { ensureProbe: () => {}, getBestHost: () => ({ host: 'upos-sz-mirrortest02.bilivideo.com', expiresAt: Date.now() + 300_000 }), getStatus: () => null, destroy: () => {} };
    const util = createCDNUtil(logger2(), { current: { probe } });
    util.saveAndParsePlayerInfo({
      data: { dash: { video: [{
        baseUrl: 'https://upos-sz-mirrortest01.bilivideo.com/upgcxcode/9/9/x/x.m4s?os=upos&trid=1',
        backup_url: ['https://upos-sz-mirrortest02.bilivideo.com/upgcxcode/9/9/x/x.m4s?os=upos&trid=1']
      }], audio: [] } }
    }, 't');
    const httpIncoming = 'http://upos-sz-mirrortest01.bilivideo.com/upgcxcode/9/9/x/x.m4s?os=upos&trid=1';
    const out = util.getReplacementCdnUrl(httpIncoming, 't');
    expect(out.startsWith('https://upos-sz-mirrortest02.bilivideo.com/upgcxcode/')).toBe(true);
    expect(out.endsWith('/upgcxcode/9/9/x/x.m4s?os=upos&trid=1')).toBe(true);
  });

  it('markRedirectedHost：被标记为 P2P 重定向的宿主不再被选中（含 probe 最优宿主与候选）', () => {
    const probe = { ensureProbe: () => {}, getBestHost: () => ({ host: 'upos-sz-mirrortest01.bilivideo.com', expiresAt: Date.now() + 300_000 }), getStatus: () => null, destroy: () => {} };
    const util = createCDNUtil(logger2(), { current: { probe } });
    util.saveAndParsePlayerInfo({
      data: { dash: { video: [{
        baseUrl: 'https://upos-sz-mirrortest01.bilivideo.com/upgcxcode/9/9/x/x.m4s?os=upos&trid=1',
        backup_url: ['https://upos-sz-mirrortest02.bilivideo.com/upgcxcode/9/9/x/x.m4s?os=upos&trid=1']
      }], audio: [] } }
    }, 't');
    util.markRedirectedHost('upos-sz-mirrortest01.bilivideo.com');
    const out = util.getReplacementCdnUrl('https://upos-sz-mirrortest01.bilivideo.com/upgcxcode/9/9/x/x.m4s?os=upos&trid=1', 't');
    expect(out).toContain('upos-sz-mirrortest02.bilivideo.com');
  });
});

describe('cdnUtil 宿主冷却与排除模型', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function setupTwoMirrors() {
    const h1 = 'upos-sz-mirrortest01.bilivideo.com';
    const h2 = 'upos-sz-mirrortest02.bilivideo.com';
    const pathA = '/upgcxcode/1/1/a/a.m4s?os=upos&trid=1';
    const pathB = '/upgcxcode/2/2/b/b.m4s?os=upos&trid=2';
    const probe = {
      ensureProbe: () => {},
      getBestHost: () => ({ host: h1, expiresAt: Date.now() + 300_000 }),
      getStatus: () => null,
      destroy: () => {}
    };
    const util = createCDNUtil(logger2(), { current: { probe } });
    util.saveAndParsePlayerInfo({
      data: {
        dash: {
          video: [
            { baseUrl: `https://${h1}${pathA}`, backup_url: [`https://${h2}${pathA}`] },
            { baseUrl: `https://${h1}${pathB}`, backup_url: [`https://${h2}${pathB}`] }
          ],
          audio: []
        }
      }
    }, 't');
    return { util, h1, h2, pathA, pathB };
  }

  it('Throttled (503) 触发冷却并绕开 probe 最优宿主，过期后恢复', () => {
    let now = 10_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const { util, h1, h2, pathA } = setupTwoMirrors();
    const url1 = `https://${h1}${pathA}`;
    util.recordOutcome({ hostname: h1, href: url1 }, pathA, MediaOutcome.Throttled, now);
    expect(util.isCoolingDown(h1, now)).toBe(true);
    expect(util.getReplacementCdnUrl(url1, 't')).toContain(h2);

    now += 2_001;
    expect(util.isCoolingDown(h1, now)).toBe(false);
    expect(util.getReplacementCdnUrl(url1, 't')).toContain(h1);
  });

  it('Refused (403) 仅排除当前签名地址 60s，Missing (404) 仅排除当前 fileKey', () => {
    let now = 10_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const { util, h1, h2, pathA, pathB } = setupTwoMirrors();
    const urlA = `https://${h1}${pathA}`;
    const urlB = `https://${h1}${pathB}`;

    util.recordOutcome({ hostname: h1, href: urlA }, pathA, MediaOutcome.Refused, now);
    expect(util.getReplacementCdnUrl(urlA, 't')).toContain(h2);
    expect(util.getReplacementCdnUrl(urlB, 't')).toContain(h1);

    now += 60_001;
    expect(util.getReplacementCdnUrl(urlA, 't')).toContain(h1);

    util.recordOutcome({ hostname: h1, href: urlA }, pathA, MediaOutcome.Missing, now);
    expect(util.getReplacementCdnUrl(urlA, 't')).toContain(h2);
    expect(util.getReplacementCdnUrl(urlB, 't')).toContain(h1);
  });

  it('NETWORK_DOWN_MS 守卫：静默 >3s 的连接失败暂不冷却，noteBytes 后重放即生效', () => {
    let now = 10_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const { util, h1, pathA } = setupTwoMirrors();
    const urlA = `https://${h1}${pathA}`;

    util.beginFlight(now);
    now += 3_500;
    util.recordOutcome({ hostname: h1, href: urlA }, pathA, MediaOutcome.Network, now);
    expect(util.isCoolingDown(h1, now)).toBe(false);

    util.noteBytes(now);
    util.recordOutcome({ hostname: h1, href: urlA }, pathA, MediaOutcome.Network, now);
    expect(util.isCoolingDown(h1, now)).toBe(true);
    util.endFlight();
  });

  it('单候选镜像在冷却时可回退至其他已收集的 mirror_type_upgcxcode_hosts；非媒体 URL 返回 null', () => {
    let now = 10_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const h1 = 'upos-sz-mirrortest01.bilivideo.com';
    const h2 = 'upos-sz-mirrortest02.bilivideo.com';
    const path1 = '/upgcxcode/1/1/s/s.m4s?os=upos&trid=1';
    const path2 = '/upgcxcode/2/2/o/o.m4s?os=upos&trid=2';
    const util = createCDNUtil(logger2());
    util.saveAndParsePlayerInfo({
      data: {
        dash: {
          video: [
            { baseUrl: `https://${h1}${path1}` },
            { baseUrl: `https://${h2}${path2}` }
          ],
          audio: []
        }
      }
    }, 't');
    util.recordOutcome({ hostname: h1, href: `https://${h1}${path1}` }, path1, MediaOutcome.ServerError, now);
    expect(util.resolveMediaUrl(`https://${h1}${path1}`, 'fetch')?.url).toContain(h2);
    expect(util.resolveMediaUrl('https://d1--cn-gotcha204.bilivideo.com/live-bvc/123/live_1_2.m3u8', 'fetch')).toBeNull();
  });
});

function logger2(): MinimalConsole {
  // 测试桩 logger：补 MinimalConsole 全量成员（含 group*），无需 any 断言
  return {
    log() {}, warn() {}, error() {}, info() {}, debug() {}, trace() {},
    group() {}, groupCollapsed() {}, groupEnd() {}
  };
}
