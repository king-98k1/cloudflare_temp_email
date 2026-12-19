// aibox-relay — SoPlayer (aibox.eu.org) 解析中继 Worker
// 作者 Roman / v1.0.0 / 2026-12-19
//
// 用途：映匣 JS 蜘蛛（官方聚合）调用本中继拿明文直链/改写后清单，
// 中继内部完成：动态拉入口页 x-r2 前缀（预计轮换，不写死）→
// ECDH P-256 + HKDF-SHA256 + AES-GCM 解密上游响应 →
// HLS 立刻抓签名清单（约 20 秒后 402）、剔异域广告切片、
// 相对地址绝对化、清单缓存下发（Cache API + 内存，TTL 6h）。
//
// 接口契约见分享包 README。失败一律 JSON {ok:false,error:{code,message}}
// + 非 2xx，不吞错。

const ENTRY_ORIGIN = 'https://aibox.eu.org';
const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const PREFIX_TTL_MS = 10 * 60 * 1000;
const PLAYLIST_TTL_SECONDS = 6 * 60 * 60;
const UPSTREAM_TIMEOUT_MS = 45000;
const PLAYLIST_TIMEOUT_MS = 20000;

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

  return {
    text: out.join('\n') + '\n',
    firstProxiedUri: firstProxiedUri,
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

async function fetchPlaylistText(url) {
  const resp = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
    },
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
async function fetchMediaPlaylist(url) {
  let currentUrl = url;
  for (let depth = 0; depth < 3; depth++) {
    const text = await fetchPlaylistText(currentUrl);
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
async function storePlaylist(token, text, env, ctx) {
  const expiresAt = Date.now() + PLAYLIST_TTL_SECONDS * 1000;
  playlistMemory.set(token, {
    text: text,
    expiresAt: expiresAt,
  });
  if (env && env.PLAYLISTS) {
    await env.PLAYLISTS.put(token, text, {
      expirationTtl: PLAYLIST_TTL_SECONDS,
    });
  }
  const cacheKey = new Request('https://aibox-relay.cache/pl/' + token);
  const cacheValue = new Response(text, {
    headers: {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Cache-Control': 'public, max-age=' + PLAYLIST_TTL_SECONDS,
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

async function handleResolve(request, url, env, ctx) {
  const pageUrl = parsePageUrlParam(url);
  if (!pageUrl) {
    return errorResponse(400, 'bad_url', 'missing or invalid url parameter');
  }
  const lineId = parseInt(url.searchParams.get('line') || '0', 10) || 0;
  const startedAt = Date.now();
  // 最多两轮：HLS 抓清单失败（签名过期/代理超时）时整轮重 resolve
  // 拿新签名再抓；resolve 本身失败（parse_failed 等）不重试。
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
      return errorResponse(502, 'upstream_error', String(err.message || err));
    }
    data = upstream.json || {};
    if (upstream.status !== 200 || data.error || !data.line || !data.line.url) {
      const upstreamError = data.error || {};
      return errorResponse(
        502,
        upstreamError.code || 'resolve_failed',
        upstreamError.message || 'upstream resolve failed',
        {
          upstream_status: upstream.status,
          platform: data.platform || null,
        }
      );
    }
    line = data.line;
    if (line.url_kind !== 'hls') {
      break;
    }
    // 签名清单约 20 秒后 402：resolve 后立刻抓取。
    try {
      media = await fetchMediaPlaylist(line.url);
      break;
    } catch (err) {
      lastPlaylistError = err;
      media = null;
    }
  }
  if (line.url_kind === 'hls' && !media) {
    return errorResponse(
      502,
      'playlist_fetch_failed',
      String((lastPlaylistError && lastPlaylistError.message) || 'fetch failed'),
      {
        upstream_status:
          (lastPlaylistError && lastPlaylistError.upstreamStatus) || null,
        platform: data.platform || null,
      }
    );
  }
  const base = {
    ok: true,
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
    took_ms: Date.now() - startedAt,
  };
  if (line.url_kind === 'mp4') {
    base.url = line.url;
    base.expires_at = line.expires_at || null;
    return jsonResponse(base);
  }
  if (line.url_kind !== 'hls') {
    return errorResponse(
      502,
      'unknown_url_kind',
      'unknown url_kind: ' + String(line.url_kind),
      {
        platform: data.platform || null,
      }
    );
  }
  const rewritten = rewritePlaylist(media.text, media.url, new URL(request.url).origin);
  if (rewritten.stats.segments_kept === 0) {
    return errorResponse(502, 'playlist_empty', 'playlist has no segments', {
      platform: data.platform || null,
    });
  }
  // 代理域切片探活：上游 svip 代理可能整段 402（如芒果实测），
  // 首段不通就明确报错，不把死清单交给蜘蛛。
  if (rewritten.firstProxiedUri) {
    let probeStatus = null;
    try {
      const probe = await fetch(rewritten.firstProxiedUri, {
        headers: {
          'User-Agent': USER_AGENT,
          Range: 'bytes=0-1023',
        },
        signal: AbortSignal.timeout(10000),
      });
      probeStatus = probe.status;
      await probe.arrayBuffer();
    } catch (err) {
      probeStatus = null;
    }
    if (probeStatus !== 200 && probeStatus !== 206) {
      return errorResponse(
        502,
        'segment_unavailable',
        'proxied segment probe http ' + String(probeStatus),
        {
          upstream_status: probeStatus,
          platform: data.platform || null,
          stats: rewritten.stats,
        }
      );
    }
  }
  const token = makeToken();
  const expiresAt = await storePlaylist(token, rewritten.text, env, ctx);
  base.url = new URL('/pl/' + token + '.m3u8', request.url).href;
  base.expires_at = new Date(expiresAt).toISOString();
  base.stats = rewritten.stats;
  base.took_ms = Date.now() - startedAt;
  return jsonResponse(base);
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
      'Cache-Control': 'public, max-age=60',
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
    if (request.method !== 'GET') {
      return errorResponse(405, 'method_not_allowed', 'only GET');
    }
    try {
      if (url.pathname === '/') {
        return jsonResponse({
          ok: true,
          service: 'aibox-relay',
          version: '1.0.0',
          endpoints: ['/resolve?url=', '/episodes?url=', '/pl/<token>.m3u8', '/seg?u='],
          prefix_host: prefixCache ? new URL(prefixCache.prefix).host : null,
          time: new Date().toISOString(),
        });
      }
      if (url.pathname === '/resolve') {
        return await handleResolve(request, url, env, ctx);
      }
      if (url.pathname === '/episodes') {
        return await handleEpisodes(url);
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
