// aibox-relay — 官方聚合解析中继 Worker（aibox 主线 + 789 / wsyzy 备线）
// 作者 Roman / v1.1.0 / 2026-12-20（v1.0.0 2026-12-19）
//
// 用途：三宿主官方聚合插件调用本中继拿明文直链/改写后清单。
// 播放线序：aibox（SoPlayer 官方页解析）→ 789（官方页解析备线）→
// wsyzy 资源库（片名匹配兜底）；芒果 aibox 切片代理已禁用，
// 直接走 789 → wsyzy。逐线失败降级，全挂回 502 all_lines_failed
// 带 attempts 逐线明细，不吞错。via 参数指定起始线（手动切线），
// 失败仍向后降级。title/ep/epname 供 wsyzy 片名匹配。
// 清单改写（异域广告段剔除、绝对化）与 KV 缓存复用 v1.0.0 机制；
// 备线清单缓存 TTL 1h、wsyzy 回 master 直链现取切片签名；
// resolve 结果 KV 缓存（30min，wsyzy 6h）加速重试/预加载。
//
// 接口契约见同目录 RELAY-NOTES.md。失败一律 JSON {ok:false,error:{code,message}}
// + 非 2xx，不吞错。

const ENTRY_ORIGIN = 'https://aibox.eu.org';
const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const PREFIX_TTL_MS = 10 * 60 * 1000;
const PLAYLIST_TTL_SECONDS = 6 * 60 * 60;
const UPSTREAM_TIMEOUT_MS = 45000;
const PLAYLIST_TIMEOUT_MS = 20000;
const BACKUP_PLAYLIST_TTL_SECONDS = 60 * 60;
const RESULT_TTL_SECONDS = 30 * 60;
const WSYZY_RESULT_TTL_SECONDS = 6 * 60 * 60;
const BACKUP_TIMEOUT_MS = 20000;
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const LINE_LABELS = {
  aibox: '官方线',
  '789': '789备线',
  wsyzy: '云库备线',
};

// 前缀内存缓存（单 isolate 内；轮换时靠失败刷新兜底）
let prefixCache = null;

// 改写后清单内存缓存 token -> { text, expiresAt }
const playlistMemory = new Map();

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    },
  });
}

function errorResponse(status, code, message, extra) {
  const body = {
    ok: false,
    error: {
      code: code,
      message: message,
    },
  };
  if (extra) {
    Object.assign(body.error, extra);
  }
  return jsonResponse(body, status);
}

function base64UrlEncode(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function base64DecodeToString(value) {
  let normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  while (normalized.length % 4 !== 0) {
    normalized += '=';
  }
  return atob(normalized);
}

// 拉入口页，解析 <meta name="x-r2" content="<base64 前缀>">
async function fetchPrefix() {
  const entryUrl = ENTRY_ORIGIN + '/?url=' + encodeURIComponent('https://v.qq.com/');
  const resp = await fetch(entryUrl, {
    headers: {
      'User-Agent': USER_AGENT,
    },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  if (!resp.ok) {
    throw new Error('entry page http ' + resp.status);
  }
  const html = await resp.text();
  const patterns = [
    /<meta[^>]*name=["']x-r2["'][^>]*content=["']([^"']+)["']/i,
    /<meta[^>]*content=["']([^"']+)["'][^>]*name=["']x-r2["']/i,
  ];
  let encoded = null;
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) {
      encoded = match[1];
      break;
    }
  }
  if (!encoded) {
    throw new Error('x-r2 meta not found on entry page');
  }
  const prefix = base64DecodeToString(encoded.trim()).replace(/\/+$/, '');
  const parsed = new URL(prefix);
  if (parsed.protocol !== 'https:') {
    throw new Error('x-r2 prefix is not https: ' + prefix);
  }
  prefixCache = {
    prefix: prefix,
    fetchedAt: Date.now(),
  };
  return prefix;
}

async function getPrefix(forceRefresh) {
  if (
    !forceRefresh &&
    prefixCache &&
    Date.now() - prefixCache.fetchedAt < PREFIX_TTL_MS
  ) {
    return prefixCache.prefix;
  }
  return fetchPrefix();
}

async function gunzipToText(bytes) {
  try {
    const stream = new Blob([bytes])
      .stream()
      .pipeThrough(new DecompressionStream('gzip'));
    const buffer = await new Response(stream).arrayBuffer();
    return new TextDecoder().decode(buffer);
  } catch (err) {
    return new TextDecoder().decode(bytes);
  }
}

// 一次加密握手调用：生成临时 P-256 密钥对，解密上游二进制响应。
// 返回 { status, json }；json 为解密后的明文 JSON（成功与失败同加密）。
async function callSoPlayerOnce(prefix, path, init) {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );
  const rawPublic = new Uint8Array(
    await crypto.subtle.exportKey('raw', keyPair.publicKey)
  );
  const headers = Object.assign({}, init.headers || {}, {
    Accept: 'application/vnd.soplayer.v1;key=' + base64UrlEncode(rawPublic),
    Origin: ENTRY_ORIGIN,
    Referer: ENTRY_ORIGIN + '/',
    'User-Agent': USER_AGENT,
  });
  const resp = await fetch(prefix + path, {
    method: init.method || 'GET',
    headers: headers,
    body: init.body,
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  const buffer = new Uint8Array(await resp.arrayBuffer());
  const contentType = resp.headers.get('content-type') || '';
  if (!contentType.includes('soplayer')) {
    const snippet = new TextDecoder().decode(buffer.slice(0, 300));
    const err = new Error(
      'upstream non-soplayer response http ' + resp.status + ': ' + snippet
    );
    err.upstreamStatus = resp.status;
    throw err;
  }
  if (buffer.length < 79) {
    throw new Error('upstream encrypted body too short: ' + buffer.length);
  }
  const serverPublic = await crypto.subtle.importKey(
    'raw',
    buffer.slice(1, 66),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const sharedBits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: serverPublic },
    keyPair.privateKey,
    256
  );
  const hkdfKey = await crypto.subtle.importKey(
    'raw',
    sharedBits,
    'HKDF',
    false,
    ['deriveKey']
  );
  const aesKey = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(0),
      info: new TextEncoder().encode('SoPlayer response v1'),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  const plain = new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: buffer.slice(66, 78),
        additionalData: buffer.slice(0, 78),
      },
      aesKey,
      buffer.slice(78)
    )
  );
  const text = await gunzipToText(plain);
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new Error('upstream plaintext is not json: ' + text.slice(0, 200));
  }
  return {
    status: resp.status,
    json: json,
  };
}

// 前缀可能轮换：403/404/406 或非加密响应时强制刷新前缀重试一次。
async function callSoPlayer(path, init) {
  const prefix = await getPrefix(false);
  try {
    const result = await callSoPlayerOnce(prefix, path, init);
    if ([403, 404, 406].includes(result.status)) {
      const fresh = await getPrefix(true);
      if (fresh !== prefix) {
        return await callSoPlayerOnce(fresh, path, init);
      }
    }
    return result;
  } catch (err) {
    const fresh = await getPrefix(true);
    if (fresh === prefix) {
      throw err;
    }
    return callSoPlayerOnce(fresh, path, init);
  }
}

function registrableDomain(host) {
  const parts = host.split('.');
  if (parts.length <= 2) {
    return host;
  }
  return parts.slice(-2).join('.');
}

// 改写媒体清单：
// 1. 切片 URI 绝对化；EXT-X-KEY / EXT-X-MAP 的 URI 绝对化。
// 2. 广告剔除（结构性判定）：按切片 URI 的注册域分组统计总时长，
//    时长占比最大的域为主内容域；非主域且总时长 <=180s、占比 <=20%
//    的域判定为异域广告段整组剔除（腾讯/爱奇艺实测广告域 askutrc5ss.com
//    即此形态，discontinuity 分隔）。非主域超过阈值时不剔（防误删
//    多 CDN 正片），stats 里如实记 ad_removed=0。
// 3. discontinuity 处理：剔段后落在清单开头或连续重复的
//    EXT-X-DISCONTINUITY 行删除；保留段之间原有的单条 discontinuity。
// 上游代理域：芒果切片走 svip.tyghyj.com 且疑似绑定解析出口，
// 设备直连 402（DEPLOYMENT_DISABLED）；该域切片改写为中继 /seg 代理。
// 官方 CDN 切片（腾讯 omts、爱奇艺 71edge、优酷 cibntv）保持直连。
function isProxyHost(host) {
  return host === 'tyghyj.com' || host.endsWith('.tyghyj.com');
}

function rewritePlaylist(text, baseUrl, relayOrigin) {
  const lines = text.split(/\r?\n/);
  const entries = [];
  let pendingTags = [];
  let pendingDuration = 0;
  const headerLines = [];
  let seenSegment = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    if (line.startsWith('#')) {
      if (line.startsWith('#EXTINF:')) {
        const durationText = line.slice('#EXTINF:'.length).split(',')[0];
        pendingDuration = parseFloat(durationText) || 0;
        pendingTags.push(line);
      } else if (
        line.startsWith('#EXT-X-DISCONTINUITY') ||
        line.startsWith('#EXT-X-KEY') ||
        line.startsWith('#EXT-X-MAP') ||
        line.startsWith('#EXT-X-BYTERANGE') ||
        line.startsWith('#EXT-X-PROGRAM-DATE-TIME')
      ) {
        pendingTags.push(line);
      } else if (!seenSegment) {
        headerLines.push(line);
      } else if (line.startsWith('#EXT-X-ENDLIST')) {
        pendingTags.push(line);
      } else {
        pendingTags.push(line);
      }
      continue;
    }
    seenSegment = true;
    const absolute = new URL(line, baseUrl).href;
    entries.push({
      tags: pendingTags,
      duration: pendingDuration,
      uri: absolute,
      host: new URL(absolute).host,
    });
    pendingTags = [];
    pendingDuration = 0;
  }
  const tailTags = pendingTags;

  const domainStats = new Map();
  let totalDuration = 0;
  for (const entry of entries) {
    const domain = registrableDomain(entry.host);
    entry.domain = domain;
    totalDuration += entry.duration;
    const stat = domainStats.get(domain) || { duration: 0, count: 0 };
    stat.duration += entry.duration;
    stat.count += 1;
    domainStats.set(domain, stat);
  }
  let mainDomain = null;
  let mainDuration = -1;
  for (const [domain, stat] of domainStats) {
    if (stat.duration > mainDuration) {
      mainDuration = stat.duration;
      mainDomain = domain;
    }
  }
  const adDomains = new Set();
  for (const [domain, stat] of domainStats) {
    if (domain === mainDomain) {
      continue;
    }
    const share = totalDuration > 0 ? stat.duration / totalDuration : 0;
    if (stat.duration <= 180 && share <= 0.2) {
      adDomains.add(domain);
    }
  }

  const kept = [];
  let adSegmentsRemoved = 0;
  let adSecondsRemoved = 0;
  for (const entry of entries) {
    if (adDomains.has(entry.domain)) {
      adSegmentsRemoved += 1;
      adSecondsRemoved += entry.duration;
      continue;
    }
    kept.push(entry);
  }

  function absolutizeTagUri(tag) {
    return tag.replace(/URI="([^"]+)"/, function (whole, uri) {
      if (uri.startsWith('data:')) {
        return whole;
      }
      return 'URI="' + new URL(uri, baseUrl).href + '"';
    });
  }

  const out = [];
  for (const header of headerLines) {
    out.push(absolutizeTagUri(header));
  }
  let discontinuityRemoved = 0;
  let proxiedSegments = 0;
  let firstProxiedUri = null;
  let emittedSegments = 0;
  let lastWasDiscontinuity = false;
  for (const entry of kept) {
    for (const tag of entry.tags) {
      if (tag.startsWith('#EXT-X-DISCONTINUITY')) {
        if (emittedSegments === 0 || lastWasDiscontinuity) {
          discontinuityRemoved += 1;
          continue;
        }
        out.push(tag);
        lastWasDiscontinuity = true;
      } else {
        out.push(absolutizeTagUri(tag));
        lastWasDiscontinuity = false;
      }
    }
    if (isProxyHost(entry.host)) {
      out.push(relayOrigin + '/seg?u=' + encodeURIComponent(entry.uri));
      proxiedSegments += 1;
      if (!firstProxiedUri) {
        firstProxiedUri = entry.uri;
      }
    } else {
      out.push(entry.uri);
    }
    emittedSegments += 1;
    lastWasDiscontinuity = false;
  }
  for (const tag of tailTags) {
    if (tag.startsWith('#EXT-X-DISCONTINUITY')) {
      discontinuityRemoved += 1;
      continue;
    }
    out.push(absolutizeTagUri(tag));
  }
  if (!out.some((line) => line.startsWith('#EXT-X-ENDLIST'))) {
    out.push('#EXT-X-ENDLIST');
  }

  const keptUris = kept.map((entry) => entry.uri);
  let mapUri = null;
  for (const header of headerLines) {
    if (header.startsWith('#EXT-X-MAP')) {
      const mapMatch = header.match(/URI="([^"]+)"/);
      if (mapMatch && !mapMatch[1].startsWith('data:')) {
        mapUri = new URL(mapMatch[1], baseUrl).href;
      }
    }
  }
  return {
    text: out.join('\n') + '\n',
    firstProxiedUri: firstProxiedUri,
    keptUris: keptUris,
    mapUri: mapUri,
    stats: {
      segments_total: entries.length,
      segments_kept: kept.length,
      ad_segments_removed: adSegmentsRemoved,
      ad_seconds_removed: Math.round(adSecondsRemoved * 10) / 10,
      discontinuity_removed: discontinuityRemoved,
      main_domain: mainDomain,
      ad_domains: Array.from(adDomains),
      hosts: Array.from(new Set(entries.map((entry) => entry.host))),
      duration_seconds: Math.round(totalDuration),
      proxied_segments: proxiedSegments,
      playlist_host: new URL(baseUrl).host,
    },
  };
}

async function fetchPlaylistText(url, extraHeaders) {
  const resp = await fetch(url, {
    headers: Object.assign(
      {
        'User-Agent': USER_AGENT,
      },
      extraHeaders || {}
    ),
    signal: AbortSignal.timeout(PLAYLIST_TIMEOUT_MS),
  });
  if (!resp.ok) {
    const err = new Error('playlist fetch http ' + resp.status);
    err.upstreamStatus = resp.status;
    throw err;
  }
  return resp.text();
}

// 若是 master 清单，选 BANDWIDTH 最高 variant 再抓媒体清单（最多两层）。
async function fetchMediaPlaylist(url, extraHeaders) {
  let currentUrl = url;
  for (let depth = 0; depth < 3; depth++) {
    const text = await fetchPlaylistText(currentUrl, extraHeaders);
    if (!text.includes('#EXT-X-STREAM-INF')) {
      return {
        text: text,
        url: currentUrl,
      };
    }
    const lines = text.split(/\r?\n/);
    let best = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line.startsWith('#EXT-X-STREAM-INF')) {
        continue;
      }
      const bandwidthMatch = line.match(/BANDWIDTH=(\d+)/);
      const bandwidth = bandwidthMatch ? parseInt(bandwidthMatch[1], 10) : 0;
      let uri = null;
      for (let j = i + 1; j < lines.length; j++) {
        const candidate = lines[j].trim();
        if (candidate && !candidate.startsWith('#')) {
          uri = candidate;
          break;
        }
      }
      if (uri && (!best || bandwidth > best.bandwidth)) {
        best = {
          bandwidth: bandwidth,
          uri: new URL(uri, currentUrl).href,
        };
      }
    }
    if (!best) {
      throw new Error('master playlist has no variant');
    }
    currentUrl = best.uri;
  }
  throw new Error('playlist nesting too deep');
}

function makeToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

// 三层存储：内存（同 isolate 立即命中）→ Cache API（同 colo）→
// KV PLAYLISTS（全球，TTL 6h，长播重拉的兜底；实测仅内存+Cache 时
// 40 秒后跨 isolate/colo 会 404，故 KV 为准、同步写完才回 resolve）。
async function storePlaylist(token, text, env, ctx, ttlSeconds) {
  const ttl = ttlSeconds || PLAYLIST_TTL_SECONDS;
  const expiresAt = Date.now() + ttl * 1000;
  playlistMemory.set(token, {
    text: text,
    expiresAt: expiresAt,
  });
  if (env && env.PLAYLISTS) {
    await env.PLAYLISTS.put(token, text, {
      expirationTtl: ttl,
    });
  }
  const cacheKey = new Request('https://aibox-relay.cache/pl/' + token);
  const cacheValue = new Response(text, {
    headers: {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Cache-Control': 'public, max-age=' + ttl,
    },
  });
  const putPromise = caches.default.put(cacheKey, cacheValue);
  if (ctx && ctx.waitUntil) {
    ctx.waitUntil(putPromise);
  } else {
    await putPromise;
  }
  return expiresAt;
}

async function loadPlaylist(token, env) {
  const memory = playlistMemory.get(token);
  if (memory && memory.expiresAt > Date.now()) {
    return memory.text;
  }
  if (memory) {
    playlistMemory.delete(token);
  }
  const cacheKey = new Request('https://aibox-relay.cache/pl/' + token);
  const cached = await caches.default.match(cacheKey);
  if (cached) {
    return cached.text();
  }
  if (env && env.PLAYLISTS) {
    const stored = await env.PLAYLISTS.get(token);
    if (stored) {
      return stored;
    }
  }
  return null;
}

function parsePageUrlParam(url) {
  const pageUrl = url.searchParams.get('url');
  if (!pageUrl) {
    return null;
  }
  try {
    const parsed = new URL(pageUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return pageUrl;
  } catch (err) {
    return null;
  }
}

function lineError(code, message, upstreamStatus) {
  const err = new Error(message);
  err.code = code;
  if (upstreamStatus !== undefined && upstreamStatus !== null) {
    err.upstreamStatus = upstreamStatus;
  }
  return err;
}

function detectPlatform(pageUrl) {
  let host = '';
  try {
    host = new URL(pageUrl).host;
  } catch (err) {
    return null;
  }
  if (host === 'v.qq.com' || host.endsWith('.qq.com')) {
    return 'qq';
  }
  if (host.endsWith('iqiyi.com')) {
    return 'iqiyi';
  }
  if (host.endsWith('youku.com')) {
    return 'youku';
  }
  if (host.endsWith('mgtv.com')) {
    return 'mgtv';
  }
  if (host.endsWith('bilibili.com')) {
    return 'bilibili';
  }
  return null;
}

async function probeUriOnce(uri, extraHeaders) {
  try {
    const resp = await fetch(uri, {
      headers: Object.assign(
        {
          'User-Agent': DESKTOP_UA,
          Range: 'bytes=0-1023',
        },
        extraHeaders || {}
      ),
      signal: AbortSignal.timeout(10000),
    });
    await resp.arrayBuffer();
    return resp.status;
  } catch (err) {
    return null;
  }
}

// 5xx/网络瞬时故障重试一次（oxapi 实测偶发 530 后自愈）；
// 404 等确定性失败不重试，直接判线失败降级。
async function probeUri(uri, extraHeaders) {
  const first = await probeUriOnce(uri, extraHeaders);
  if (first === 200 || first === 206) {
    return first;
  }
  if (first !== null && first < 500) {
    return first;
  }
  await new Promise((resolve) => setTimeout(resolve, 800));
  return probeUriOnce(uri, extraHeaders);
}

// 备线探活：首段 + 中段（+ fMP4 init MAP）Range 须 200/206，
// 拦 789 B站/爱奇艺切片 404 形态，不通判该线失败降级。
async function probeSegments(rewritten, extraHeaders) {
  const uris = [];
  if (rewritten.mapUri) {
    uris.push(rewritten.mapUri);
  }
  if (rewritten.keptUris.length) {
    uris.push(rewritten.keptUris[0]);
    const mid = rewritten.keptUris[Math.floor(rewritten.keptUris.length / 2)];
    if (mid !== rewritten.keptUris[0]) {
      uris.push(mid);
    }
  }
  const statuses = await Promise.all(
    uris.map((uri) => probeUri(uri, extraHeaders))
  );
  for (let i = 0; i < uris.length; i++) {
    if (statuses[i] !== 200 && statuses[i] !== 206) {
      throw lineError(
        'segment_unavailable',
        'segment probe http ' + String(statuses[i]) +
          ' host ' + new URL(uris[i]).host,
        statuses[i]
      );
    }
  }
  return uris.length;
}

async function storeRewrittenPlaylist(request, rewritten, env, ctx, ttlSeconds) {
  const token = makeToken();
  const expiresAt = await storePlaylist(
    token,
    rewritten.text,
    env,
    ctx,
    ttlSeconds
  );
  return {
    url: new URL('/pl/' + token + '.m3u8', request.url).href,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

// ---- 主线 aibox（v1.0.0 handleResolve 逻辑，改抛错供降级链）----
async function resolveAibox(request, pageUrl, lineId, env, ctx) {
  let data = null;
  let line = null;
  let media = null;
  let lastPlaylistError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    let upstream;
    try {
      upstream = await callSoPlayer('/public/resolve', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          page_url: pageUrl,
          generation: 1,
          line_id: lineId,
          reason: 'initial',
        }),
      });
    } catch (err) {
      throw lineError('upstream_error', String(err.message || err));
    }
    data = upstream.json || {};
    if (upstream.status !== 200 || data.error || !data.line || !data.line.url) {
      const upstreamError = data.error || {};
      throw lineError(
        upstreamError.code || 'resolve_failed',
        upstreamError.message || 'upstream resolve failed',
        upstream.status
      );
    }
    line = data.line;
    if (line.url_kind !== 'hls') {
      break;
    }
    try {
      media = await fetchMediaPlaylist(line.url);
      break;
    } catch (err) {
      lastPlaylistError = err;
      media = null;
    }
  }
  if (line.url_kind === 'hls' && !media) {
    throw lineError(
      'playlist_fetch_failed',
      String((lastPlaylistError && lastPlaylistError.message) || 'fetch failed'),
      lastPlaylistError && lastPlaylistError.upstreamStatus
    );
  }
  const base = {
    ok: true,
    via: 'aibox',
    line_label: LINE_LABELS.aibox,
    platform: data.platform || null,
    kind: line.url_kind || null,
    line: {
      id: line.id,
      label: line.label,
    },
    line_options: data.line_options || [],
    ad_free: data.ad_free,
    skip_marks: data.skip_marks || null,
    episode_ref: data.episode_ref || null,
    upstream_expires_at: line.expires_at || null,
  };
  if (line.url_kind === 'mp4') {
    base.url = line.url;
    base.expires_at = line.expires_at || null;
    return base;
  }
  if (line.url_kind !== 'hls') {
    throw lineError(
      'unknown_url_kind',
      'unknown url_kind: ' + String(line.url_kind)
    );
  }
  const rewritten = rewritePlaylist(
    media.text,
    media.url,
    new URL(request.url).origin
  );
  if (rewritten.stats.segments_kept === 0) {
    throw lineError('playlist_empty', 'playlist has no segments');
  }
  if (rewritten.firstProxiedUri) {
    const probeStatus = await probeUri(rewritten.firstProxiedUri);
    if (probeStatus !== 200 && probeStatus !== 206) {
      const err = lineError(
        'segment_unavailable',
        'proxied segment probe http ' + String(probeStatus),
        probeStatus
      );
      err.stats = rewritten.stats;
      throw err;
    }
  }
  const stored = await storeRewrittenPlaylist(request, rewritten, env, ctx);
  base.url = stored.url;
  base.expires_at = stored.expiresAt;
  base.stats = rewritten.stats;
  return base;
}

// ---- 备线 789：外壳 iframe → api-api 壳 config → POST api.php →
// AES-CBC-128 固定密钥解密直链（setting.js 实证，探查 lines.md §4）----
async function fetchBackupText(url, headers, init) {
  const resp = await fetch(
    url,
    Object.assign(
      {
        headers: headers,
        signal: AbortSignal.timeout(BACKUP_TIMEOUT_MS),
      },
      init || {}
    )
  );
  const text = await resp.text();
  if (!resp.ok) {
    throw lineError(
      'backup_http_' + resp.status,
      '789 fetch http ' + resp.status + ' ' + new URL(url).host,
      resp.status
    );
  }
  return text;
}

async function decrypt789Url(cipherText) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode('ARTPLAYERliUlanG'),
    { name: 'AES-CBC' },
    false,
    ['decrypt']
  );
  const binary = atob(cipherText.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const plain = await crypto.subtle.decrypt(
    {
      name: 'AES-CBC',
      iv: new TextEncoder().encode('ArtplayerliUlanG'),
    },
    key,
    bytes
  );
  return new TextDecoder().decode(plain).replace(/http:\/\//g, 'https://');
}

async function resolve789(request, pageUrl, env, ctx) {
  // 直连内层壳省一跳（iframe src 形态实证）；域名轮换时回落外壳解析。
  const shellUrl = 'https://jiexi.789jiexi.com/?url=' + pageUrl;
  let innerUrl =
    'https://api-api.789jiexi.net/jiexi.php?url=' + pageUrl;
  let innerHtml = null;
  try {
    innerHtml = await fetchBackupText(innerUrl, {
      'User-Agent': DESKTOP_UA,
      Referer: shellUrl,
      'Accept-Language': 'zh-CN,zh;q=0.9',
    });
    if (!innerHtml.includes('"key"')) {
      innerHtml = null;
    }
  } catch (err) {
    innerHtml = null;
  }
  if (!innerHtml) {
    const shellHtml = await fetchBackupText(shellUrl, {
      'User-Agent': DESKTOP_UA,
      Referer: pageUrl,
      'Accept-Language': 'zh-CN,zh;q=0.9',
    });
    const iframeMatch = shellHtml.match(/<iframe[^>]+src=["']([^"']+)["']/i);
    if (!iframeMatch) {
      throw lineError('backup_shell_changed', '789 shell iframe not found');
    }
    innerUrl = new URL(
      iframeMatch[1].replace(/&amp;/g, '&'),
      shellUrl
    ).href;
    innerHtml = await fetchBackupText(innerUrl, {
      'User-Agent': DESKTOP_UA,
      Referer: shellUrl,
      'Accept-Language': 'zh-CN,zh;q=0.9',
    });
  }
  const config = {};
  for (const field of ['url', 'time', 'key']) {
    const fieldMatch = innerHtml.match(
      new RegExp('"' + field + '"\\s*:\\s*"([^"]*)"')
    );
    if (fieldMatch) {
      config[field] = fieldMatch[1].replace(/\\\//g, '/');
    }
  }
  if (!config.url || !config.time || !config.key) {
    throw lineError('backup_shell_changed', '789 inner config incomplete');
  }
  const innerOrigin = new URL(innerUrl).origin;
  const apiText = await fetchBackupText(
    new URL('api.php', innerUrl).href,
    {
      'User-Agent': DESKTOP_UA,
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      Origin: innerOrigin,
      Referer: innerUrl,
      'X-Requested-With': 'XMLHttpRequest',
    },
    {
      method: 'POST',
      body: new URLSearchParams({
        url: config.url,
        time: config.time,
        key: config.key,
      }).toString(),
    }
  );
  let api = null;
  try {
    api = JSON.parse(apiText);
  } catch (err) {
    throw lineError('backup_bad_json', '789 api response is not json');
  }
  if (String(api.code) !== '200' || !api.url) {
    throw lineError(
      'backup_resolve_failed',
      '789 api code ' + String(api.code) + ' ' + String(api.msg || '')
    );
  }
  let directUrl = '';
  try {
    directUrl = await decrypt789Url(String(api.url));
  } catch (err) {
    throw lineError(
      'backup_decrypt_failed',
      '789 url decrypt failed: ' + String(err.message || err)
    );
  }
  if (!/^https?:\/\//.test(directUrl)) {
    throw lineError('backup_bad_url', '789 decrypted url is not http');
  }
  const base = {
    ok: true,
    via: '789',
    line_label: LINE_LABELS['789'],
    platform: detectPlatform(pageUrl),
    upstream_title: api.title || null,
    upstream_type: api.type || null,
  };
  if (!directUrl.includes('.m3u8')) {
    base.kind = 'mp4';
    base.url = directUrl;
    base.expires_at = null;
    return base;
  }
  base.kind = 'hls';
  const playlistHeaders = {
    'User-Agent': DESKTOP_UA,
    Referer: innerOrigin + '/',
  };
  let media;
  try {
    media = await fetchMediaPlaylist(directUrl, playlistHeaders);
  } catch (err) {
    throw lineError(
      'playlist_fetch_failed',
      '789 ' + String(err.message || err),
      err.upstreamStatus
    );
  }
  const rewritten = rewritePlaylist(
    media.text,
    media.url,
    new URL(request.url).origin
  );
  if (rewritten.stats.segments_kept === 0) {
    throw lineError('playlist_empty', '789 playlist has no segments');
  }
  base.probed_segments = await probeSegments(rewritten, playlistHeaders);
  const stored = await storeRewrittenPlaylist(
    request,
    rewritten,
    env,
    ctx,
    BACKUP_PLAYLIST_TTL_SECONDS
  );
  base.url = stored.url;
  base.expires_at = stored.expiresAt;
  base.stats = rewritten.stats;
  return base;
}

// ---- 兜底线 wsyzy 资源库：suggest(limit=100) → 精确同名 →
// 批量 detail 消歧 → 按集号取 master 直链（探查 wsyzy.md）----
function normalizeTitle(value) {
  return String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\s　·・:：\-—_]/g, '')
    .trim()
    .toLowerCase();
}

function titleCandidates(title) {
  const raw = String(title || '').trim();
  const out = [];
  const push = (value) => {
    const normalized = normalizeTitle(value);
    if (normalized && !out.includes(normalized)) {
      out.push(normalized);
    }
  };
  const chineseDigits = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
  const seasonMatch = raw.match(/第([一二三四五六七八九十\d]+)季/);
  let season = null;
  if (seasonMatch) {
    season = /^\d+$/.test(seasonMatch[1])
      ? parseInt(seasonMatch[1], 10)
      : chineseDigits.indexOf(seasonMatch[1]);
    if (!season || season < 1) {
      season = null;
    }
  }
  const base = raw
    .replace(/第[一二三四五六七八九十\d]+季.*$/, '')
    .replace(/\s*season\s*\d+.*$/i, '')
    .trim();
  push(raw);
  if (season !== null && base) {
    // 季号明确：只认同季形态（中/阿数字互换），不认裸名防串季
    if (chineseDigits[season]) {
      push(base + '第' + chineseDigits[season] + '季');
    }
    push(base + '第' + season + '季');
    if (season === 1) {
      push(base);
    }
  } else if (base) {
    // 无季号：裸名优先，资源库「第一季」后缀形兜底（如庆余年）
    push(base);
    push(base + '第一季');
    push(base + '第1季');
  }
  push(raw.replace(/[（(].*?[）)]\s*$/, ''));
  return out;
}

function parseEpisodeNumber(epName, epIndex) {
  const name = String(epName || '');
  const match =
    name.match(/第\s*(\d+)\s*[集期话回]/) ||
    name.match(/^\s*(\d+)\s*$/) ||
    name.match(/(\d+)\s*[集期]\s*[上下中]?/);
  if (match) {
    return parseInt(match[1], 10);
  }
  const index = parseInt(epIndex, 10);
  return index && index > 0 ? index : null;
}

function parseWsyzyEpisodes(playUrl) {
  const lines = String(playUrl || '').split('$$$');
  let best = [];
  for (const line of lines) {
    const episodes = [];
    for (const part of line.split('#')) {
      const splitAt = part.indexOf('$');
      if (splitAt < 0) {
        continue;
      }
      const name = part.slice(0, splitAt).trim();
      const uri = part.slice(splitAt + 1).trim();
      if (name && /^https?:\/\//.test(uri)) {
        episodes.push({ name: name, url: uri });
      }
    }
    if (episodes.length > best.length) {
      best = episodes;
    }
  }
  return best;
}

async function fetchBackupJson(url) {
  const text = await fetchBackupText(url, {
    'User-Agent': DESKTOP_UA,
    Accept: 'application/json,text/plain,*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  });
  try {
    return JSON.parse(text);
  } catch (err) {
    throw lineError(
      'backup_bad_json',
      'wsyzy response is not json: ' + new URL(url).host
    );
  }
}

async function resolveWsyzy(pageUrl, title, epIndex, epName) {
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) {
    throw lineError('missing_title', 'wsyzy line needs title parameter');
  }
  const candidates = titleCandidates(cleanTitle);
  const searchTitle = cleanTitle
    .replace(/第[一二三四五六七八九十\d]+季.*$/, '')
    .trim();
  const suggest = await fetchBackupJson(
    'https://wsyzy.cc/index.php/ajax/suggest?mid=1&limit=100&wd=' +
      encodeURIComponent(searchTitle || cleanTitle)
  );
  const rows = Array.isArray(suggest.list) ? suggest.list : [];
  const exact = rows.filter((row) =>
    candidates.includes(normalizeTitle(row && row.name))
  );
  if (!exact.length) {
    throw lineError(
      'title_not_found',
      'wsyzy no exact title match for ' + cleanTitle +
        ' (suggest total ' + String(suggest.total || rows.length) + ')'
    );
  }
  const ids = exact.slice(0, 20).map((row) => row.id);
  const detail = await fetchBackupJson(
    'https://api.wsyzy.net/api.php/provide/vod/?ac=detail&ids=' +
      ids.join(',')
  );
  const items = Array.isArray(detail.list) ? detail.list : [];
  if (!items.length) {
    throw lineError('title_not_found', 'wsyzy detail empty for ' + cleanTitle);
  }
  const wantedNumber = parseEpisodeNumber(epName, epIndex);
  const partMark = /[上下中]\s*$/.test(String(epName || '').trim())
    ? String(epName).trim().slice(-1)
    : '';
  const scored = items.map((item) => {
    const episodes = parseWsyzyEpisodes(item.vod_play_url);
    let episode = null;
    if (episodes.length === 1) {
      episode = episodes[0];
    } else if (wantedNumber !== null) {
      const numbered = episodes.filter(
        (ep) => parseEpisodeNumber(ep.name, null) === wantedNumber
      );
      if (partMark) {
        episode =
          numbered.find((ep) => ep.name.includes(partMark)) || null;
      } else {
        episode = numbered[0] || null;
      }
      if (!episode && (wantedNumber === 1 || wantedNumber === null)) {
        // 电影类条目集名是画质版本（HD/HDTC/高清/中字），无集号：
        // 按画质挑一版，避开 TC 枪版。
        const quality = (name) => {
          let score = 0;
          if (/HD|高清|1080|蓝光/i.test(name)) score += 3;
          if (/TC|抢先|枪/i.test(name)) score -= 5;
          if (/中字/.test(name)) score += 1;
          return score;
        };
        const unnumbered = episodes.filter(
          (ep) => parseEpisodeNumber(ep.name, null) === null
        );
        if (unnumbered.length) {
          episode = unnumbered
            .slice()
            .sort((a, b) => quality(b.name) - quality(a.name))[0];
        }
      }
    }
    return {
      item: item,
      episodes: episodes,
      episode: episode,
      exactRank: candidates.indexOf(normalizeTitle(item.vod_name)),
    };
  });
  scored.sort((a, b) => {
    const aHas = a.episode ? 0 : 1;
    const bHas = b.episode ? 0 : 1;
    if (aHas !== bHas) {
      return aHas - bHas;
    }
    if (a.exactRank !== b.exactRank) {
      return a.exactRank - b.exactRank;
    }
    const aTime = String(a.item.vod_time || '');
    const bTime = String(b.item.vod_time || '');
    if (aTime !== bTime) {
      return aTime < bTime ? 1 : -1;
    }
    return b.episodes.length - a.episodes.length;
  });
  const chosen = scored[0];
  if (!chosen.episode) {
    throw lineError(
      'episode_missing',
      'wsyzy matched ' + String(chosen.item.vod_name || cleanTitle) +
        ' (' + chosen.episodes.length + ' episodes) but episode ' +
        String(epName || epIndex || '?') + ' missing'
    );
  }
  // master 直链现取：切片 sign 约 1.6h，不缓存 media 清单；
  // 这里抓 master+variant+首段探活，确认链活着再交插件。
  let media;
  try {
    media = await fetchMediaPlaylist(chosen.episode.url);
  } catch (err) {
    throw lineError(
      'playlist_fetch_failed',
      'wsyzy ' + String(err.message || err),
      err.upstreamStatus
    );
  }
  const rewritten = rewritePlaylist(
    media.text,
    media.url,
    'https://aibox-relay.invalid'
  );
  if (rewritten.stats.segments_kept === 0) {
    throw lineError('playlist_empty', 'wsyzy playlist has no segments');
  }
  const probed = await probeSegments(rewritten);
  return {
    ok: true,
    via: 'wsyzy',
    line_label: LINE_LABELS.wsyzy,
    platform: detectPlatform(pageUrl),
    kind: 'hls',
    url: chosen.episode.url,
    expires_at: null,
    probed_segments: probed,
    stats: rewritten.stats,
    matched: {
      id: chosen.item.vod_id || null,
      name: chosen.item.vod_name || null,
      year: chosen.item.vod_year || null,
      type: chosen.item.type_name || null,
      remarks: chosen.item.vod_remarks || null,
      episode_name: chosen.episode.name,
      episode_total: chosen.episodes.length,
    },
  };
}

// ---- resolve 结果缓存（KV）：重试/预加载秒回，缓解宿主短超时 ----
async function resultCacheKey(parts) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(parts.join('\n'))
  );
  return (
    'res:' +
    Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('')
  );
}

async function handleResolve(request, url, env, ctx) {
  const pageUrl = parsePageUrlParam(url);
  if (!pageUrl) {
    return errorResponse(400, 'bad_url', 'missing or invalid url parameter');
  }
  const lineId = parseInt(url.searchParams.get('line') || '0', 10) || 0;
  const title = url.searchParams.get('title') || '';
  const epIndex = url.searchParams.get('ep') || '';
  const epName = url.searchParams.get('epname') || '';
  const viaParam = (url.searchParams.get('via') || 'auto').toLowerCase();
  const platform = detectPlatform(pageUrl);
  const order = ['aibox', '789', 'wsyzy'];
  let startAt = order.indexOf(viaParam);
  if (startAt < 0) {
    startAt = 0;
  }
  const attempts = [];
  if (platform === 'mgtv' && startAt === 0) {
    attempts.push({
      line: 'aibox',
      status: 'skipped',
      code: 'mango_backup_only',
      message: '芒果主线切片代理禁用，直走备线',
      ms: 0,
    });
    startAt = 1;
  }
  const chain = order.slice(startAt);
  const cacheParts = [pageUrl, viaParam, title, epIndex, epName, String(lineId)];
  let cacheKey = null;
  if (env && env.PLAYLISTS && url.searchParams.get('nocache') !== '1') {
    try {
      cacheKey = await resultCacheKey(cacheParts);
      const cached = await env.PLAYLISTS.get(cacheKey);
      if (cached) {
        const body = JSON.parse(cached);
        body.cached = true;
        if (body.ok) {
          body.took_ms = 0;
          return jsonResponse(body);
        }
        return jsonResponse(body, 502);
      }
    } catch (err) {
      cacheKey = null;
    }
  }
  // waitUntil 保活：宿主短超时（如蜂蜜 8s）断开后链仍跑完并写
  // 结果/负缓存，插件重试一次即可秒回成功或明确失败文案。
  const execute = async () => {
  const startedAt = Date.now();
  let lastError = null;
  for (const via of chain) {
    const lineStartedAt = Date.now();
    try {
      let result;
      if (via === 'aibox') {
        result = await resolveAibox(request, pageUrl, lineId, env, ctx);
      } else if (via === '789') {
        result = await resolve789(request, pageUrl, env, ctx);
      } else {
        result = await resolveWsyzy(pageUrl, title, epIndex, epName);
      }
      attempts.push({
        line: via,
        status: 'ok',
        ms: Date.now() - lineStartedAt,
      });
      result.attempts = attempts;
      result.took_ms = Date.now() - startedAt;
      if (cacheKey && env && env.PLAYLISTS) {
        const ttl =
          via === 'wsyzy' ? WSYZY_RESULT_TTL_SECONDS : RESULT_TTL_SECONDS;
        try {
          await env.PLAYLISTS.put(cacheKey, JSON.stringify(result), {
            expirationTtl: ttl,
          });
        } catch (err) {
          // 缓存写失败不影响出链结果本身
        }
      }
      return { status: 200, body: result };
    } catch (err) {
      lastError = err;
      attempts.push({
        line: via,
        status: 'failed',
        code: err.code || 'line_failed',
        message: String(err.message || err),
        upstream_status:
          err.upstreamStatus !== undefined ? err.upstreamStatus : null,
        ms: Date.now() - lineStartedAt,
      });
    }
  }
  const summary = attempts
    .filter((attempt) => attempt.status === 'failed')
    .map(
      (attempt) =>
        LINE_LABELS[attempt.line] + ': ' + attempt.message
    )
    .join('；');
  const failureBody = {
    ok: false,
    error: {
      code: 'all_lines_failed',
      message: '全部线路解析失败（' + summary + '）',
      platform: platform,
      attempts: attempts,
      last_code: (lastError && lastError.code) || null,
    },
  };
  if (cacheKey && env && env.PLAYLISTS) {
    try {
      await env.PLAYLISTS.put(cacheKey, JSON.stringify(failureBody), {
        expirationTtl: 60,
      });
    } catch (err) {
      // 负缓存写失败不影响明确报错本身
    }
  }
  return { status: 502, body: failureBody };
  };
  const promise = execute();
  if (ctx && ctx.waitUntil) {
    ctx.waitUntil(promise.then(() => {}, () => {}));
  }
  const outcome = await promise;
  return jsonResponse(outcome.body, outcome.status);
}

async function handleEpisodes(url) {
  const pageUrl = parsePageUrlParam(url);
  if (!pageUrl) {
    return errorResponse(400, 'bad_url', 'missing or invalid url parameter');
  }
  const startedAt = Date.now();
  let upstream;
  try {
    upstream = await callSoPlayer(
      '/public/episodes?url=' + encodeURIComponent(pageUrl),
      {
        method: 'GET',
      }
    );
  } catch (err) {
    return errorResponse(502, 'upstream_error', String(err.message || err));
  }
  const data = upstream.json || {};
  if (upstream.status !== 200 || data.error) {
    const upstreamError = data.error || {};
    return errorResponse(
      502,
      upstreamError.code || 'episodes_failed',
      upstreamError.message || 'upstream episodes failed',
      {
        upstream_status: upstream.status,
      }
    );
  }
  const body = {
    ok: true,
    took_ms: Date.now() - startedAt,
  };
  if (Array.isArray(data)) {
    body.episodes = data;
  } else {
    Object.assign(body, data);
    body.ok = true;
  }
  return jsonResponse(body);
}

async function handlePlaylist(token, env) {
  const text = await loadPlaylist(token, env);
  if (!text) {
    return errorResponse(
      404,
      'playlist_expired',
      'playlist not found or expired; call /resolve again'
    );
  }
  return new Response(text, {
    headers: {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=600',
    },
  });
}

// 切片代理：仅放行上游代理域 tyghyj.com，Range 透传、流式回传。
async function handleSegment(request, url) {
  const target = url.searchParams.get('u');
  if (!target) {
    return errorResponse(400, 'bad_url', 'missing u parameter');
  }
  let parsed;
  try {
    parsed = new URL(target);
  } catch (err) {
    return errorResponse(400, 'bad_url', 'invalid u parameter');
  }
  if (parsed.protocol !== 'https:' || !isProxyHost(parsed.host)) {
    return errorResponse(403, 'host_not_allowed', 'only tyghyj.com segments');
  }
  const headers = {
    'User-Agent': USER_AGENT,
  };
  const range = request.headers.get('Range');
  if (range) {
    headers.Range = range;
  }
  let upstream;
  try {
    upstream = await fetch(parsed.href, {
      headers: headers,
      signal: AbortSignal.timeout(60000),
    });
  } catch (err) {
    return errorResponse(502, 'segment_fetch_failed', String(err.message || err));
  }
  if (!upstream.ok && upstream.status !== 206) {
    return errorResponse(
      502,
      'segment_fetch_failed',
      'upstream segment http ' + upstream.status,
      {
        upstream_status: upstream.status,
      }
    );
  }
  const responseHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Content-Type':
      upstream.headers.get('content-type') || 'video/mp2t',
  };
  for (const name of ['content-length', 'content-range', 'accept-ranges']) {
    const value = upstream.headers.get(name);
    if (value) {
      responseHeaders[name] = value;
    }
  }
  return new Response(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}


async function handleSub(request, url, env, ctx) {
  const m = url.pathname.match(/^\/sub\/([A-Za-z0-9]+)\/(.+)$/);
  if (!m || !env.SUB_KEY || m[1] !== env.SUB_KEY) {
    return errorResponse(403, 'forbidden', 'bad key');
  }
  const file = decodeURIComponent(m[2]);
  const cache = caches.default;
  const cacheReq = new Request(url.toString());
  const hit = await cache.match(cacheReq);
  if (hit) return hit;
  if (!/^[\w\-\u4e00-\u9fff.]+$/.test(file) || file.includes('..')) {
    return errorResponse(400, 'bad_file', 'bad file name');
  }
  const resp = await fetch(
    'https://api.github.com/repos/king-98k1/sub-private/contents/' + encodeURIComponent(file),
    { headers: { Authorization: 'Bearer ' + env.GH_SUB_TOKEN, Accept: 'application/vnd.github.raw', 'User-Agent': 'aibox-relay' } }
  );
  if (!resp.ok) return errorResponse(502, 'sub_fetch_failed', 'github http ' + resp.status);
  let text = await resp.text();
  if (file.endsWith('.json')) {
    text = text.split('https://raw.githubusercontent.com/king-98k1/cloudflare_temp_email/main/sub/')
      .join(url.origin + '/sub/' + env.SUB_KEY + '/');
  }
  const out = new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=300' } });
  ctx.waitUntil(cache.put(cacheReq, out.clone()));
  return out;
}


async function handleSubPy(url, env, ctx) {
  const m = url.pathname.match(/^\/sub\/([A-Za-z0-9]+)\/py\/(.+)$/);
  if (!m || !env.SUB_KEY || m[1] !== env.SUB_KEY) return errorResponse(403, 'forbidden', 'bad key');
  const name = decodeURIComponent(m[2]);
  const cacheKey = 'py:v4:' + name;
  if (env.PLAYLISTS) {
    const cached = await env.PLAYLISTS.get(cacheKey);
    if (cached) return new Response(cached, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
  const zipCache = caches.default;
  const zipReq = new Request('https://aibox-relay.internal/py.zip?v4');
  let zipResp = await zipCache.match(zipReq);
  if (!zipResp) {
    const resp = await fetch('https://api.github.com/repos/king-98k1/sub-private/contents/py.zip',
      { headers: { Authorization: 'Bearer ' + env.GH_SUB_TOKEN, Accept: 'application/vnd.github.raw', 'User-Agent': 'aibox-relay' } });
    if (!resp.ok) return errorResponse(502, 'sub_fetch_failed', 'github http ' + resp.status);
    zipResp = new Response(resp.body, { headers: { 'Cache-Control': 'public, max-age=600' } });
    ctx.waitUntil(zipCache.put(zipReq, zipResp.clone()));
  }
  const buf = new Uint8Array(await zipResp.arrayBuffer());
  const dv = new DataView(buf.buffer);
  let off = 0;
  while (off + 30 <= buf.length && dv.getUint32(off, true) === 0x04034b50) {
    const method = dv.getUint16(off + 8, true);
    const compSize = dv.getUint32(off + 18, true);
    const nameLen = dv.getUint16(off + 26, true);
    const extraLen = dv.getUint16(off + 28, true);
    const entryName = new TextDecoder().decode(buf.slice(off + 30, off + 30 + nameLen));
    const dataStart = off + 30 + nameLen + extraLen;
    if (entryName === name) {
      const comp = buf.slice(dataStart, dataStart + compSize);
      let text;
      if (method === 0) {
        text = new TextDecoder().decode(comp);
      } else {
        const stream = new Blob([comp]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        text = await new Response(stream).text();
      }
      if (env.PLAYLISTS) ctx.waitUntil(env.PLAYLISTS.put(cacheKey, text, { expirationTtl: 600 }));
      return new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    off = dataStart + compSize;
  }
  return errorResponse(404, 'not_found', 'py not found');
}

// 妻社 API 代理：源站 Cloudflare 验证拦直连，Worker 同网转发试绕。
async function handleQs(request, url) {
  const target = url.searchParams.get('u');
  if (!target) return errorResponse(400, 'bad_url', 'missing u');
  let parsed;
  try { parsed = new URL(target); } catch (e) { return errorResponse(400, 'bad_url', 'invalid u'); }
  if (parsed.protocol !== 'https:' || !/(qishe|qsaz|qsh)/.test(parsed.host)) {
    return errorResponse(403, 'host_not_allowed', 'only qishe api');
  }
  const headers = {};
  for (const name of ['user-agent','sign','version','token','pushcid','devicebrand','platform','apptype','language','deviceid','versioncode','appinvite','content-type','accept']) {
    const v = request.headers.get(name);
    if (v) headers[name] = v;
  }
  const init = { method: request.method, headers: headers, signal: AbortSignal.timeout(30000) };
  if (request.method === 'POST') init.body = await request.text();
  let upstream;
  try { upstream = await fetch(parsed.href, init); }
  catch (err) { return errorResponse(502, 'qs_fetch_failed', String(err.message || err)); }
  const body = await upstream.text();
  return new Response(body, { status: upstream.status, headers: { 'Content-Type': upstream.headers.get('content-type') || 'application/json', 'Access-Control-Allow-Origin': '*' } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
        },
      });
    }
    if (request.method !== 'GET' && !(request.method === 'POST' && url.pathname === '/qs')) {
      return errorResponse(405, 'method_not_allowed', 'only GET');
    }
    try {
      if (url.pathname === '/') {
        return jsonResponse({
          ok: true,
          service: 'aibox-relay',
          version: '1.1.0',
          endpoints: [
          '/resolve?url=&via=auto|aibox|789|wsyzy&title=&ep=&epname=',
          '/episodes?url=',
          '/pl/<token>.m3u8',
          '/seg?u=',
        ],
        lines: ['aibox', '789', 'wsyzy'],
          prefix_host: prefixCache ? new URL(prefixCache.prefix).host : null,
          time: new Date().toISOString(),
        });
      }
      const shortMatch = url.pathname.match(/^\/s\/([A-Za-z0-9]{8})$/);
      if (shortMatch && env.SUB_KEY && env.SUB_KEY.startsWith(shortMatch[1])) {
        const subUrl = new URL(url.origin + '/sub/' + env.SUB_KEY + '/' + encodeURIComponent('官方聚合订阅.json'));
        return await handleSub(request, subUrl, env, ctx);
      }
      if (/^\/sub\/[A-Za-z0-9]+\/py\//.test(url.pathname)) {
        return await handleSubPy(url, env, ctx);
      }
      if (url.pathname.startsWith('/sub/')) {
        return await handleSub(request, url, env, ctx);
      }
      if (url.pathname === '/resolve') {
        return await handleResolve(request, url, env, ctx);
      }
      if (url.pathname === '/episodes') {
        return await handleEpisodes(url);
      }
      if (url.pathname === '/qs') {
        return await handleQs(request, url);
      }
      if (url.pathname === '/seg') {
        return await handleSegment(request, url);
      }
      const playlistMatch = url.pathname.match(/^\/pl\/([A-Za-z0-9_-]+)\.m3u8$/);
      if (playlistMatch) {
        return await handlePlaylist(playlistMatch[1], env);
      }
      return errorResponse(404, 'not_found', 'unknown path: ' + url.pathname);
    } catch (err) {
      return errorResponse(500, 'internal', String((err && err.message) || err));
    }
  },
};
