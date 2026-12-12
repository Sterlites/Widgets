/**
 * YouTube Channel Monitor — Intelligent Home Feed (v1.5.0)
 * Modern YouTube-style aggregator with multi-density views,
 * moving WebP previews, in-feed Document PiP player, and on-device AI summaries.
 */

const AVATAR_COLORS = [
  '#c00','#d93025','#e8710a','#f9ab00','#188038',
  '#1a73e8','#5f6368','#9334e6','#e91e63','#00897b',
  '#5c6bc0','#f4511e','#0097a7','#7cb342','#c2185b'
];

const PAGE_SIZE = 24;

const TIME_MS = {
  '1hour': 36e5 + 3e5,       // 65 mins
  '6hour': 216e5 + 18e5,     // 6.5 hours
  '12hour': 432e5 + 36e5,    // 13 hours
  '1day': 864e5 + 432e5,     // 36 hours (covers yesterday)
  '1week': 6048e5 + 864e5,   // 8 days
  '1month': 2592e6 + 2592e5, // 33 days
  '1year': 31536e6,
};

const VALID_SETTINGS = {
  timeFilter: new Set(['1hour', '6hour', '12hour', '1day', '1week', '1month', 'sincelastvisit', 'all']),
  contentFilter: new Set(['all', 'no-shorts', 'shorts', 'quick', 'standard', 'long', 'live']),
  feedSort: new Set(['activity', 'new', 'views', 'name']),
  feedViewMode: new Set(['grid', 'compact', 'swimlane']),
  checkInterval: new Set([15, 30, 60]),
  autoOpen: new Set(['current', 'new', 'background', 'modal']),
};

class FeedApp {
  constructor() {
    this.view = 'channels'; // 'channels' | 'watchLater' | 'watched'
    this.viewMode = 'grid'; // 'grid' | 'compact' | 'swimlane'
    this.channelResults = [];
    this.allChannelVideos = [];
    this.filteredVideos = [];
    this.displayedCount = 0;

    // Filters
    this.timeFilter = '1month';
    this.contentFilter = 'all'; // 'all' | 'no-shorts' | 'shorts' | 'quick' | 'standard' | 'long' | 'live'
    this.sortMode = 'activity';
    this.searchQuery = '';
    this.hideWatched = false;
    this.activeChannelChip = 'all';

    // State & Cache
    this.bookmarkFolder = 'Vid';
    this.watchedVideos = {};
    this.watchLaterList = [];
    this.watchLaterMap = new Map();
    this.channelColors = new Map();
    this.lastManualCheck = 0;
    this.checking = false;
    this.searchDebounce = null;
    this.observer = null;

    // Active modals state
    this.currentPlayingVideo = null;
    this.currentAIVideo = null;
    this.dataLoadSeq = 0;
    this.aiRequestId = 0;
    this.statusInterval = null;
    this.lastModalOpener = null;
    this.aiLoaderDefaultHTML = '';

    this.init();
  }

  // ─── Initialization ────────────────────────────────────────

  async init() {
    this.cacheDOM();
    this.aiLoaderDefaultHTML = this.D.aiLoader?.innerHTML || '';
    this.showSkeletons();
    await this.loadSettings();
    await this.loadData();
    this.setupEvents();
    this.setupInfiniteScroll();
    this.setupKeyboard();
    this.setupStorageListener();
    this.populateFolderSuggestions();
    this.updateUI();
    this.updateStatus();
    this.statusInterval = setInterval(() => {
      if (!this.checking) this.updateStatus();
    }, 30000);
    window.addEventListener('beforeunload', () => {
      clearInterval(this.statusInterval);
      clearTimeout(this.searchDebounce);
      this.observer?.disconnect();
    });
  }

  cacheDOM() {
    const $ = id => document.getElementById(id);
    this.D = {
      feed: $('feed'),
      chipScroll: $('chip-scroll'),
      search: $('f-search'),
      fTime: $('f-time'),
      fContent: $('f-content'),
      fSort: $('f-sort'),
      btnHw: $('btn-hw'),
      btnCheck: $('btn-check'),
      btnSettings: $('btn-settings'),

      // View Switcher Buttons
      viewGrid: $('view-grid'),
      viewCompact: $('view-compact'),
      viewSwimlane: $('view-swimlane'),

      // Tabs
      tabCh: $('tab-ch'),
      tabWl: $('tab-wl'),
      tabWv: $('tab-wv'),
      wlBadge: $('wl-badge'),
      wvBadge: $('wv-badge'),

      // Stats
      sCh: $('s-ch'),
      sNew: $('s-new'),
      sTotal: $('s-total'),
      stText: $('st-text'),
      ind: $('ind'),

      // Settings Modal
      settingsOverlay: $('settings-overlay'),
      settingsBackdrop: $('settings-backdrop'),
      closeSettings: $('close-settings'),
      setFolder: $('set-folder'),
      folderSuggestions: $('folder-suggestions'),
      setInt: $('set-int'),
      setOpen: $('set-open'),
      setHw: $('set-hw'),
      setNotif: $('set-notif'),
      btnCw: $('btn-cw'),
      btnCd: $('btn-cd'),

      // Player Modal
      playerModal: $('player-modal'),
      playerBackdrop: $('player-backdrop'),
      closePlayer: $('close-player'),
      playerTitle: $('player-title'),
      playerIframe: $('player-iframe'),
      playerPip: $('player-pip'),
      playerOpenTab: $('player-open-tab'),

      // AI Summary Modal
      aiModal: $('ai-modal'),
      aiBackdrop: $('ai-backdrop'),
      closeAi: $('close-ai'),
      aiVideoPreview: $('ai-video-preview'),
      aiLoader: $('ai-loader'),
      aiError: $('ai-error'),
      aiResult: $('ai-result'),
      aiCoreTakeaway: $('ai-core-takeaway'),
      aiBullets: $('ai-bullets'),
      aiCopyBtn: $('ai-copy-btn'),
      aiPlayBtn: $('ai-play-btn'),

      sentinel: $('scroll-sentinel'),
    };
  }

  // ─── Security & Validation Helpers ─────────────────────────

  isValidVideoId(id) {
    return typeof id === 'string' && /^[a-zA-Z0-9_-]{6,20}$/.test(id);
  }

  safeUrl(url) {
    if (typeof url !== 'string' || !url.trim()) return '';
    try {
      const parsed = new URL(url.trim());
      return (parsed.protocol === 'https:' || parsed.protocol === 'http:') ? parsed.href : '';
    } catch {
      return '';
    }
  }

  safeThumbUrl(url, videoId) {
    const clean = this.safeUrl(url);
    if (clean) return clean;
    return this.isValidVideoId(videoId)
      ? `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg`
      : '';
  }

  assertSendSuccess(res, fallbackMsg = 'Request failed') {
    if (res && res.success === false) {
      throw new Error(res.error || fallbackMsg);
    }
  }

  // ─── Data Loading ──────────────────────────────────────────

  async loadSettings() {
    let r = {};
    try {
      r = await chrome.storage.sync.get([
        'timeFilter', 'contentFilter', 'hideWatched', 'checkInterval',
        'autoOpen', 'notifications', 'feedSort', 'feedViewMode', 'bookmarkFolder'
      ]);
    } catch (e) {
      console.warn('Failed to load settings:', e);
    }
    this.timeFilter = VALID_SETTINGS.timeFilter.has(r.timeFilter) ? r.timeFilter : '1month';
    this.contentFilter = VALID_SETTINGS.contentFilter.has(r.contentFilter) ? r.contentFilter : 'all';
    this.hideWatched = !!r.hideWatched;
    this.sortMode = VALID_SETTINGS.feedSort.has(r.feedSort) ? r.feedSort : 'activity';
    this.viewMode = VALID_SETTINGS.feedViewMode.has(r.feedViewMode) ? r.feedViewMode : 'grid';
    this.bookmarkFolder = (typeof r.bookmarkFolder === 'string' && r.bookmarkFolder.trim()) ? r.bookmarkFolder.trim() : 'Vid';

    const interval = Number(r.checkInterval);
    this.set = {
      checkInterval: VALID_SETTINGS.checkInterval.has(interval) ? interval : 15,
      autoOpen: VALID_SETTINGS.autoOpen.has(r.autoOpen) ? r.autoOpen : 'current',
      notifications: !!r.notifications,
    };

    // Update DOM inputs
    this.D.fTime.value = this.timeFilter;
    if (this.D.fContent) this.D.fContent.value = this.contentFilter;
    this.D.fSort.value = this.sortMode;
    this.D.btnHw.classList.toggle('active', this.hideWatched);
    this.D.btnHw.setAttribute('aria-pressed', String(this.hideWatched));
    this.D.setInt.value = String(this.set.checkInterval);
    this.D.setOpen.value = this.set.autoOpen;
    this.D.setHw.checked = this.hideWatched;
    this.D.setNotif.checked = this.set.notifications;
    if (this.D.setFolder) this.D.setFolder.value = this.bookmarkFolder;

    this.updateViewModeButtons();
  }

  async loadData() {
    const seq = ++this.dataLoadSeq;
    let local = {};
    let wlRes = null;
    let wvRes = null;
    try {
      [local, wlRes, wvRes] = await Promise.all([
        chrome.storage.local.get(['channelResults', 'lastManualCheck', 'watchedVideos', 'watchLaterVideos']).catch(() => ({})),
        chrome.runtime.sendMessage({ action: 'getWatchLater' }).catch(() => null),
        chrome.runtime.sendMessage({ action: 'getWatchedVideos' }).catch(() => null),
      ]);
    } catch (e) {
      console.warn('Failed to load feed data:', e);
    }

    if (seq !== this.dataLoadSeq) return;

    this.channelResults = Array.isArray(local.channelResults) ? local.channelResults : [];
    this.lastManualCheck = (typeof local.lastManualCheck === 'number' && Number.isFinite(local.lastManualCheck))
      ? local.lastManualCheck
      : (Date.now() - 864e5);

    const rawWl = wlRes?.success ? wlRes.list : local.watchLaterVideos;
    this.watchLaterList = Array.isArray(rawWl) ? rawWl.filter(v => v && v.id) : [];
    this.watchLaterMap = new Map(this.watchLaterList.map(v => [v.id, v]));

    const rawWv = wvRes?.success ? wvRes.watchedVideos : local.watchedVideos;
    this.watchedVideos = (rawWv && typeof rawWv === 'object' && !Array.isArray(rawWv)) ? rawWv : {};

    this.aggregateChannelVideos();

    this.D.wlBadge.textContent = this.watchLaterList.length;
    this.D.wvBadge.textContent = Object.keys(this.watchedVideos).length;
  }

  aggregateChannelVideos() {
    const videoMap = new Map();
    for (const ch of this.channelResults) {
      if (!ch || ch.error) continue;
      const channelTitle = ch.channelTitle || 'Unknown';
      const channelUrl = this.safeUrl(ch.channelUrl);
      this.assignColor(channelTitle);
      const newIds = new Set(
        (Array.isArray(ch.newVideos) ? ch.newVideos : []).map(nv => nv?.id).filter(Boolean)
      );

      for (const v of (Array.isArray(ch.totalVideos) ? ch.totalVideos : [])) {
        if (!v || !v.id || videoMap.has(v.id)) continue;
        const hasValidPubTS = typeof v.pubTS === 'number' && Number.isFinite(v.pubTS) && v.pubTS > 0;
        const pubTS = hasValidPubTS
          ? v.pubTS
          : this.parsePT(v.published, v.discoveredAt || Date.now());
        videoMap.set(v.id, {
          ...v,
          pubTS,
          url: this.safeUrl(v.url) || (this.isValidVideoId(v.id) ? `https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}` : ''),
          thumbnail: this.safeThumbUrl(v.thumbnail, v.id),
          channelTitle,
          channelUrl,
          isNew: newIds.has(v.id),
        });
      }
    }
    this.allChannelVideos = [...videoMap.values()];
  }

  assignColor(name) {
    if (!this.channelColors.has(name)) {
      let h = 0;
      for (let i = 0; i < name.length; i++) h = ((h << 5) - h) + name.charCodeAt(i), h &= h;
      this.channelColors.set(name, AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length]);
    }
  }

  parsePT(tx, baseTime = Date.now()) {
    if (!tx || typeof tx !== 'string') return baseTime - 864e5;
    const s = tx.toLowerCase().trim();
    const m = s.match(/\b(\d+|an?)\s+(second|sec|minute|min|hour|hr|day|d|week|wk|month|mo|year|yr)s?\b/i)
      || s.match(/(\d+)\s*(second|sec|minute|min|hour|hr|day|d|week|wk|month|mo|year|yr)s?\b/i);
    if (m) {
      const amt = /^a/i.test(m[1]) ? 1 : parseInt(m[1], 10);
      const u = m[2].toLowerCase();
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
    if (/\b(just now|now|moment|live)\b/.test(s)) return baseTime;
    if (/\byesterday\b/.test(s)) return baseTime - 864e5;
    if (/[\/,\-]|^[a-z]{3,}\s+\d/i.test(tx.trim())) {
      const parsedDate = Date.parse(tx);
      if (!Number.isNaN(parsedDate)) return parsedDate;
    }
    return baseTime - 864e5;
  }

  parseDurationSeconds(durStr) {
    if (typeof durStr !== 'string' || !durStr.trim()) return 0;
    const parts = durStr.trim().split(':').map(Number);
    if (parts.some(isNaN)) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0] || 0;
  }

  // ─── Filtering & Sorting ──────────────────────────────────

  getTimeCutoff() {
    if (this.timeFilter === 'all') return 0;
    if (this.timeFilter === 'sincelastvisit') return this.lastManualCheck;
    return Date.now() - (TIME_MS[this.timeFilter] || TIME_MS['1month']);
  }

  matchesContentFilter(v) {
    if (this.contentFilter === 'all') return true;
    const durSec = this.parseDurationSeconds(v.duration);
    const isShort = !!v.isShort || (durSec > 0 && durSec < 60);
    switch (this.contentFilter) {
      case 'no-shorts':
        return !isShort;
      case 'shorts':
        return isShort;
      case 'quick':
        return durSec > 0 && durSec < 300;
      case 'standard':
        return durSec >= 300 && durSec <= 1200;
      case 'long':
        return durSec > 1200;
      case 'live':
        return !!v.isLive;
      default:
        return true;
    }
  }

  sortVideos(vids, tsKey = 'pubTS') {
    switch (this.sortMode) {
      case 'activity':
        vids.sort((a, b) => (b[tsKey] || b.pubTS || 0) - (a[tsKey] || a.pubTS || 0));
        break;
      case 'new':
        vids.sort((a, b) => (b.isNew ? 1 : 0) - (a.isNew ? 1 : 0) || (b[tsKey] || b.pubTS || 0) - (a[tsKey] || a.pubTS || 0));
        break;
      case 'views':
        vids.sort((a, b) => (b.viewCountNum || 0) - (a.viewCountNum || 0) || (b[tsKey] || 0) - (a[tsKey] || 0));
        break;
      case 'name':
        vids.sort((a, b) => (a.channelTitle || '').localeCompare(b.channelTitle || '') || (a.title || '').localeCompare(b.title || '') || (b[tsKey] || 0) - (a[tsKey] || 0));
        break;
    }
    return vids;
  }

  applyFilters() {
    if (this.view === 'watchLater') {
      const vMap = new Map(this.allChannelVideos.map(v => [v.id, v]));
      let list = this.watchLaterList.map(v => {
        const meta = vMap.get(v.id);
        const merged = meta ? { ...v, ...meta, addedAt: v.addedAt } : { ...v };
        return {
          ...merged,
          url: this.safeUrl(merged.url) || (this.isValidVideoId(v.id) ? `https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}` : ''),
          thumbnail: this.safeThumbUrl(merged.thumbnail, v.id),
        };
      });
      if (this.searchQuery) {
        const q = this.searchQuery.toLowerCase();
        list = list.filter(v => (v.title || '').toLowerCase().includes(q) || (v.channelTitle || '').toLowerCase().includes(q));
      }
      this.filteredVideos = this.sortVideos(list, 'addedAt');
      return;
    }

    if (this.view === 'watched') {
      const ids = Object.keys(this.watchedVideos);
      const vMap = new Map(this.allChannelVideos.map(v => [v.id, v]));
      let list = ids.map(id => {
        const item = vMap.get(id) || this.watchLaterMap.get(id);
        if (item) {
          return {
            ...item,
            url: this.safeUrl(item.url) || (this.isValidVideoId(id) ? `https://www.youtube.com/watch?v=${encodeURIComponent(id)}` : ''),
            thumbnail: this.safeThumbUrl(item.thumbnail, id),
            watchedAt: this.watchedVideos[id] || 0
          };
        }
        return {
          id,
          title: id,
          url: this.isValidVideoId(id) ? `https://www.youtube.com/watch?v=${encodeURIComponent(id)}` : '',
          channelTitle: '',
          thumbnail: this.safeThumbUrl('', id),
          watchedAt: this.watchedVideos[id] || 0
        };
      });
      if (this.searchQuery) {
        const q = this.searchQuery.toLowerCase();
        list = list.filter(v => (v.title || '').toLowerCase().includes(q) || (v.channelTitle || '').toLowerCase().includes(q));
      }
      this.filteredVideos = this.sortVideos(list, 'watchedAt');
      return;
    }

    // Default: 'channels' feed view
    const cutoff = this.getTimeCutoff();
    let vids = this.allChannelVideos.filter(v => v.pubTS >= cutoff);

    // Hide watched
    if (this.hideWatched) {
      vids = vids.filter(v => !this.watchedVideos[v.id]);
    }

    // Format / Duration Filter
    if (this.contentFilter !== 'all') {
      vids = vids.filter(v => this.matchesContentFilter(v));
    }

    // Channel chip filter
    if (this.activeChannelChip === 'new') {
      vids = vids.filter(v => v.isNew);
    } else if (this.activeChannelChip !== 'all') {
      vids = vids.filter(v => v.channelTitle === this.activeChannelChip);
    }

    // Search query
    if (this.searchQuery) {
      const q = this.searchQuery.toLowerCase();
      vids = vids.filter(v =>
        (v.title || '').toLowerCase().includes(q) ||
        (v.channelTitle || '').toLowerCase().includes(q)
      );
    }

    this.filteredVideos = this.sortVideos(vids, 'pubTS');
  }

  // ─── Rendering ────────────────────────────────────────────

  getEffectiveViewMode() {
    return (this.viewMode === 'swimlane' && this.view !== 'channels') ? 'grid' : this.viewMode;
  }

  updateUI() {
    this.buildChannelChips();
    this.applyFilters();
    this.displayedCount = 0;
    this.D.feed.innerHTML = '';
    const effectiveMode = this.getEffectiveViewMode();
    this.D.feed.className = `feed view-${effectiveMode}`;
    this.updateViewModeButtons();

    if (effectiveMode === 'swimlane') {
      this.renderSwimlanes();
    } else {
      this.renderMore();
    }

    this.updateStats();
  }

  updateViewModeButtons() {
    const activeMode = this.getEffectiveViewMode();
    this.D.viewGrid?.classList.toggle('active', activeMode === 'grid');
    this.D.viewCompact?.classList.toggle('active', activeMode === 'compact');
    this.D.viewSwimlane?.classList.toggle('active', activeMode === 'swimlane');
    this.D.viewGrid?.setAttribute('aria-pressed', String(activeMode === 'grid'));
    this.D.viewCompact?.setAttribute('aria-pressed', String(activeMode === 'compact'));
    this.D.viewSwimlane?.setAttribute('aria-pressed', String(activeMode === 'swimlane'));
  }

  switchViewMode(mode) {
    if (this.viewMode === mode) return;
    this.viewMode = mode;
    chrome.storage.sync.set({ feedViewMode: mode });
    this.updateViewModeButtons();
    this.updateUI();
  }

  buildChannelChips() {
    if (this.view !== 'channels') {
      this.D.chipScroll.parentElement.style.display = 'none';
      return;
    }
    this.D.chipScroll.parentElement.style.display = 'block';

    const cutoff = this.getTimeCutoff();
    const channelCounts = new Map();
    let newCount = 0;
    for (const v of this.allChannelVideos) {
      if (v.pubTS >= cutoff) {
        if ((!this.hideWatched || !this.watchedVideos[v.id]) && this.matchesContentFilter(v)) {
          channelCounts.set(v.channelTitle, (channelCounts.get(v.channelTitle) || 0) + 1);
          if (v.isNew) newCount++;
        }
      }
    }

    if (this.activeChannelChip === 'new' && newCount === 0) {
      this.activeChannelChip = 'all';
    } else if (this.activeChannelChip !== 'all' && this.activeChannelChip !== 'new' && !channelCounts.has(this.activeChannelChip)) {
      this.activeChannelChip = 'all';
    }

    const sortedChannels = [...channelCounts.keys()].sort((a, b) => a.localeCompare(b));
    const totalTimeMatching = [...channelCounts.values()].reduce((a, b) => a + b, 0);

    let html = `<button type="button" class="chip ${this.activeChannelChip === 'all' ? 'active' : ''}" data-chip="all">All (${totalTimeMatching})</button>`;
    if (newCount > 0) {
      html += `<button type="button" class="chip ${this.activeChannelChip === 'new' ? 'active' : ''}" data-chip="new">✨ New (${newCount})</button>`;
    }

    for (const ch of sortedChannels) {
      const count = channelCounts.get(ch) || 0;
      const isAct = this.activeChannelChip === ch;
      html += `<button type="button" class="chip ${isAct ? 'active' : ''}" data-chip="${this.esc(ch)}">${this.esc(ch)} (${count})</button>`;
    }

    this.D.chipScroll.innerHTML = html;
  }

  renderMore() {
    const start = this.displayedCount;
    const end = Math.min(start + PAGE_SIZE, this.filteredVideos.length);

    if (start >= this.filteredVideos.length) {
      if (this.filteredVideos.length === 0 && start === 0) {
        this.showEmpty();
      }
      return;
    }

    const batch = this.filteredVideos.slice(start, end);
    const fragment = document.createDocumentFragment();

    for (let i = 0; i < batch.length; i++) {
      const v = batch[i];
      const card = this.createCard(v, start + i);
      fragment.appendChild(card);
    }

    this.D.feed.appendChild(fragment);
    this.displayedCount = end;

    if (this.getEffectiveViewMode() !== 'swimlane' && this.displayedCount < this.filteredVideos.length) {
      requestAnimationFrame(() => {
        if (this.getEffectiveViewMode() !== 'swimlane' &&
            this.displayedCount < this.filteredVideos.length &&
            this.D.sentinel.getBoundingClientRect().top <= window.innerHeight + 400) {
          this.renderMore();
        }
      });
    }
  }

  renderSwimlanes() {
    if (this.filteredVideos.length === 0) {
      this.showEmpty();
      return;
    }

    // Group by channel
    const groups = new Map();
    for (const v of this.filteredVideos) {
      if (!groups.has(v.channelTitle)) groups.set(v.channelTitle, []);
      groups.get(v.channelTitle).push(v);
    }

    const fragment = document.createDocumentFragment();

    for (const [channelTitle, vids] of groups.entries()) {
      const groupEl = document.createElement('section');
      groupEl.className = 'swimlane-group';

      const color = this.channelColors.get(channelTitle) || '#555';
      const initial = Array.from((channelTitle || '?').trim())[0] || '?';

      groupEl.innerHTML = `
        <div class="swimlane-header">
          <div class="swimlane-title-wrap">
            <div class="card-avatar" style="background:${this.esc(color)};width:28px;height:28px;font-size:12px;">${this.esc(initial)}</div>
            <h2 class="swimlane-title" data-channel="${this.esc(channelTitle)}" tabindex="0">${this.esc(channelTitle)}</h2>
            <span class="swimlane-count">${vids.length}</span>
          </div>
        </div>
        <div class="swimlane-row"></div>
      `;

      const rowEl = groupEl.querySelector('.swimlane-row');
      for (let i = 0; i < vids.length; i++) {
        const card = this.createCard(vids[i], i);
        rowEl.appendChild(card);
      }

      fragment.appendChild(groupEl);
    }

    this.D.feed.appendChild(fragment);
    this.displayedCount = this.filteredVideos.length;
  }

  createCard(v, index) {
    const isWatched = !!this.watchedVideos[v.id];
    const inWL = this.watchLaterMap.has(v.id);
    const color = this.channelColors.get(v.channelTitle) || '#555';
    const initial = Array.from((v.channelTitle || '?').trim())[0] || '?';
    const safeVideoUrl = this.safeUrl(v.url) || (this.isValidVideoId(v.id) ? `https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}` : '');
    const safeChannelUrl = this.safeUrl(v.channelUrl);

    const card = document.createElement('div');
    card.className = `card${isWatched ? ' watched-card' : ''}`;
    card.dataset.id = v.id;
    card.dataset.url = safeVideoUrl;
    card.dataset.channelUrl = safeChannelUrl;
    card.dataset.channelTitle = v.channelTitle || '';
    card.tabIndex = 0;
    card.style.animationDelay = `${(index % PAGE_SIZE) * 20}ms`;

    const thumb = this.safeThumbUrl(v.thumbnail, v.id);
    const duration = v.duration || '';
    const viewsText = v.views || '';
    const published = v.published || '';
    const stats = [viewsText, published].filter(Boolean).join(' · ');
    const safeIdAttr = this.esc(v.id);
    const wlLabel = `${inWL ? 'Remove from' : 'Add to'} Watch Later`;
    const wLabel = `${isWatched ? 'Unmark' : 'Mark'} Watched`;

    card.innerHTML = `
      <div class="card-thumb">
        <img src="${this.esc(thumb)}" data-static-src="${this.esc(thumb)}" alt="" loading="lazy">
        ${duration ? `<span class="card-duration">${this.esc(duration)}</span>` : ''}
        ${v.isLive ? `<span class="card-badge live">LIVE</span>` : ''}
        ${v.isNew ? `<span class="card-badge new-badge">NEW</span>` : ''}
        <div class="card-actions">
          <button type="button" class="card-action play-action" title="Play Video in In-Feed Modal" aria-label="Play Video in In-Feed Modal" data-id="${safeIdAttr}">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
          </button>
          <button type="button" class="card-action ai-action" title="On-Device AI Video Summary" aria-label="On-Device AI Video Summary" data-id="${safeIdAttr}">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M9.5 2l1.6 4.9L16 8.5l-4.9 1.6L9.5 15l-1.6-4.9L3 8.5l4.9-1.6L9.5 2zm8 10l.9 2.7 2.7.9-2.7.9-.9 2.7-.9-2.7L13.8 15.6l2.7-.9.9-2.7z"/></svg>
          </button>
          <button type="button" class="card-action wl-action${inWL ? ' is-active' : ''}" title="${this.esc(wlLabel)}" aria-label="${this.esc(wlLabel)}" data-id="${safeIdAttr}">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67V7z"/></svg>
          </button>
          <button type="button" class="card-action watched-action${isWatched ? ' is-active' : ''}" title="${this.esc(wLabel)}" aria-label="${this.esc(wLabel)}" data-id="${safeIdAttr}">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z"/></svg>
          </button>
        </div>
      </div>
      <div class="card-meta">
        <div class="card-avatar" style="background:${this.esc(color)}">${this.esc(initial)}</div>
        <div class="card-info">
          <h3 class="card-title" title="${this.esc(v.title)}">${this.esc(v.title)}</h3>
          <span class="card-channel" data-channel-url="${this.esc(safeChannelUrl)}">${this.esc(v.channelTitle)}</span>
          <span class="card-stats">${this.esc(stats)}</span>
        </div>
      </div>`;

    this.attachHoverPreview(card, v.id);
    return card;
  }

  attachHoverPreview(card, videoId) {
    if (!this.isValidVideoId(videoId)) return;
    const img = card.querySelector('.card-thumb img');
    if (!img) return;

    let timer = null;
    const animatedSrc = `https://i.ytimg.com/an_webp/${encodeURIComponent(videoId)}/mqdefault_6s.webp?du=6000&p=0`;

    card.addEventListener('mouseenter', () => {
      if (img.dataset.noAnim === '1' || img.dataset.fallbackApplied === '1') return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (img.dataset.noAnim !== '1') {
          img.src = animatedSrc;
        }
      }, 250);
    });

    card.addEventListener('mouseleave', () => {
      clearTimeout(timer);
      const staticSrc = img.dataset.staticSrc;
      if (staticSrc && img.dataset.fallbackApplied !== '1' && img.src !== staticSrc) {
        img.src = staticSrc;
      }
    });
  }

  showSkeletons() {
    let html = '';
    for (let i = 0; i < 12; i++) {
      html += `<div class="card skeleton"><div class="skel-thumb"></div>
        <div class="skel-meta"><div class="skel-avatar"></div>
        <div class="skel-lines"><div class="skel-line"></div><div class="skel-line"></div><div class="skel-line"></div></div></div></div>`;
    }
    this.D.feed.innerHTML = html;
  }

  showEmpty() {
    if (this.allChannelVideos.length === 0 && this.view === 'channels') {
      this.D.feed.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">📺</div>
          <h2>No Videos Stored Yet</h2>
          <p>Make sure your YouTube channels are inside your configured bookmark folder (<strong>"${this.esc(this.bookmarkFolder)}"</strong>), then click Check Now to scan.</p>
          <button type="button" class="btn primary scan-now-btn" style="margin-top:16px;">⟳ Check Now</button>
        </div>`;
      return;
    }

    if (this.view === 'watchLater') {
      this.D.feed.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">🕰</div>
          <h2>Watch Later is Empty</h2>
          <p>Add videos by clicking the clock icon on any video card.</p>
        </div>`;
      return;
    }

    if (this.view === 'watched') {
      this.D.feed.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">👁️</div>
          <h2>No Watched Videos</h2>
          <p>Videos you mark as watched (or finish watching on YouTube) appear here.</p>
        </div>`;
      return;
    }

    this.D.feed.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">🔍</div>
        <h2>No Videos Match Current Filters</h2>
        <p>Try switching format to <strong>All Formats</strong>, time to <strong>All time</strong>, or clear your search.</p>
        <button type="button" class="btn primary clear-filters-btn" style="margin-top:16px;">Reset All Filters</button>
      </div>`;
  }

  updateStats() {
    const cutoff = this.getTimeCutoff();
    const matchingChannels = new Set();
    let newCount = 0;

    for (const v of this.allChannelVideos) {
      if (v.pubTS >= cutoff) {
        if ((!this.hideWatched || !this.watchedVideos[v.id]) && this.matchesContentFilter(v)) {
          matchingChannels.add(v.channelTitle);
          if (v.isNew) newCount++;
        }
      }
    }

    this.D.sCh.textContent = matchingChannels.size;
    this.D.sNew.textContent = newCount;
    this.D.sTotal.textContent = this.filteredVideos.length;
  }

  async populateFolderSuggestions() {
    try {
      const res = await chrome.runtime.sendMessage({ action: 'getBookmarkFolders' });
      if (res?.success && Array.isArray(res.folders) && this.D.folderSuggestions) {
        this.D.folderSuggestions.innerHTML = res.folders
          .map(f => `<option value="${this.esc(f.title)}"></option>`)
          .join('');
      }
    } catch {}
  }

  // ─── Events ───────────────────────────────────────────────

  setupEvents() {
    // Tab switching
    this.D.tabCh.addEventListener('click', () => this.switchView('channels'));
    this.D.tabWl.addEventListener('click', () => this.switchView('watchLater'));
    this.D.tabWv.addEventListener('click', () => this.switchView('watched'));

    // View Switcher
    this.D.viewGrid?.addEventListener('click', () => this.switchViewMode('grid'));
    this.D.viewCompact?.addEventListener('click', () => this.switchViewMode('compact'));
    this.D.viewSwimlane?.addEventListener('click', () => this.switchViewMode('swimlane'));

    // Time filter dropdown
    this.D.fTime.addEventListener('change', e => {
      this.timeFilter = e.target.value;
      chrome.storage.sync.set({ timeFilter: e.target.value });
      this.updateUI();
    });

    // Content filter dropdown
    this.D.fContent?.addEventListener('change', e => {
      this.contentFilter = e.target.value;
      chrome.storage.sync.set({ contentFilter: e.target.value });
      this.updateUI();
    });

    // Sort dropdown
    this.D.fSort.addEventListener('change', e => {
      this.sortMode = e.target.value;
      chrome.storage.sync.set({ feedSort: e.target.value });
      this.updateUI();
    });

    // Hide watched toggle
    this.D.btnHw.addEventListener('click', () => {
      this.hideWatched = !this.hideWatched;
      this.D.btnHw.classList.toggle('active', this.hideWatched);
      this.D.btnHw.setAttribute('aria-pressed', String(this.hideWatched));
      this.D.setHw.checked = this.hideWatched;
      chrome.storage.sync.set({ hideWatched: this.hideWatched });
      this.updateUI();
    });

    // Search input
    this.D.search.addEventListener('input', e => {
      clearTimeout(this.searchDebounce);
      this.searchDebounce = setTimeout(() => {
        this.searchQuery = e.target.value.trim();
        this.updateUI();
      }, 150);
    });

    // Refresh / Check Now
    this.D.btnCheck.addEventListener('click', () => this.checkNow());

    // Settings Modal
    this.D.btnSettings.addEventListener('click', () => this.toggleSettings(true));
    this.D.closeSettings.addEventListener('click', () => this.toggleSettings(false));
    this.D.settingsBackdrop.addEventListener('click', () => this.toggleSettings(false));

    this.D.setFolder?.addEventListener('change', async e => {
      const val = e.target.value.trim() || 'Vid';
      e.target.value = val;
      if (val === this.bookmarkFolder) return;
      this.bookmarkFolder = val;
      await chrome.storage.sync.set({ bookmarkFolder: val });
      this.toast(`Monitoring folder: ${val}`, 'info');
      this.checkNow();
    });

    this.D.setInt.addEventListener('change', e => {
      this.set.checkInterval = parseInt(e.target.value, 10) || 15;
      chrome.storage.sync.set({ checkInterval: this.set.checkInterval });
    });
    this.D.setOpen.addEventListener('change', e => {
      this.set.autoOpen = e.target.value;
      chrome.storage.sync.set({ autoOpen: this.set.autoOpen });
    });
    this.D.setHw.addEventListener('change', e => {
      this.hideWatched = e.target.checked;
      this.D.btnHw.classList.toggle('active', this.hideWatched);
      this.D.btnHw.setAttribute('aria-pressed', String(this.hideWatched));
      chrome.storage.sync.set({ hideWatched: this.hideWatched });
      this.updateUI();
    });
    this.D.setNotif.addEventListener('change', e => {
      this.set.notifications = e.target.checked;
      chrome.storage.sync.set({ notifications: this.set.notifications });
    });

    this.D.btnCw.addEventListener('click', () => this.clearWatched());
    this.D.btnCd.addEventListener('click', () => this.clearCache());

    // Player Modal Controls
    this.D.closePlayer?.addEventListener('click', () => this.closePlayerModal());
    this.D.playerBackdrop?.addEventListener('click', () => this.closePlayerModal());
    this.D.playerPip?.addEventListener('click', () => this.openInDocumentPiP());
    this.D.playerOpenTab?.addEventListener('click', () => {
      const targetUrl = this.safeUrl(this.currentPlayingVideo?.url);
      if (targetUrl) {
        chrome.tabs.create({ url: targetUrl, active: true });
        this.closePlayerModal();
      }
    });

    // AI Modal Controls
    this.D.closeAi?.addEventListener('click', () => this.toggleAIModal(false));
    this.D.aiBackdrop?.addEventListener('click', () => this.toggleAIModal(false));
    this.D.aiCopyBtn?.addEventListener('click', () => this.copyAISummary());
    this.D.aiPlayBtn?.addEventListener('click', () => {
      if (this.currentAIVideo) {
        this.toggleAIModal(false);
        this.openPlayerModal(this.currentAIVideo);
      }
    });

    // Channel chips click
    this.D.chipScroll.addEventListener('click', e => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      this.activeChannelChip = chip.dataset.chip;
      this.D.chipScroll.querySelectorAll('.chip').forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
      this.updateUI();
    });

    // Image fallback & animated WebP error recovery
    this.D.feed.addEventListener('error', e => {
      const img = e.target;
      if (!img || img.tagName !== 'IMG') return;
      if (img.src.includes('/an_webp/')) {
        img.dataset.noAnim = '1';
        const staticSrc = this.safeUrl(img.dataset.staticSrc);
        if (staticSrc && img.src !== staticSrc) {
          img.src = staticSrc;
          return;
        }
      }
      if (img.dataset.fallbackApplied !== '1') {
        img.dataset.fallbackApplied = '1';
        img.src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect fill="%23272727" width="16" height="9"/></svg>';
      }
    }, true);

    // Delegated Feed clicks
    this.D.feed.addEventListener('click', e => {
      const target = e.target;

      if (target.closest('.clear-filters-btn')) {
        this.timeFilter = 'all';
        this.contentFilter = 'all';
        this.hideWatched = false;
        this.D.fTime.value = 'all';
        if (this.D.fContent) this.D.fContent.value = 'all';
        this.D.btnHw.classList.remove('active');
        this.D.btnHw.setAttribute('aria-pressed', 'false');
        this.D.setHw.checked = false;
        chrome.storage.sync.set({ timeFilter: 'all', contentFilter: 'all', hideWatched: false });
        this.activeChannelChip = 'all';
        this.searchQuery = '';
        this.D.search.value = '';
        this.updateUI();
        return;
      }

      if (target.closest('.scan-now-btn')) {
        this.checkNow();
        return;
      }

      const playBtn = target.closest('.play-action');
      if (playBtn) {
        e.stopPropagation();
        const card = playBtn.closest('.card');
        this.openPlayerModal({
          id: playBtn.dataset.id,
          url: card?.dataset.url,
          title: card?.querySelector('.card-title')?.textContent || 'Playing Video',
        });
        return;
      }

      const aiBtn = target.closest('.ai-action');
      if (aiBtn) {
        e.stopPropagation();
        const card = aiBtn.closest('.card');
        this.openAISummary({
          id: aiBtn.dataset.id,
          url: card?.dataset.url,
          title: card?.querySelector('.card-title')?.textContent || 'Video',
          channelTitle: card?.dataset.channelTitle || '',
          thumbnail: card?.querySelector('.card-thumb img')?.dataset.staticSrc || card?.querySelector('.card-thumb img')?.src || '',
        });
        return;
      }

      const wlBtn = target.closest('.wl-action');
      if (wlBtn) {
        e.stopPropagation();
        this.toggleWatchLater(wlBtn);
        return;
      }

      const watchedBtn = target.closest('.watched-action');
      if (watchedBtn) {
        e.stopPropagation();
        this.toggleWatched(watchedBtn);
        return;
      }

      const chLink = target.closest('.card-channel') || target.closest('.swimlane-title');
      if (chLink) {
        e.stopPropagation();
        const url = this.safeUrl(chLink.dataset.channelUrl);
        if (url) {
          chrome.tabs.create({ url, active: true });
        } else if (chLink.dataset.channel) {
          this.activeChannelChip = chLink.dataset.channel;
          this.updateUI();
        }
        return;
      }

      const card = target.closest('.card');
      if (card && !card.classList.contains('skeleton') && card.dataset.id) {
        this.openVideoFromCard(card);
      }
    });
  }

  switchView(vw) {
    if (this.view === vw) return;
    this.view = vw;
    this.D.tabCh.classList.toggle('active', vw === 'channels');
    this.D.tabWl.classList.toggle('active', vw === 'watchLater');
    this.D.tabWv.classList.toggle('active', vw === 'watched');
    this.D.tabCh.setAttribute('aria-selected', String(vw === 'channels'));
    this.D.tabWl.setAttribute('aria-selected', String(vw === 'watchLater'));
    this.D.tabWv.setAttribute('aria-selected', String(vw === 'watched'));

    // Controls visibility
    const isCh = vw === 'channels';
    this.D.fTime.style.display = isCh ? 'inline-block' : 'none';
    if (this.D.fContent) this.D.fContent.style.display = isCh ? 'inline-block' : 'none';
    this.D.btnHw.style.display = isCh ? 'inline-flex' : 'none';
    this.D.viewSwimlane.style.display = isCh ? 'inline-flex' : 'none';

    this.updateUI();
  }

  setupInfiniteScroll() {
    this.observer = new IntersectionObserver(entries => {
      if (entries[0].isIntersecting && this.getEffectiveViewMode() !== 'swimlane' && this.displayedCount < this.filteredVideos.length) {
        this.renderMore();
      }
    }, { rootMargin: '400px' });
    this.observer.observe(this.D.sentinel);
  }

  setupKeyboard() {
    document.addEventListener('keydown', e => {
      if (!this.D.settingsOverlay.classList.contains('hidden')) {
        if (e.key === 'Escape') { e.preventDefault(); this.toggleSettings(false); }
        return;
      }
      if (!this.D.playerModal.classList.contains('hidden')) {
        if (e.key === 'Escape') { e.preventDefault(); this.closePlayerModal(); }
        return;
      }
      if (!this.D.aiModal.classList.contains('hidden')) {
        if (e.key === 'Escape') { e.preventDefault(); this.toggleAIModal(false); }
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const active = document.activeElement;
      const isInput = ['INPUT', 'SELECT', 'TEXTAREA'].includes(active?.tagName) || !!active?.isContentEditable;
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;

      switch (key) {
        case '/':
          if (!isInput) {
            e.preventDefault();
            this.D.search.focus();
          }
          break;
        case 'Escape':
          if (active === this.D.search) {
            this.D.search.blur();
            if (this.D.search.value || this.searchQuery) {
              this.D.search.value = '';
              this.searchQuery = '';
              this.updateUI();
            }
          } else if (isInput) {
            active.blur();
          }
          break;
        case 'j':
        case 'ArrowDown':
          if (!isInput) { e.preventDefault(); this.moveFocus(1); }
          break;
        case 'k':
        case 'ArrowUp':
          if (!isInput) { e.preventDefault(); this.moveFocus(-1); }
          break;
        case 'Enter':
          if (!isInput) {
            if (active?.classList.contains('card') && active.dataset.id) {
              e.preventDefault();
              this.openVideoFromCard(active);
            } else if (active?.classList.contains('swimlane-title') && active.dataset.channel) {
              e.preventDefault();
              this.activeChannelChip = active.dataset.channel;
              this.updateUI();
            }
          }
          break;
        case 'p':
          if (!isInput) {
            const focused = this.getFocusedCard();
            if (focused?.dataset.id) {
              e.preventDefault();
              this.openPlayerModal({
                id: focused.dataset.id,
                url: focused.dataset.url,
                title: focused.querySelector('.card-title')?.textContent || 'Video'
              });
            }
          }
          break;
        case 's':
          if (!isInput) {
            const focused = this.getFocusedCard();
            if (focused?.dataset.id) {
              e.preventDefault();
              this.openAISummary({
                id: focused.dataset.id,
                url: focused.dataset.url,
                title: focused.querySelector('.card-title')?.textContent || 'Video',
                channelTitle: focused.dataset.channelTitle || '',
                thumbnail: focused.querySelector('.card-thumb img')?.dataset.staticSrc || ''
              });
            }
          }
          break;
        case 'w':
          if (!isInput) {
            const focused = this.getFocusedCard();
            const btn = focused?.querySelector('.wl-action');
            if (btn) { e.preventDefault(); this.toggleWatchLater(btn); }
          }
          break;
        case 'm':
          if (!isInput) {
            const focused = this.getFocusedCard();
            const btn = focused?.querySelector('.watched-action');
            if (btn) { e.preventDefault(); this.toggleWatched(btn); }
          }
          break;
        case 'r':
          if (!isInput) { e.preventDefault(); this.checkNow(); }
          break;
      }
    });
  }

  setupStorageListener() {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === 'announce' && msg.message) {
        this.toast(msg.message, 'info');
      }
    });

    chrome.storage.onChanged.addListener(async (changes, area) => {
      if (area === 'local') {
        if (changes.lastManualCheck) {
          const val = changes.lastManualCheck.newValue;
          if (typeof val === 'number' && Number.isFinite(val)) {
            this.lastManualCheck = val;
            if (this.timeFilter === 'sincelastvisit' && !changes.channelResults && !this.checking) {
              this.updateUI();
            }
          }
        }
        if (changes.channelResults) {
          if (!this.checking) {
            await this.loadData();
            this.updateUI();
            this.updateStatus();
          }
        } else if (changes.watchedVideos || changes.watchLaterVideos) {
          await this.loadData();
          if (this.view === 'channels' && !this.hideWatched) {
            this.syncVisibleCardsState();
            this.updateStats();
          } else {
            this.updateUI();
          }
        }
      }
      if (area === 'sync') {
        if (changes.timeFilter) {
          const v = changes.timeFilter.newValue;
          const nv = VALID_SETTINGS.timeFilter.has(v) ? v : '1month';
          if (nv !== this.timeFilter) {
            this.timeFilter = nv;
            this.D.fTime.value = nv;
            this.updateUI();
          }
        }
        if (changes.contentFilter && this.D.fContent) {
          const v = changes.contentFilter.newValue;
          const nv = VALID_SETTINGS.contentFilter.has(v) ? v : 'all';
          if (nv !== this.contentFilter) {
            this.contentFilter = nv;
            this.D.fContent.value = nv;
            this.updateUI();
          }
        }
        if (changes.hideWatched) {
          const nv = !!changes.hideWatched.newValue;
          if (nv !== this.hideWatched) {
            this.hideWatched = nv;
            this.D.btnHw.classList.toggle('active', nv);
            this.D.btnHw.setAttribute('aria-pressed', String(nv));
            this.D.setHw.checked = nv;
            this.updateUI();
          }
        }
        if (changes.feedSort) {
          const v = changes.feedSort.newValue;
          const nv = VALID_SETTINGS.feedSort.has(v) ? v : 'activity';
          if (nv !== this.sortMode) {
            this.sortMode = nv;
            this.D.fSort.value = nv;
            this.updateUI();
          }
        }
        if (changes.feedViewMode) {
          const v = changes.feedViewMode.newValue;
          const nv = VALID_SETTINGS.feedViewMode.has(v) ? v : 'grid';
          if (nv !== this.viewMode) {
            this.viewMode = nv;
            this.updateViewModeButtons();
            this.updateUI();
          }
        }
        if (changes.checkInterval) {
          const v = Number(changes.checkInterval.newValue);
          this.set.checkInterval = VALID_SETTINGS.checkInterval.has(v) ? v : 15;
          this.D.setInt.value = String(this.set.checkInterval);
        }
        if (changes.autoOpen) {
          const v = changes.autoOpen.newValue;
          this.set.autoOpen = VALID_SETTINGS.autoOpen.has(v) ? v : 'current';
          this.D.setOpen.value = this.set.autoOpen;
        }
        if (changes.notifications) {
          this.set.notifications = !!changes.notifications.newValue;
          this.D.setNotif.checked = this.set.notifications;
        }
        if (changes.bookmarkFolder) {
          this.bookmarkFolder = (typeof changes.bookmarkFolder.newValue === 'string' && changes.bookmarkFolder.newValue.trim())
            ? changes.bookmarkFolder.newValue.trim()
            : 'Vid';
          if (this.D.setFolder) this.D.setFolder.value = this.bookmarkFolder;
        }
      }
    });
  }

  syncVisibleCardsState() {
    this.D.wlBadge.textContent = this.watchLaterList.length;
    this.D.wvBadge.textContent = Object.keys(this.watchedVideos).length;
    for (const card of this.D.feed.querySelectorAll('.card:not(.skeleton)')) {
      const id = card.dataset.id;
      if (!id) continue;
      const isWatched = !!this.watchedVideos[id];
      const inWL = this.watchLaterMap.has(id);
      card.classList.toggle('watched-card', isWatched);
      const wBtn = card.querySelector('.watched-action');
      if (wBtn) {
        wBtn.classList.toggle('is-active', isWatched);
        const wLabel = `${isWatched ? 'Unmark' : 'Mark'} Watched`;
        wBtn.title = wLabel;
        wBtn.setAttribute('aria-label', wLabel);
      }
      const wlBtn = card.querySelector('.wl-action');
      if (wlBtn) {
        wlBtn.classList.toggle('is-active', inWL);
        const wlLabel = `${inWL ? 'Remove from' : 'Add to'} Watch Later`;
        wlBtn.title = wlLabel;
        wlBtn.setAttribute('aria-label', wlLabel);
      }
    }
  }

  // ─── Card Focus Navigation ────────────────────────────────

  getFocusedCard() {
    return document.activeElement?.closest('#feed .card:not(.skeleton)') || null;
  }

  moveFocus(dir) {
    const cards = [...this.D.feed.querySelectorAll('.card:not(.skeleton)')];
    if (!cards.length) return;
    const current = cards.indexOf(this.getFocusedCard());
    const next = Math.max(0, Math.min(cards.length - 1, current + dir));
    cards[next]?.focus();
    cards[next]?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  // ─── Video Actions ────────────────────────────────────────

  openVideoFromCard(card) {
    const id = card.dataset.id;
    const url = this.safeUrl(card.dataset.url) || (this.isValidVideoId(id) ? `https://www.youtube.com/watch?v=${encodeURIComponent(id)}` : '');
    if (this.set.autoOpen === 'modal') {
      this.openPlayerModal({
        id,
        url,
        title: card.querySelector('.card-title')?.textContent || 'Playing Video'
      });
    } else if (url) {
      this.openVideo(url, id);
    }
  }

  markVideoWatchedLocally(videoId) {
    if (!videoId || this.watchedVideos[videoId]) return;
    this.watchedVideos[videoId] = Date.now();
    chrome.runtime.sendMessage({ action: 'markVideoWatched', videoId }).catch(() => {});
    const card = this.D.feed.querySelector(`.card[data-id="${CSS.escape(videoId)}"]`);
    if (card) {
      card.classList.add('watched-card');
      const wBtn = card.querySelector('.watched-action');
      if (wBtn) {
        wBtn.classList.add('is-active');
        wBtn.title = 'Unmark Watched';
        wBtn.setAttribute('aria-label', 'Unmark Watched');
      }
    }
    this.D.wvBadge.textContent = Object.keys(this.watchedVideos).length;
    this.updateStats();
  }

  async openVideo(url, videoId) {
    const targetUrl = this.safeUrl(url);
    if (!targetUrl) {
      this.toast('Invalid video URL', 'error');
      return;
    }

    this.markVideoWatchedLocally(videoId);

    try {
      if (this.set.autoOpen === 'current') {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab?.id) await chrome.tabs.update(tab.id, { url: targetUrl });
      } else {
        await chrome.tabs.create({ url: targetUrl, active: this.set.autoOpen !== 'background' });
      }
    } catch {
      this.toast('Failed to open video tab', 'error');
    }
  }

  openPlayerModal(video) {
    if (!video || !this.isValidVideoId(video.id)) {
      this.toast('Cannot play video: invalid video ID', 'error');
      return;
    }
    this.lastModalOpener = document.activeElement;
    const fallbackUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(video.id)}`;
    this.currentPlayingVideo = {
      ...video,
      url: this.safeUrl(video.url) || fallbackUrl
    };
    this.D.playerTitle.textContent = video.title || 'Playing Video';
    this.D.playerIframe.src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(video.id)}?autoplay=1`;
    this.D.playerModal.classList.remove('hidden');
    this.D.closePlayer?.focus();

    this.markVideoWatchedLocally(video.id);
  }

  closePlayerModal() {
    this.D.playerIframe.src = 'about:blank';
    this.D.playerModal.classList.add('hidden');
    this.currentPlayingVideo = null;
    if (this.lastModalOpener && typeof this.lastModalOpener.focus === 'function' && this.lastModalOpener.isConnected) {
      this.lastModalOpener.focus();
    }
    this.lastModalOpener = null;
  }

  async openInDocumentPiP() {
    if (!this.currentPlayingVideo || !this.isValidVideoId(this.currentPlayingVideo.id)) return;
    const { id, title } = this.currentPlayingVideo;

    if ('documentPictureInPicture' in window) {
      try {
        const pipWindow = await window.documentPictureInPicture.requestWindow({
          width: 560,
          height: 315,
        });

        const doc = pipWindow.document;
        doc.title = title || 'Playing Video';
        const style = doc.createElement('style');
        style.textContent = 'body{margin:0;background:#000;overflow:hidden;display:flex;align-items:center;justify-content:center;height:100vh;}iframe{width:100%;height:100%;border:none;}';
        doc.head.appendChild(style);

        const iframe = doc.createElement('iframe');
        iframe.src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}?autoplay=1`;
        iframe.allow = 'autoplay; encrypted-media; picture-in-picture';
        iframe.allowFullscreen = true;
        iframe.referrerPolicy = 'strict-origin-when-cross-origin';
        doc.body.appendChild(iframe);

        this.closePlayerModal();
        this.toast('Playing in Document PiP window', 'info');
        return;
      } catch (e) {
        console.warn('PiP request failed:', e);
      }
    }

    // Fallback: open background tab
    chrome.tabs.create({ url: `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`, active: false });
    this.toast('Opened in background tab', 'info');
  }

  // ─── On-Device AI Summarizer ──────────────────────────────

  async openAISummary(video) {
    if (!video || !this.isValidVideoId(video.id)) {
      this.toast('Cannot summarize: invalid video ID', 'error');
      return;
    }

    const reqId = ++this.aiRequestId;
    this.lastModalOpener = document.activeElement;
    this.currentAIVideo = video;
    this.toggleAIModal(true);

    const safeThumb = this.safeThumbUrl(video.thumbnail, video.id);
    this.D.aiVideoPreview.innerHTML = `
      <img src="${this.esc(safeThumb)}" alt="">
      <div class="ai-preview-meta">
        <h3>${this.esc(video.title)}</h3>
        <span>${this.esc(video.channelTitle)}</span>
      </div>
    `;
    const previewImg = this.D.aiVideoPreview.querySelector('img');
    if (previewImg) {
      previewImg.addEventListener('error', () => {
        if (previewImg.dataset.fallbackApplied !== '1') {
          previewImg.dataset.fallbackApplied = '1';
          previewImg.src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect fill="%23272727" width="16" height="9"/></svg>';
        }
      });
    }

    if (this.aiLoaderDefaultHTML) {
      this.D.aiLoader.innerHTML = this.aiLoaderDefaultHTML;
    }
    this.D.aiError?.classList.add('hidden');
    this.D.aiLoader.classList.remove('hidden');
    this.D.aiResult.classList.add('hidden');
    this.D.aiCopyBtn.style.display = 'none';

    let session = null;
    try {
      const resp = await chrome.runtime.sendMessage({
        action: 'getVideoTranscript',
        videoId: video.id
      });
      if (reqId !== this.aiRequestId) return;

      const transcript = resp?.success ? resp.transcript : null;
      let coreSummary = '';
      let bullets = [];

      // Attempt Chrome Built-in AI (Prompt API / Gemini Nano)
      const lm = globalThis.LanguageModel || window.ai?.languageModel;
      if (lm?.create) {
        try {
          session = await lm.create({
            systemPrompt: "You are a concise video analyst. For the provided YouTube transcript or metadata, produce a 1-sentence Core Thesis and exactly 3 Key Takeaways."
          });
          if (reqId !== this.aiRequestId) return;

          const promptText = transcript
            ? `Transcript excerpt: "${transcript.slice(0, 3500)}". Summarize in 1 core sentence and 3 bullet points.`
            : `Title: "${video.title}", Channel: "${video.channelTitle}". Summarize key expectations in 1 sentence and 3 bullet points.`;

          const aiText = await session.prompt(promptText);
          if (reqId !== this.aiRequestId) return;
          const lines = (aiText || '').split('\n').map(l => l.trim()).filter(Boolean);

          coreSummary = (lines[0] || '')
            .replace(/^\*{0,2}core thesis:?\*{0,2}\s*/i, '')
            .replace(/^\*{0,2}summary:?\*{0,2}\s*/i, '')
            .trim();
          bullets = lines.slice(1)
            .map(l => l.replace(/^[-*•\d.)]+\s*/, '').trim())
            .filter(l => l && !/^(key takeaways|takeaways):?$/i.test(l))
            .slice(0, 3);
        } catch (aiErr) {
          console.warn('Chrome AI Prompt API encountered error, falling back:', aiErr);
        } finally {
          session?.destroy?.();
          session = null;
        }
      }

      // Smart heuristic fallback if AI not enabled or transcript limited
      if (!coreSummary) {
        if (transcript) {
          const sentences = transcript.split(/(?<=[.!?])\s+/).filter(s => s.trim().length > 25);
          coreSummary = sentences[0] ? sentences[0].trim() : `Summary for "${video.title}".`;
          bullets = [
            sentences[1] ? sentences[1].trim() : 'Comprehensive discussion of core concepts.',
            sentences[2] ? sentences[2].trim() : 'Practical demonstrations and walkthroughs.',
            sentences[3] ? sentences[3].trim() : 'Key takeaways, conclusions, and next steps.'
          ];
        } else {
          coreSummary = `Direct captions are disabled for this upload.`;
          bullets = [
            `Creator: ${video.channelTitle || 'Unknown'}`,
            `Video Title: "${video.title || 'Untitled'}"`,
            `💡 Enable Chrome Gemini Nano via chrome://flags/#prompt-api-for-gemini-nano for on-device summaries.`
          ];
        }
      }

      this.D.aiCoreTakeaway.textContent = coreSummary;
      this.D.aiBullets.innerHTML = bullets.map(b => `<li>${this.esc(b)}</li>`).join('');

      this.D.aiLoader.classList.add('hidden');
      this.D.aiResult.classList.remove('hidden');
      this.D.aiCopyBtn.style.display = 'inline-flex';
    } catch (e) {
      if (reqId !== this.aiRequestId) return;
      this.D.aiLoader.classList.add('hidden');
      if (this.D.aiError) {
        this.D.aiError.textContent = `Failed to generate summary: ${e?.message || 'Unknown error'}`;
        this.D.aiError.classList.remove('hidden');
      } else {
        this.D.aiLoader.classList.remove('hidden');
        this.D.aiLoader.innerHTML = `<p style="color:var(--accent-danger)">Failed to generate summary: ${this.esc(e?.message || 'Unknown error')}</p>`;
      }
    } finally {
      session?.destroy?.();
    }
  }

  toggleAIModal(show) {
    this.D.aiModal.classList.toggle('hidden', !show);
    if (show) {
      this.D.closeAi?.focus();
    } else {
      this.aiRequestId++;
      this.currentAIVideo = null;
      if (this.lastModalOpener && typeof this.lastModalOpener.focus === 'function' && this.lastModalOpener.isConnected) {
        this.lastModalOpener.focus();
      }
      this.lastModalOpener = null;
    }
  }

  copyAISummary() {
    const title = this.currentAIVideo?.title || 'YouTube Video';
    const core = this.D.aiCoreTakeaway.textContent;
    const bullets = Array.from(this.D.aiBullets.querySelectorAll('li')).map(li => `• ${li.textContent}`).join('\n');
    const text = `**${title}**\n\n${core}\n\n${bullets}`;

    navigator.clipboard.writeText(text).then(() => {
      this.toast('Summary copied to clipboard!', 'success');
    }).catch(() => {
      this.toast('Copy failed', 'error');
    });
  }

  // ─── Watch Later & Watched Toggles ────────────────────────

  async toggleWatchLater(btn) {
    const id = btn.dataset.id;
    if (!id) return;
    btn.disabled = true;
    try {
      if (this.watchLaterMap.has(id)) {
        const res = await chrome.runtime.sendMessage({ action: 'removeFromWatchLater', videoId: id });
        this.assertSendSuccess(res, 'Failed to remove from Watch Later');
        this.watchLaterMap.delete(id);
        this.watchLaterList = this.watchLaterList.filter(v => v.id !== id);
        btn.classList.remove('is-active');
        btn.title = 'Add to Watch Later';
        btn.setAttribute('aria-label', btn.title);
        this.toast('Removed from Watch Later', 'info');
      } else {
        const card = btn.closest('.card');
        const existingMeta = this.allChannelVideos.find(item => item.id === id);
        const safeVideoUrl = this.safeUrl(existingMeta?.url || card?.dataset.url) || (this.isValidVideoId(id) ? `https://www.youtube.com/watch?v=${encodeURIComponent(id)}` : '');
        const video = {
          id,
          url: safeVideoUrl,
          title: existingMeta?.title || card?.querySelector('.card-title')?.textContent || '',
          channelTitle: existingMeta?.channelTitle || card?.dataset.channelTitle || '',
          published: existingMeta?.published || card?.querySelector('.card-stats')?.textContent || '',
          thumbnail: this.safeThumbUrl(existingMeta?.thumbnail || card?.querySelector('.card-thumb img')?.dataset.staticSrc || card?.querySelector('.card-thumb img')?.src, id),
        };
        const res = await chrome.runtime.sendMessage({ action: 'addToWatchLater', video });
        this.assertSendSuccess(res, 'Failed to add to Watch Later');
        const storedItem = res?.item || video;
        this.watchLaterMap.set(id, storedItem);
        if (!this.watchLaterList.some(v => v.id === id)) {
          this.watchLaterList.unshift(storedItem);
        }
        btn.classList.add('is-active');
        btn.title = 'Remove from Watch Later';
        btn.setAttribute('aria-label', btn.title);
        this.toast('Added to Watch Later', 'success');
      }
      this.D.wlBadge.textContent = this.watchLaterList.length;
      if (this.view === 'watchLater') this.updateUI();
    } catch { this.toast('Action failed', 'error'); }
    finally { btn.disabled = false; }
  }

  async toggleWatched(btn) {
    const id = btn.dataset.id;
    if (!id) return;
    const card = btn.closest('.card');
    btn.disabled = true;
    try {
      const local = await chrome.storage.local.get(['watchedVideos']);
      const fresh = (local.watchedVideos && typeof local.watchedVideos === 'object' && !Array.isArray(local.watchedVideos))
        ? { ...local.watchedVideos }
        : {};
      if (fresh[id] || this.watchedVideos[id]) {
        delete fresh[id];
        this.watchedVideos = fresh;
        card?.classList.remove('watched-card');
        btn.classList.remove('is-active');
        btn.title = 'Mark Watched';
        btn.setAttribute('aria-label', btn.title);
        await chrome.storage.local.set({ watchedVideos: fresh });
      } else {
        fresh[id] = Date.now();
        this.watchedVideos = fresh;
        card?.classList.add('watched-card');
        btn.classList.add('is-active');
        btn.title = 'Unmark Watched';
        btn.setAttribute('aria-label', btn.title);
        await chrome.storage.local.set({ watchedVideos: fresh });
      }
      this.D.wvBadge.textContent = Object.keys(this.watchedVideos).length;
      if (this.view === 'watched' || this.hideWatched) this.updateUI();
      else this.updateStats();
    } catch { this.toast('Action failed', 'error'); }
    finally { btn.disabled = false; }
  }

  async checkNow() {
    if (this.checking) return;
    this.checking = true;
    this.D.btnCheck.classList.add('checking');
    this.D.btnCheck.disabled = true;
    this.updateStatus('Checking...', 'checking');

    try {
      const res = await chrome.runtime.sendMessage({ action: 'checkNow' });
      this.assertSendSuccess(res, 'Check failed');
      await this.loadData();
      this.updateUI();
      this.toast('Feed refreshed!', 'success');
    } catch {
      this.toast('Check failed', 'error');
    } finally {
      this.checking = false;
      this.D.btnCheck.classList.remove('checking');
      this.D.btnCheck.disabled = false;
      this.updateStatus();
    }
  }

  toggleSettings(show) {
    if (show) {
      this.lastModalOpener = document.activeElement;
      this.D.settingsOverlay.classList.remove('hidden');
      this.populateFolderSuggestions();
      this.D.closeSettings?.focus();
    } else {
      this.D.settingsOverlay.classList.add('hidden');
      if (this.lastModalOpener && typeof this.lastModalOpener.focus === 'function' && this.lastModalOpener.isConnected) {
        this.lastModalOpener.focus();
      }
      this.lastModalOpener = null;
    }
  }

  async clearWatched() {
    if (!confirm('Clear all watched history?')) return;
    try {
      const res = await chrome.runtime.sendMessage({ action: 'clearWatchedVideos' });
      this.assertSendSuccess(res, 'Failed to clear watched history');
      this.watchedVideos = {};
      this.D.wvBadge.textContent = '0';
      this.updateUI();
      this.toast('Watched history cleared', 'success');
    } catch { this.toast('Failed', 'error'); }
  }

  async clearCache() {
    if (!confirm('Clear video cache? Data will refresh on next check.')) return;
    try {
      const res = await chrome.runtime.sendMessage({ action: 'clearCache' });
      this.assertSendSuccess(res, 'Failed to clear cache');
      this.toast('Cache cleared', 'success');
    } catch { this.toast('Failed', 'error'); }
  }

  async updateStatus(txt = null, type = 'normal') {
    if (txt) {
      this.D.stText.textContent = txt;
      this.D.ind.className = `indicator ${type}`;
      return;
    }
    try {
      const r = await chrome.runtime.sendMessage({ action: 'getStatus' });
      if (!r) throw new Error('No status');
      if (r.lastCheck) {
        const ago = Math.max(0, Math.floor((Date.now() - r.lastCheck) / 60000));
        this.D.stText.textContent = `Last check: ${ago < 1 ? 'just now' : ago + 'm ago'}`;
        this.D.ind.className = `indicator ${r.lastCheckSuccess ? '' : 'error'}`;
      } else {
        this.D.stText.textContent = 'Never checked';
        this.D.ind.className = 'indicator';
      }
    } catch {
      this.D.stText.textContent = 'Status unknown';
      this.D.ind.className = 'indicator error';
    }
  }

  esc(s) {
    if (s === null || s === undefined) return '';
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  toast(msg, type = 'success') {
    document.querySelector('.toast')?.remove();
    const t = document.createElement('div');
    t.className = `toast ${type}`;
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 2500);
  }
}

document.addEventListener('DOMContentLoaded', () => { window.feedApp = new FeedApp(); });
