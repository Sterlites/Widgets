const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{6,20}$/;

function isValidVideoId(id) {
  return typeof id === 'string' && VIDEO_ID_RE.test(id);
}

function isSafeYouTubeUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    return u.hostname === 'www.youtube.com' || u.hostname === 'youtube.com' || u.hostname === 'm.youtube.com';
  } catch {
    return false;
  }
}

function isSafeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function safeThumbUrl(rawUrl, videoId) {
  if (isSafeHttpUrl(rawUrl)) return rawUrl;
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

function decodeEntities(str) {
  if (typeof str !== 'string' || !str) return '';
  let s = str.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1');
  s = s
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  return s;
}

function extractBalancedJson(source, startIndex) {
  const openIdx = source.indexOf('{', startIndex);
  if (openIdx < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openIdx; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return source.slice(openIdx, i + 1);
      }
    }
  }
  return null;
}

function parseViewCount(viewsRaw) {
  if (typeof viewsRaw !== 'string' || !viewsRaw) return 0;
  try {
    const numM = viewsRaw.toLowerCase().match(/([\d,]+(?:\.\d+)?)\s*([kmbt]|thousand|million|billion)?/);
    if (!numM) return 0;
    let b = parseFloat(numM[1].replace(/,/g, '')) || 0;
    const u = numM[2] || '';
    if (u.startsWith('k') || u.startsWith('thous')) b *= 1e3;
    else if (u.startsWith('m')) b *= 1e6;
    else if (u.startsWith('b')) b *= 1e9;
    else if (u.startsWith('t')) b *= 1e12;
    return Math.round(b);
  } catch {
    return 0;
  }
}

class YouTubeChannelMonitor {
  constructor() {
    this.cfg = { FOLDER: 'Vid', CHK_INT: 15, RETRIES: 2, TIMEOUT: 3e4, CONC: 2, NOTIF_TO: 5e3, CACHE: 100 };
    this.st = { actReq: 0, lastReq: 0, stats: { tot: 0, ok: 0, fail: 0 }, init: false };
    this._locks = new Map();
    this._semQueue = [];
    this._chkPromise = null;
    this._chkManual = false;
    this.setupListen();
    this.ready = this.init();
  }

  async init() {
    try {
      const [{ checkInterval: ci = this.cfg.CHK_INT, bookmarkFolder = this.cfg.FOLDER }, loc] = await Promise.all([
        this.gSync(['checkInterval', 'bookmarkFolder']),
        this.gLoc(['monitorStats'])
      ]);
      this.cfg.FOLDER = bookmarkFolder || 'Vid';
      if (loc.monitorStats && typeof loc.monitorStats === 'object') {
        this.st.stats = {
          tot: Number(loc.monitorStats.tot) || 0,
          ok: Number(loc.monitorStats.ok) || 0,
          fail: Number(loc.monitorStats.fail) || 0
        };
      }
      const interval = typeof ci === 'number' && Number.isFinite(ci) && ci >= 1 ? ci : this.cfg.CHK_INT;
      const existingAlarm = await chrome.alarms.get('checkChannels');
      if (!existingAlarm || existingAlarm.periodInMinutes !== interval) {
        await chrome.alarms.clear('checkChannels');
        await chrome.alarms.create('checkChannels', { periodInMinutes: interval });
      }
      this.st.init = true;
    } catch (e) {
      await this.badge('!', '#ef4444');
      await this.sLoc({ lastError: e.message, lastErrorTime: Date.now() }).catch(() => {});
    }
  }

  setupListen() {
    chrome.alarms.onAlarm.addListener(a => {
      if (a.name === 'checkChannels') this.chkAll(false);
    });

    chrome.storage.onChanged.addListener(async (c, a) => {
      if (a === 'sync') {
        if (c.bookmarkFolder) {
          const nextFolder = c.bookmarkFolder.newValue || 'Vid';
          if (nextFolder !== this.cfg.FOLDER) {
            this.cfg.FOLDER = nextFolder;
            this.chkAll(false);
          }
        }
        if (c.checkInterval) {
          const v = c.checkInterval.newValue;
          if (typeof v === 'number' && Number.isFinite(v) && v >= 1) {
            await chrome.alarms.clear('checkChannels');
            await chrome.alarms.create('checkChannels', { periodInMinutes: v });
          }
        }
      }
    });

    chrome.commands.onCommand.addListener(async (cmd) => {
      if (cmd === 'check-now') {
        this.chkAll(true);
      } else if (cmd === 'toggle-hide-watched') {
        const { hideWatched: hw = false } = await this.gSync(['hideWatched']);
        const nv = !hw;
        await this.sSync({ hideWatched: nv });
        chrome.runtime.sendMessage({ type: 'announce', message: `Hide watched: ${nv ? 'On' : 'Off'}` }).catch(() => {});
      }
    });

    chrome.runtime.onStartup.addListener(async () => {
      await this.ready;
      await this.updStat();
      this.chkAll(false);
    });

    chrome.notifications.onClicked.addListener(async (nid) => {
      chrome.notifications.clear(nid).catch(() => {});
      await this.openFeedTab().catch(() => {});
    });
  }

  withLock(key, fn) {
    const prev = this._locks.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    const cleanup = next.then(
      () => { if (this._locks.get(key) === cleanup) this._locks.delete(key); },
      () => { if (this._locks.get(key) === cleanup) this._locks.delete(key); }
    );
    this._locks.set(key, cleanup);
    return next;
  }

  async withSlot(fn) {
    if (this.st.actReq >= this.cfg.CONC) {
      await new Promise(resolve => this._semQueue.push(resolve));
    }
    this.st.actReq++;
    this.st.lastReq = Date.now();
    try {
      return await fn();
    } finally {
      this.st.actReq = Math.max(0, this.st.actReq - 1);
      const next = this._semQueue.shift();
      if (next) next();
    }
  }

  gLoc(k) {
    return new Promise((resolve, reject) => {
      chrome.storage.local.get(k, res => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(res || {});
      });
    });
  }

  sLoc(d) {
    return new Promise((resolve, reject) => {
      chrome.storage.local.set(d, () => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve();
      });
    });
  }

  gSync(k) {
    return new Promise((resolve, reject) => {
      chrome.storage.sync.get(k, res => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(res || {});
      });
    });
  }

  sSync(d) {
    return new Promise((resolve, reject) => {
      chrome.storage.sync.set(d, () => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve();
      });
    });
  }

  async findVid() {
    await this.ready;
    const folder = this.cfg.FOLDER || 'Vid';
    const matches = await new Promise(resolve => {
      chrome.bookmarks.search({ title: folder }, res => {
        if (chrome.runtime.lastError || !Array.isArray(res)) resolve([]);
        else resolve(res.filter(i => !i.url));
      });
    });
    if (!matches.length) return undefined;
    if (matches.length === 1) return matches[0];
    for (const m of matches) {
      const children = await new Promise(resolve => {
        chrome.bookmarks.getChildren(m.id, ch => {
          if (chrome.runtime.lastError || !Array.isArray(ch)) resolve([]);
          else resolve(ch);
        });
      });
      if (children.some(b => b.url && isSafeYouTubeUrl(b.url))) return m;
    }
    return matches[0];
  }

  async getBmFolders() {
    return new Promise(resolve => {
      chrome.bookmarks.getTree(tree => {
        if (chrome.runtime.lastError || !Array.isArray(tree)) {
          resolve([]);
          return;
        }
        const list = [];
        const walk = n => {
          if (!n.url && n.title) list.push({ id: n.id, title: n.title });
          if (n.children) n.children.forEach(walk);
        };
        tree.forEach(walk);
        resolve(list);
      });
    });
  }

  async getChBm() {
    try {
      const f = await this.findVid();
      if (!f) return [];
      const children = await new Promise(resolve => {
        chrome.bookmarks.getChildren(f.id, ch => {
          if (chrome.runtime.lastError || !Array.isArray(ch)) resolve([]);
          else resolve(ch);
        });
      });
      const seen = new Set();
      const valid = [];
      for (const b of children) {
        if (!b.url || !isSafeYouTubeUrl(b.url)) continue;
        try {
          const pu = new URL(b.url);
          const p = pu.pathname;
          if (p.includes('/videos') || p.includes('/streams') || p.includes('/channel/') || p.includes('/@') || p.includes('/c/') || p.includes('/user/')) {
            const norm = `${pu.origin}${p.replace(/\/+$/, '')}`;
            if (!seen.has(norm)) {
              seen.add(norm);
              valid.push(b);
            }
          }
        } catch {}
      }
      return valid;
    } catch {
      return [];
    }
  }

  async fetchRSS(channelId) {
    if (!/^UC[a-zA-Z0-9_-]{10,40}$/.test(channelId)) return null;
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), this.cfg.TIMEOUT);
    try {
      const u = `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`;
      const res = await fetch(u, { signal: ctrl.signal });
      if (!res.ok) return null;
      const text = await res.text();
      return this.parseRSS(text);
    } catch {
      return null;
    } finally {
      clearTimeout(tid);
    }
  }

  parseRSS(xmlText) {
    try {
      if (typeof xmlText !== 'string' || !xmlText) return null;
      const entries = [];
      const entryRegex = /<entry>([\s\S]*?)<\/entry>/g;
      let match;
      const now = Date.now();
      while ((match = entryRegex.exec(xmlText)) !== null) {
        const entry = match[1];
        const idMatch = entry.match(/<yt:videoId>([\s\S]*?)<\/yt:videoId>/) || entry.match(/<id>[\s\S]*?video:([\s\S]*?)<\/id>/);
        const titleMatch = entry.match(/<title>([\s\S]*?)<\/title>/);
        const pubMatch = entry.match(/<published>([\s\S]*?)<\/published>/);
        const viewsMatch = entry.match(/views="(\d+)"/);
        if (idMatch && titleMatch) {
          const videoId = idMatch[1].trim();
          if (!isValidVideoId(videoId)) continue;
          const title = decodeEntities(titleMatch[1]).trim() || 'Untitled';
          const publishedRaw = pubMatch ? pubMatch[1].trim() : '';
          const parsedDate = publishedRaw ? new Date(publishedRaw) : null;
          const parsedMs = parsedDate ? parsedDate.getTime() : NaN;
          const pubTS = Number.isFinite(parsedMs) ? parsedMs : now;
          const published = Number.isFinite(parsedMs) ? parsedDate.toLocaleDateString() : 'Recently';
          const viewCountNum = viewsMatch ? parseInt(viewsMatch[1], 10) : 0;
          const views = viewCountNum > 0 ? `${Number(viewCountNum).toLocaleString()} views` : '';
          const isShort = /<link[^>]+href=["'][^"']*\/shorts\//i.test(entry);
          entries.push({
            id: videoId,
            title,
            url: `https://www.youtube.com/watch?v=${videoId}`,
            published,
            pubTS,
            discoveredAt: now,
            thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
            views,
            duration: '',
            viewCountNum,
            isLive: false,
            isShort,
            isRSS: true
          });
        }
      }
      return entries.length ? entries.sort((a, b) => b.pubTS - a.pubTS).slice(0, 50) : null;
    } catch {
      return null;
    }
  }

  async fetchVids(url, rt = 0) {
    if (!isSafeYouTubeUrl(url)) return null;
    try {
      return await this.withSlot(async () => {
        // 1. Fast path: check for channel ID in URL or cache
        let channelId = null;
        const chMatch = url.match(/\/channel\/(UC[a-zA-Z0-9_-]+)/);
        if (chMatch) {
          channelId = chMatch[1];
        } else {
          const key = `chId_${this.hash(url)}`;
          const cached = await this.gLoc([key]);
          channelId = cached[key];
        }
        if (channelId) {
          const rssVids = await this.fetchRSS(channelId);
          if (rssVids && rssVids.length > 0) return rssVids;
        }

        // 2. HTML scraping fallback
        let u = url;
        try {
          const pu = new URL(u);
          if (!pu.pathname.endsWith('/videos') && !pu.pathname.endsWith('/streams')) {
            if (pu.pathname.includes('/@') || pu.pathname.includes('/channel/') || pu.pathname.includes('/c/') || pu.pathname.includes('/user/')) {
              pu.pathname = pu.pathname.replace(/\/+$/, '') + '/videos';
              pu.search = '';
              u = pu.toString();
            }
          }
        } catch {
          if (!u.includes('/videos') && !u.includes('/streams')) {
            if (u.includes('/@') || u.includes('/channel/') || u.includes('/c/') || u.includes('/user/')) {
              u = u.replace(/\/+$/, '') + '/videos';
            }
          }
        }

        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), this.cfg.TIMEOUT);
        try {
          const res = await fetch(u, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            },
            signal: ctrl.signal
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const html = await res.text();
          return this.parseHTML(html, url);
        } finally {
          clearTimeout(tid);
        }
      });
    } catch (e) {
      if (rt < this.cfg.RETRIES && e?.name !== 'AbortError' && !String(e?.message).includes('aborted')) {
        await new Promise(r => setTimeout(r, 1e3 * 2 ** rt));
        return this.fetchVids(url, rt + 1);
      }
      return null;
    }
  }

  parseHTML(h, channelUrl = null) {
    try {
      if (typeof h !== 'string' || !h) return [];
      let d = null;
      const markers = [
        /var\s+ytInitialData\s*=\s*/g,
        /window\["ytInitialData"\]\s*=\s*/g,
        /"ytInitialData"\s*:\s*/g
      ];
      for (const re of markers) {
        let m;
        while ((m = re.exec(h)) !== null) {
          const jsonStr = extractBalancedJson(h, m.index + m[0].length);
          if (jsonStr) {
            try {
              d = JSON.parse(jsonStr);
              break;
            } catch {}
          }
        }
        if (d) break;
      }
      if (!d) return [];

      // Cache channelId if discovered for future fast RSS fetches
      if (channelUrl) {
        const extId = d?.metadata?.channelMetadataRenderer?.externalId ||
          d?.header?.c4TabbedHeaderRenderer?.channelId ||
          d?.responseContext?.serviceTrackingParams?.[0]?.params?.find(p => p.key === 'browse_id')?.value;
        if (typeof extId === 'string' && /^UC[a-zA-Z0-9_-]{10,40}$/.test(extId)) {
          this.sLoc({ [`chId_${this.hash(channelUrl)}`]: extId }).catch(() => {});
        }
      }

      const tabs = d?.contents?.twoColumnBrowseResultsRenderer?.tabs || d?.contents?.singleColumnBrowseResultsRenderer?.tabs || [];
      if (!tabs.length) return [];
      const hasContent = t => t?.tabRenderer?.content?.richGridRenderer?.contents || t?.tabRenderer?.content?.sectionListRenderer;
      const vt = tabs.find(t => t?.tabRenderer?.selected && hasContent(t)) || tabs.find(hasContent);
      if (!vt) return [];

      const cnts = [];
      const tc = vt.tabRenderer.content;
      if (tc.richGridRenderer?.contents) {
        cnts.push(...tc.richGridRenderer.contents);
      } else if (tc.sectionListRenderer?.contents) {
        for (const s of tc.sectionListRenderer.contents) {
          if (s.itemSectionRenderer?.contents) {
            for (const sub of s.itemSectionRenderer.contents) {
              if (sub.gridRenderer?.items) cnts.push(...sub.gridRenderer.items);
              else if (sub.shelfRenderer?.content?.horizontalListRenderer?.items) cnts.push(...sub.shelfRenderer.content.horizontalListRenderer.items);
              else if (sub.shelfRenderer?.content?.expandedShelfContentsRenderer?.items) cnts.push(...sub.shelfRenderer.content.expandedShelfContentsRenderer.items);
              else cnts.push(sub);
            }
          }
        }
      }
      return cnts.map(i => this.parseVR(i)).filter(Boolean).sort((a, b) => b.pubTS - a.pubTS).slice(0, 50);
    } catch {
      return [];
    }
  }

  parseVR(item) {
    try {
      if (!item) return null;

      // 1. Support legacy videoRenderer
      const vr = item?.richItemRenderer?.content?.videoRenderer || item?.videoRenderer || (item.videoId ? item : null);
      if (vr && isValidVideoId(vr.videoId)) {
        const t = vr.title?.runs?.map(r => r.text).join('') || vr.title?.simpleText || 'Untitled';
        const pt = vr.publishedTimeText?.simpleText || vr.publishedTimeText?.runs?.[0]?.text;
        const th = vr.thumbnail?.thumbnails || [];
        const dur = vr.lengthText?.simpleText || vr.lengthText?.runs?.[0]?.text || '';
        const viewsRaw = vr.viewCountText?.simpleText || vr.viewCountText?.runs?.map(r => r.text).join('') || vr.shortViewCountText?.simpleText || '';
        const viewCountNum = parseViewCount(viewsRaw);
        const isLive = !!(vr.badges?.some(b => b.metadataBadgeRenderer?.style === 'BADGE_STYLE_TYPE_LIVE_NOW') || vr.thumbnailOverlays?.some(o => o.thumbnailOverlayTimeStatusRenderer?.style === 'LIVE'));
        const isShort = !!(vr.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url?.includes('/shorts/'));
        return {
          id: vr.videoId,
          title: t.trim(),
          url: `https://www.youtube.com/watch?v=${vr.videoId}`,
          published: pt || 'Recently',
          pubTS: this.parsePT(pt),
          discoveredAt: Date.now(),
          thumbnail: safeThumbUrl(th[th.length - 1]?.url, vr.videoId),
          views: viewsRaw,
          duration: dur,
          viewCountNum,
          isLive,
          isShort
        };
      }

      // 2. Support modern lockupViewModel
      const lvm = item?.richItemRenderer?.content?.lockupViewModel || item?.lockupViewModel || (item.contentId ? item : null);
      if (lvm) {
        const videoId = lvm.contentId || lvm.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint?.videoId;
        if (!isValidVideoId(videoId)) return null;

        const meta = lvm.metadata?.lockupMetadataViewModel;
        const title = meta?.title?.content || lvm.rendererContext?.accessibilityContext?.label || 'Untitled';

        const thumbSources = lvm.contentImage?.thumbnailViewModel?.image?.sources || [];
        const thumbnail = safeThumbUrl(thumbSources[thumbSources.length - 1]?.url, videoId);

        const overlays = lvm.contentImage?.thumbnailViewModel?.overlays || [];
        let duration = '';
        let isLive = false;
        for (const ov of overlays) {
          const badges = ov.thumbnailBottomOverlayViewModel?.badges || [];
          for (const b of badges) {
            const tbvm = b.thumbnailBadgeViewModel;
            if (tbvm?.badgeStyle?.includes('LIVE') || tbvm?.text?.toLowerCase() === 'live') {
              isLive = true;
            } else if (tbvm?.text) {
              duration = tbvm.text;
            }
          }
        }

        const metaRows = meta?.metadata?.contentMetadataViewModel?.metadataRows || [];
        let viewsRaw = '';
        let published = '';
        for (const row of metaRows) {
          for (const part of (row.metadataParts || [])) {
            const text = part.text?.content || '';
            const a11y = part.accessibilityLabel || '';
            if (/\b(ago|yesterday|live|streamed|premiered|now)\b/i.test(text) || /\b(ago|yesterday|live|streamed|premiered|now)\b/i.test(a11y)) {
              published = a11y || text;
            } else if (/view/i.test(text) || /view/i.test(a11y) || part.leadingIcon?.name?.includes('PLAY')) {
              viewsRaw = a11y || (/view/i.test(text) ? text : (text ? `${text} views` : ''));
            }
          }
        }

        const viewCountNum = parseViewCount(viewsRaw);
        const isShort = lvm.contentType === 'LOCKUP_CONTENT_TYPE_SHORTS';

        return {
          id: videoId,
          title: title.trim(),
          url: `https://www.youtube.com/watch?v=${videoId}`,
          published: published || 'Recently',
          pubTS: this.parsePT(published),
          discoveredAt: Date.now(),
          thumbnail,
          views: viewsRaw,
          duration,
          viewCountNum,
          isLive,
          isShort
        };
      }

      return null;
    } catch {
      return null;
    }
  }

  parsePT(tx, baseTime = Date.now()) {
    if (!tx) return baseTime - 864e5;
    const s = String(tx).toLowerCase().trim();
    const m = s.match(/(?:(\d+)|\b(an?))\s*(second|sec|minute|min|hour|hr|day|d|week|wk|month|mo|year|yr)s?\b/i);
    if (m) {
      const amt = m[1] ? parseInt(m[1], 10) : 1;
      const u = m[3].toLowerCase();
      let mult = 864e5;
      if (u.startsWith('sec')) mult = 1e3;
      else if (u.startsWith('min')) mult = 6e4;
      else if (u.startsWith('h')) mult = 36e5;
      else if (u === 'd' || u.startsWith('day')) mult = 864e5;
      else if (u.startsWith('w')) mult = 6048e5;
      else if (u.startsWith('m')) mult = 2592e6;
      else if (u.startsWith('y')) mult = 31536e6;
      return baseTime - amt * mult;
    }
    if (/\byesterday\b/.test(s)) return baseTime - 864e5;
    if (/\b(just now|right now|now|moment|live)\b/.test(s)) return baseTime;
    const parsed = Date.parse(tx);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
    return baseTime - 864e5;
  }

  async getStVids(url) {
    const k = `videos_${this.hash(url)}`;
    try {
      const r = await this.gLoc([k]);
      return Array.isArray(r[k]) ? r[k] : [];
    } catch {
      return [];
    }
  }

  async stVids(url, vids) {
    const k = `videos_${this.hash(url)}`;
    try {
      await this.sLoc({ [k]: vids.slice(0, this.cfg.CACHE) });
    } catch {}
  }

  hash(u) {
    let h = 0;
    for (let i = 0; i < u.length; i++) h = ((h << 5) - h) + u.charCodeAt(i), h &= h;
    return Math.abs(h).toString();
  }

  async getTF() {
    try {
      const r = await this.gSync(['timeFilter']);
      return r.timeFilter || '1day';
    } catch {
      return '1day';
    }
  }

  async getTFTS(f) {
    if (f === 'all') return 0;
    const now = Date.now();
    if (f === 'sincelastvisit' || f === 'lastcheck') {
      try {
        const r = await this.gLoc(['lastManualCheck']);
        return r.lastManualCheck || (now - 864e5);
      } catch {
        return now - 864e5;
      }
    }
    const mp = {
      '1hour': 39e5,
      '6hour': 234e5,
      '12hour': 468e5,
      '1day': 1296e5,
      '1week': 6912e5,
      '1month': 28512e5,
      '1year': 31536e6
    };
    return now - (mp[f] || mp['1day']);
  }

  async badge(txt, col = '#ef4444') {
    try {
      await chrome.action.setBadgeText({ text: txt.toString() });
      await chrome.action.setBadgeBackgroundColor({ color: col });
    } catch {}
  }

  async notif(title, msg, chRes) {
    try {
      const s = await this.gSync(['notifications', 'mutedChannels']);
      if (!s.notifications) return;
      const mutSet = new Set(Array.isArray(s.mutedChannels) ? s.mutedChannels : []);
      const chNew = chRes.filter(c => c.newVideos?.length > 0 && !mutSet.has(this.hash(c.channelUrl)));
      if (!chNew.length) return;
      const totNew = chNew.reduce((sm, c) => sm + (c.newVideos?.length || 0), 0);
      let nm = `${chNew[0].newVideos[0].title} - ${chNew[0].channelTitle}`;
      if (totNew > 1) nm += ` (+${totNew - 1} more)`;
      const nid = await chrome.notifications.create({
        type: 'basic',
        iconUrl: 'icons/icon48.png',
        title,
        message: nm
      });
      setTimeout(() => chrome.notifications.clear(nid).catch(() => {}), this.cfg.NOTIF_TO);
    } catch {}
  }

  async getWV() {
    try {
      const r = await this.gLoc(['watchedVideos']);
      return r.watchedVideos && typeof r.watchedVideos === 'object' ? r.watchedVideos : {};
    } catch {
      return {};
    }
  }

  async markW(vid) {
    if (!isValidVideoId(vid)) throw new Error('Invalid videoId');
    return this.withLock('watchedVideos', async () => {
      const w = await this.getWV();
      w[vid] = Date.now();
      await this.sLoc({ watchedVideos: w });
      return { success: true };
    });
  }

  async clrW() {
    return this.withLock('watchedVideos', async () => {
      await this.sLoc({ watchedVideos: {} });
      return { success: true };
    });
  }

  async chkAll(manual = false) {
    await this.ready;
    if (this._chkPromise) {
      if (manual && !this._chkManual) {
        await this._chkPromise;
      } else {
        return this._chkPromise;
      }
    }
    this._chkManual = manual;
    const run = this._runChkAll(manual).finally(() => {
      if (this._chkPromise === run) {
        this._chkPromise = null;
        this._chkManual = false;
      }
    });
    this._chkPromise = run;
    return run;
  }

  async _runChkAll(manual) {
    const st = Date.now();
    try {
      await this.badge('...', '#f59e0b');
      this.st.stats.tot++;
      const tf = await this.getTF();
      const bm = await this.getChBm();
      if (!bm.length) {
        await this.stChRes([], tf);
        await this.badge('');
        const now = Date.now();
        const upd = {
          lastCheck: now,
          lastCheckSuccess: true,
          lastCheckDuration: now - st,
          channelsChecked: 0,
          successfulChannels: 0,
          monitorStats: { ...this.st.stats, ok: this.st.stats.ok + 1 }
        };
        this.st.stats.ok++;
        if (manual) upd.lastManualCheck = now;
        await this.sLoc(upd);
        return { success: true };
      }
      const fts = await this.getTFTS(tf);
      const wv = await this.getWV();
      let totNew = 0, okCh = 0;
      const chRes = await Promise.all(bm.map(async b => {
        try {
          const res = await this.procCh(b, fts, wv, manual);
          if (res) {
            totNew += res.newVideos?.length || 0;
            okCh++;
          }
          return res;
        } catch (e) {
          return { channelTitle: b.title, channelUrl: b.url, error: e.message, newVideos: [], filteredVideos: [], totalVideos: [] };
        }
      }));
      await this.stChRes(chRes.filter(Boolean), tf);
      if (totNew > 0) {
        await this.badge(totNew > 99 ? '99+' : totNew.toString(), '#22c55e');
        if (manual || totNew >= 3) await this.notif('New Videos Found!', `Found ${totNew} new videos`, chRes.filter(c => c.newVideos?.length > 0));
      } else {
        await this.badge('');
      }
      const now = Date.now();
      const dur = now - st;
      this.st.stats.ok++;
      const upd = {
        lastCheck: now,
        lastCheckSuccess: true,
        lastCheckDuration: dur,
        channelsChecked: bm.length,
        successfulChannels: okCh,
        monitorStats: this.st.stats
      };
      if (manual) upd.lastManualCheck = now;
      await this.sLoc(upd);
      return { success: true };
    } catch (e) {
      await this.badge('!', '#ef4444');
      this.st.stats.fail++;
      await this.sLoc({
        lastCheck: Date.now(),
        lastCheckSuccess: false,
        lastError: e.message,
        lastErrorTime: Date.now(),
        monitorStats: this.st.stats
      }).catch(() => {});
      return { success: false, error: e.message };
    }
  }

  async procCh(bm, fts, wv = {}, manual = false) {
    const cur = await this.fetchVids(bm.url);
    if (!cur) throw new Error('Failed to fetch videos');
    const st = await this.getStVids(bm.url);
    const stIds = new Set(st.map(v => v.id));
    let nw = cur.filter(v => !stIds.has(v.id));
    let flt = cur.filter(v => v.pubTS >= fts);
    if (!manual) {
      nw = nw.filter(v => !wv[v.id]);
      flt = flt.filter(v => !wv[v.id]);
    }
    const hasUncached = cur.some(v => !stIds.has(v.id));
    if (hasUncached) {
      const curIds = new Set(cur.map(v => v.id));
      const merged = [...cur, ...st.filter(v => !curIds.has(v.id))];
      await this.stVids(bm.url, merged);
    }
    return {
      channelTitle: bm.title,
      channelUrl: bm.url,
      newVideos: nw,
      filteredVideos: flt,
      totalVideos: cur,
      lastChecked: Date.now(),
      videoCount: cur.length
    };
  }

  async stChRes(res, tf) {
    return this.withLock('channelResults', async () => {
      try {
        const payload = { channelResults: res, lastResultsUpdate: Date.now() };
        if (tf !== undefined) payload.lastTimeFilter = tf;
        await this.sLoc(payload);
      } catch {}
    });
  }

  async updStat() {
    try {
      await this.gLoc(['lastCheck', 'lastCheckSuccess', 'lastError']);
    } catch {}
  }

  async getWL() {
    try {
      const r = await this.gLoc(['watchLaterVideos']);
      return Array.isArray(r.watchLaterVideos) ? r.watchLaterVideos : [];
    } catch {
      return [];
    }
  }

  async addWL(v) {
    if (!v || !isValidVideoId(v.id) || !isSafeHttpUrl(v.url)) {
      throw new Error('Invalid video object');
    }
    return this.withLock('watchLaterVideos', async () => {
      const ex = await this.getWL();
      if (ex.find(vd => vd.id === v.id)) return { success: true, alreadyExists: true };
      const itm = {
        id: v.id,
        title: typeof v.title === 'string' && v.title ? v.title : 'Untitled',
        url: v.url,
        channelTitle: typeof v.channelTitle === 'string' && v.channelTitle ? v.channelTitle : 'Unknown',
        published: typeof v.published === 'string' && v.published ? v.published : 'Unknown',
        addedAt: Date.now(),
        thumbnail: isSafeHttpUrl(v.thumbnail) ? v.thumbnail : `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`
      };
      ex.unshift(itm);
      if (ex.length > 1000) ex.length = 1000;
      await this.sLoc({ watchLaterVideos: ex });
      return { success: true, item: itm };
    });
  }

  async rmWL(vid) {
    if (!isValidVideoId(vid)) throw new Error('Invalid videoId');
    return this.withLock('watchLaterVideos', async () => {
      const ex = await this.getWL();
      const flt = ex.filter(v => v.id !== vid);
      if (flt.length === ex.length) return { success: true, notFound: true };
      await this.sLoc({ watchLaterVideos: flt });
      return { success: true };
    });
  }

  async rmManyWL(videoIds) {
    const ids = Array.isArray(videoIds) ? videoIds.filter(isValidVideoId) : [];
    if (!ids.length) return { success: true, removed: 0 };
    return this.withLock('watchLaterVideos', async () => {
      const ex = await this.getWL();
      const idSet = new Set(ids);
      const flt = ex.filter(v => !idSet.has(v.id));
      await this.sLoc({ watchLaterVideos: flt });
      return { success: true, removed: ex.length - flt.length };
    });
  }

  async clrWL() {
    return this.withLock('watchLaterVideos', async () => {
      await this.sLoc({ watchLaterVideos: [] });
      return { success: true };
    });
  }

  parseTimedTextXml(xml) {
    if (typeof xml !== 'string' || !xml) return '';
    const parts = [];
    const textRegex = /<text[^>]*>([\s\S]*?)<\/text>/g;
    let m;
    while ((m = textRegex.exec(xml)) !== null) {
      const cleaned = decodeEntities(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
      if (cleaned) parts.push(cleaned);
    }
    if (!parts.length) {
      const pRegex = /<p\b[^>]*>([\s\S]*?)<\/p>/g;
      while ((m = pRegex.exec(xml)) !== null) {
        const cleaned = decodeEntities(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
        if (cleaned) parts.push(cleaned);
      }
    }
    return parts.join(' ').slice(0, 10000);
  }

  async fetchWithTimeout(url, options = {}) {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), this.cfg.TIMEOUT);
    try {
      return await fetch(url, { ...options, signal: ctrl.signal });
    } finally {
      clearTimeout(tid);
    }
  }

  async getTranscript(videoId) {
    if (!isValidVideoId(videoId)) {
      return { success: false, error: 'Invalid video ID.' };
    }
    try {
      // 1. Fetch watch page to obtain signed captionTracks URL from ytInitialPlayerResponse
      const watchRes = await this.fetchWithTimeout(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        }
      });
      if (watchRes.ok) {
        const html = await watchRes.text();
        let tracks = null;
        const playerRe = /var\s+ytInitialPlayerResponse\s*=\s*/g;
        const pm = playerRe.exec(html);
        if (pm) {
          const jsonStr = extractBalancedJson(html, pm.index + pm[0].length);
          if (jsonStr) {
            try {
              const pr = JSON.parse(jsonStr);
              tracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks || null;
            } catch {}
          }
        }
        if (!Array.isArray(tracks)) {
          const ctMatch = html.match(/"captionTracks"\s*:\s*(\[[\s\S]*?\])/);
          if (ctMatch) {
            try {
              tracks = JSON.parse(ctMatch[1]);
            } catch {}
          }
        }
        if (Array.isArray(tracks) && tracks.length) {
          const enTracks = tracks.filter(t => typeof t?.languageCode === 'string' && (t.languageCode === 'en' || t.languageCode.startsWith('en-')));
          const track = enTracks.find(t => t.kind !== 'asr') || enTracks[0];
          if (track?.baseUrl && isSafeYouTubeUrl(track.baseUrl)) {
            const capRes = await this.fetchWithTimeout(track.baseUrl);
            if (capRes.ok) {
              const xml = await capRes.text();
              const transcript = this.parseTimedTextXml(xml);
              if (transcript) return { success: true, transcript };
            }
          }
        }
      }

      // 2. Legacy direct timedtext fallback
      const res = await this.fetchWithTimeout(`https://www.youtube.com/api/timedtext?v=${encodeURIComponent(videoId)}&lang=en`);
      if (res.ok) {
        const xml = await res.text();
        const transcript = this.parseTimedTextXml(xml);
        if (transcript) return { success: true, transcript };
      }
      return { success: false, error: 'No English captions found for this video.' };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  async openFeedTab() {
    const feedUrl = chrome.runtime.getURL('feed.html');
    const [existing] = await chrome.tabs.query({ url: feedUrl });
    if (existing) {
      await chrome.tabs.update(existing.id, { active: true });
      await chrome.windows.update(existing.windowId, { focused: true });
    } else {
      await chrome.tabs.create({ url: feedUrl, active: true });
    }
    return { success: true };
  }
}

const mon = new YouTubeChannelMonitor();

chrome.runtime.onMessage.addListener((msg, sender, sendRes) => {
  if (sender?.id !== chrome.runtime.id) return false;
  if (!msg || typeof msg.action !== 'string') return false;

  const acts = {
    checkNow: () => mon.chkAll(true),
    getStatus: async () => {
      await mon.ready;
      const r = await mon.gLoc(['lastCheck', 'lastCheckSuccess', 'lastCheckDuration', 'channelsChecked', 'successfulChannels', 'lastError', 'lastErrorTime']);
      return { ...r, stats: mon.st.stats, isInitialized: mon.st.init };
    },
    clearCache: async () => {
      const itms = await mon.gLoc(null);
      const ks = Object.keys(itms).filter(k => k.startsWith('videos_') || k.startsWith('chId_'));
      if (ks.length) await chrome.storage.local.remove(ks);
      return { success: true, clearedItems: ks.length };
    },
    markVideoWatched: () => mon.markW(msg.videoId),
    getWatchedVideos: () => mon.getWV().then(w => ({ success: true, watchedVideos: w })),
    clearWatchedVideos: () => mon.clrW(),
    getWatchLater: () => mon.getWL().then(lst => ({ success: true, list: lst, count: lst.length })),
    addToWatchLater: () => mon.addWL(msg.video),
    removeFromWatchLater: () => mon.rmWL(msg.videoId),
    clearWatchLater: () => mon.clrWL(),
    getBookmarkFolders: () => mon.getBmFolders().then(folders => ({ success: true, folders })),
    getVideoTranscript: () => mon.getTranscript(msg.videoId),
    removeManyFromWatchLater: () => mon.rmManyWL(msg.videoIds),
    checkChannelNow: async () => {
      await mon.ready;
      const { url, title } = msg.channel || {};
      if (!isSafeYouTubeUrl(url)) throw new Error('Invalid or missing channel url');
      const tf = await mon.getTF();
      const fts = await mon.getTFTS(tf);
      const wv = await mon.getWV();
      return mon.withLock('channelResults', async () => {
        const d = await mon.gLoc(['channelResults']);
        const lst = Array.isArray(d.channelResults) ? [...d.channelResults] : [];
        const idx = lst.findIndex(c => c.channelUrl === url);
        const resolvedTitle = title || (idx >= 0 ? lst[idx].channelTitle : '') || url;
        const res = await mon.procCh({ url, title: resolvedTitle }, fts, wv, true);
        if (idx >= 0) lst[idx] = res;
        else lst.unshift(res);
        await mon.sLoc({ channelResults: lst, lastTimeFilter: tf, lastResultsUpdate: Date.now() });
        return { success: true, result: res };
      });
    },
    openFeedTab: () => mon.openFeedTab()
  };

  if (!Object.hasOwn(acts, msg.action)) return false;
  Promise.resolve()
    .then(() => acts[msg.action]())
    .then(sendRes)
    .catch(err => sendRes({ success: false, error: err?.message || String(err) }));
  return true;
});

chrome.runtime.onInstalled.addListener(async (det) => {
  if (det.reason === 'install') {
    await mon.sSync({
      checkInterval: 15,
      timeFilter: '1day',
      notifications: false,
      autoOpen: 'current',
      hideWatched: false,
      mutedChannels: [],
      bookmarkFolder: 'Vid',
      feedViewMode: 'grid',
      contentFilter: 'all'
    });
    await mon.sLoc({
      installDate: Date.now(),
      watchLaterVideos: [],
      watchedVideos: {},
      features: { watchedVideoTracking: true }
    });
    await chrome.alarms.clear('checkChannels');
    await chrome.alarms.create('checkChannels', { periodInMinutes: 15 });
    setTimeout(() => {
      chrome.notifications.create({
        type: 'basic',
        iconUrl: 'icons/icon48.png',
        title: 'YouTube Channel Monitor Installed!',
        message: 'Create a "Vid" bookmarks folder with YouTube channels to get started.'
      }).catch(() => {});
    }, 2e3);
  } else if (det.reason === 'update') {
    const ex = await mon.gLoc(['watchedVideos']);
    if (!ex.watchedVideos) await mon.sLoc({ watchedVideos: {} });
    const prf = await mon.gSync(['hideWatched', 'checkInterval', 'timeFilter', 'notifications', 'autoOpen', 'mutedChannels', 'bookmarkFolder', 'feedViewMode', 'contentFilter']);
    const toSet = {};
    if (prf.hideWatched === undefined) toSet.hideWatched = false;
    if (prf.checkInterval === undefined) toSet.checkInterval = 15;
    if (prf.timeFilter === undefined) toSet.timeFilter = '1day';
    if (prf.notifications === undefined) toSet.notifications = false;
    if (prf.autoOpen === undefined) toSet.autoOpen = 'current';
    if (prf.bookmarkFolder === undefined) toSet.bookmarkFolder = 'Vid';
    if (prf.feedViewMode === undefined) toSet.feedViewMode = 'grid';
    if (prf.contentFilter === undefined) toSet.contentFilter = 'all';
    if (!Array.isArray(prf.mutedChannels)) toSet.mutedChannels = [];
    if (Object.keys(toSet).length) await mon.sSync(toSet);
    const interval = typeof prf.checkInterval === 'number' && Number.isFinite(prf.checkInterval) && prf.checkInterval >= 1 ? prf.checkInterval : 15;
    const existingAlarm = await chrome.alarms.get('checkChannels');
    if (!existingAlarm) {
      await chrome.alarms.create('checkChannels', { periodInMinutes: interval });
    }
  }
});
