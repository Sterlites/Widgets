const THUMB_FALLBACK = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect fill="#2a2c33" width="16" height="9"/></svg>');

document.addEventListener('DOMContentLoaded', () => { window.popup = new Popup(); });
window.addEventListener('beforeunload', () => window.popup?.destroy());

chrome.storage.onChanged.addListener((c, area) => {
  if (!window.popup || window.popup.destroyed) return;
  if (area === 'local' && (c.channelResults || c.watchedVideos || c.watchLaterVideos || c.lastManualCheck)) {
    requestAnimationFrame(() => window.popup.refreshData());
  }
  if (area === 'sync' && (c.hideWatched || c.timeFilter || c.notifications || c.autoOpen || c.mutedChannels || c.checkInterval || c.bookmarkFolder)) {
    requestAnimationFrame(async () => {
      await window.popup.loadSettings();
      window.popup.updateUI();
    });
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'announce' && window.popup && !window.popup.destroyed) {
    window.popup.toast(msg.message || '', 'success');
  }
});

class Popup {
  constructor() {
    this.cacheDOM();
    this.set = {};
    this.chRes = [];
    this.fltRes = [];
    this.wl = [];
    this.wv = {};
    this.wlMap = new Map();
    this.view = 'channels';
    this.sort = 'activity';
    this.tf = '1day';
    this.hideW = false;
    this.bookmarkFolder = 'Vid';
    this.srchQ = '';
    this.lastManualCheck = 0;
    this.checking = false;
    this.checkingChannels = new Set();
    this.destroyed = false;
    this.statInt = null;
    this.srchDeb = null;
    this.updSched = false;
    this.allExp = false;
    this.presStates = true;
    this.mutedCh = new Set();
    this.wlSort = 'added';
    this.wlSel = new Set();
    this.wvSort = 'watched';
    this.wvSel = new Set();
    this._wvLock = Promise.resolve();
    this._muteLock = Promise.resolve();
    this.init();
  }

  cacheDOM() {
    const D = document, g = id => D.getElementById(id);
    this.D = {
      res: g('res'), sbar: g('s-bar'), sCh: g('s-ch'), sNew: g('s-new'), sTotal: g('s-total'),
      stText: g('st-text'), ind: g('ind'), tabCh: g('tab-ch'), tabWl: g('tab-wl'), tabWv: g('tab-wv'),
      btnCheck: g('btn-check'), fTime: g('f-time'), fSort: g('f-sort'), fSearch: g('f-search'),
      fHwCb: g('f-hw-cb'), btnCw: g('btn-cw'), setCd: g('set-cd'), setInt: g('set-int'),
      setFolder: g('set-folder'), setNotif: g('set-notif'), setOpen: g('set-open'),
      controlSet: [g('filter-controls')], btnSettings: g('btn-settings'),
      settingsPanel: g('settings-panel'), btnToggleAll: g('btn-toggle-all'), btnFeed: g('btn-feed')
    };
  }

  async init() {
    this.loading('Initializing...');
    await this.loadSettings();
    await this.refreshData(true);
    if (this.destroyed) return;
    this.setupEvt();
    this.updStatus();
    this.statInt = setInterval(() => !this.checking && this.updStatus(), 3e4);
  }

  storeStates() {
    if (!this.presStates) return {};
    const chs = this.D.res.querySelectorAll('.ch');
    const sts = {};
    chs.forEach(ch => {
      const key = ch.dataset.channelUrl || ch.querySelector('.ch-t')?.textContent;
      if (key) sts[key] = !ch.classList.contains('collapsed');
    });
    return sts;
  }

  restoreStates(sts) {
    if (!this.presStates) return;
    const chs = this.D.res.querySelectorAll('.ch');
    chs.forEach(ch => {
      const key = ch.dataset.channelUrl || ch.querySelector('.ch-t')?.textContent;
      if (sts && key && sts[key] !== undefined) {
        ch.classList.toggle('collapsed', !sts[key]);
      } else if (this.allExp) {
        ch.classList.remove('collapsed');
      }
    });
    this.allExp = chs.length > 0 && [...chs].every(c => !c.classList.contains('collapsed'));
  }

  async refreshData(upd = true) {
    await Promise.all([this.loadWV(), this.loadWL(), this.loadChRes()]);
    this.pruneSelections();
    if (upd) this.updateUI();
  }

  pruneSelections() {
    for (const id of this.wlSel) {
      if (!this.wlMap.has(id)) this.wlSel.delete(id);
    }
    for (const id of this.wvSel) {
      if (!this.wv[id]) this.wvSel.delete(id);
    }
  }

  async loadSettings() {
    const r = await chrome.storage.sync.get([
      'checkInterval', 'timeFilter', 'notifications', 'autoOpen',
      'hideWatched', 'mutedChannels', 'bookmarkFolder'
    ]);
    this.set = {
      checkInterval: r.checkInterval || 15,
      notifications: !!r.notifications,
      autoOpen: r.autoOpen || 'current'
    };
    this.tf = r.timeFilter || '1day';
    this.hideW = !!r.hideWatched;
    this.bookmarkFolder = r.bookmarkFolder || 'Vid';
    this.mutedCh = new Set(Array.isArray(r.mutedChannels) ? r.mutedChannels : []);

    const { setInt, fTime, setNotif, fHwCb, setOpen, setFolder } = this.D;
    setInt.value = String(this.set.checkInterval);
    if ([...fTime.options].some(o => o.value === this.tf)) fTime.value = this.tf;
    else fTime.value = '1day';
    setNotif.checked = this.set.notifications;
    fHwCb.checked = this.hideW;
    if ([...setOpen.options].some(o => o.value === this.set.autoOpen)) setOpen.value = this.set.autoOpen;
    else setOpen.value = 'current';
    if (setFolder) setFolder.value = this.bookmarkFolder;
  }

  async loadWV() {
    try {
      const r = await chrome.runtime.sendMessage({ action: 'getWatchedVideos' });
      this.wv = r?.success ? (r.watchedVideos || {}) : ((await chrome.storage.local.get('watchedVideos')).watchedVideos || {});
    } catch {
      this.wv = (await chrome.storage.local.get('watchedVideos')).watchedVideos || {};
    }
  }

  async loadWL() {
    try {
      const r = await chrome.runtime.sendMessage({ action: 'getWatchLater' });
      this.wl = r?.success ? (r.list || []) : ((await chrome.storage.local.get('watchLaterVideos')).watchLaterVideos || []);
    } catch {
      this.wl = (await chrome.storage.local.get('watchLaterVideos')).watchLaterVideos || [];
    }
    this.wlMap = new Map(this.wl.map(v => [v.id, v]));
  }

  async loadChRes() {
    const local = await chrome.storage.local.get(['channelResults', 'lastManualCheck']);
    this.chRes = Array.isArray(local.channelResults) ? local.channelResults : [];
    this.lastManualCheck = local.lastManualCheck || 0;
  }

  setupEvt() {
    const {
      btnCheck, fTime, fSort, fHwCb, fSearch, tabCh, tabWl, tabWv,
      btnSettings, btnToggleAll, res, btnCw, setCd, setInt, setNotif, setOpen
    } = this.D;

    btnCheck.addEventListener('click', () => this.checkNow());
    if (this.D.btnFeed) this.D.btnFeed.addEventListener('click', () => this.openFeed());

    res.addEventListener('error', e => {
      if (e.target && e.target.tagName === 'IMG' && !e.target.dataset.fallbackApplied) {
        e.target.dataset.fallbackApplied = '1';
        e.target.src = THUMB_FALLBACK;
      }
    }, true);

    fTime.addEventListener('change', e => this.handleFilt('timeFilter', e.target.value));
    fSort.addEventListener('change', e => { this.sort = e.target.value; this.updateUI(); });
    fHwCb.addEventListener('change', e => this.handleFilt('hideWatched', e.target.checked));
    fSearch.addEventListener('input', e => {
      clearTimeout(this.srchDeb);
      this.srchDeb = setTimeout(() => {
        this.srchQ = e.target.value.trim().toLowerCase();
        this.updateUI();
      }, 150);
    });

    tabCh.addEventListener('click', () => this.switchView('channels'));
    tabWl.addEventListener('click', () => this.switchView('watchLater'));
    tabWv.addEventListener('click', () => this.switchView('watched'));
    btnSettings.addEventListener('click', () => this.toggleSettings());
    btnToggleAll.addEventListener('click', () => this.toggleAll());

    res.addEventListener('click', e => {
      const t = e.target;
      if (t.closest('.btn.remove-selected')) { this.rmSelWL(); return; }
      if (t.closest('.btn.remove-selected-wv')) { this.rmSelWV(); return; }

      if (t.closest('.wv-item')) {
        const wvItem = t.closest('.wv-item');
        if (t.closest('.btn.primary')) this.openVid(wvItem.dataset.url);
        else if (t.closest('.btn.unmark')) this.unmarkW(wvItem.dataset.id, true);
        return;
      }
      if (t.closest('.wl-item')) {
        const wlItem = t.closest('.wl-item');
        if (t.closest('.btn.primary')) this.openVid(wlItem.dataset.url);
        else if (t.closest('.btn.remove')) this.rmWL(wlItem.dataset.id, true);
        return;
      }

      const vidBtn = t.closest('.vid-btn');
      if (vidBtn) {
        if (vidBtn.classList.contains('wl')) this.toggleWLSel(vidBtn);
        else if (vidBtn.classList.contains('watched')) this.toggleWSel(vidBtn);
        return;
      }

      const ch = t.closest('.ch');
      if (ch) {
        const hBtn = t.closest('.ch-btn');
        if (hBtn) {
          const url = ch.dataset.channelUrl;
          const title = ch.querySelector('.ch-t')?.textContent || '';
          if (hBtn.classList.contains('open')) this.openCh(url);
          else if (hBtn.classList.contains('check')) this.checkChNow({ url, title }, hBtn);
          else if (hBtn.classList.contains('mute')) this.toggleMute(url, hBtn);
          return;
        }
      }

      const vidEl = t.closest('.vid');
      if (vidEl && !t.closest('.vid-a')) {
        this.openVid(vidEl.dataset.url);
        return;
      }

      const chH = t.closest('.ch-h');
      if (chH && !t.closest('.vid')) {
        chH.parentElement.classList.toggle('collapsed');
        const chs = this.D.res.querySelectorAll('.ch');
        this.allExp = chs.length > 0 && [...chs].every(c => !c.classList.contains('collapsed'));
        this.updToggleBtn();
      }
    });

    btnCw.addEventListener('click', () => this.clearWV());
    if (setCd) setCd.addEventListener('click', () => this.clearData());
    setInt.addEventListener('change', e => {
      const v = parseInt(e.target.value, 10);
      if (Number.isFinite(v) && v > 0) this.saveSetting('checkInterval', v);
    });
    if (this.D.setFolder) {
      this.D.setFolder.addEventListener('change', e => {
        const val = e.target.value.trim() || 'Vid';
        e.target.value = val;
        this.bookmarkFolder = val;
        this.saveSetting('bookmarkFolder', val);
        this.toast(`Monitoring folder: ${val}`, 'success');
        this.updateUI();
      });
    }
    setNotif.addEventListener('change', e => this.saveSetting('notifications', e.target.checked));
    setOpen.addEventListener('change', e => this.saveSetting('autoOpen', e.target.value));

    res.addEventListener('change', e => {
      const t = e.target;
      if (t.classList.contains('wl-select')) {
        const id = t.closest('.wl-item')?.dataset.id;
        if (!id) return;
        if (t.checked) this.wlSel.add(id);
        else this.wlSel.delete(id);
        this.updWLTool();
      }
      if (t.id === 'wl-sort') { this.wlSort = t.value; this.renderWL(); }
      if (t.id === 'wl-select-all') {
        const all = t.checked;
        this.wlSel.clear();
        if (all) this.wl.forEach(v => this.wlSel.add(v.id));
        this.renderWL();
      }
      if (t.classList.contains('wv-select')) {
        const id = t.closest('.wv-item')?.dataset.id;
        if (!id) return;
        if (t.checked) this.wvSel.add(id);
        else this.wvSel.delete(id);
        this.updWVTool();
      }
      if (t.id === 'wv-sort') { this.wvSort = t.value; this.renderWV(); }
      if (t.id === 'wv-select-all') {
        const all = t.checked;
        this.wvSel.clear();
        if (all) this.getWVList().forEach(v => this.wvSel.add(v.id));
        this.renderWV();
      }
    });
  }

  toggleSettings() {
    const hidden = this.D.settingsPanel.classList.toggle('hidden');
    this.D.btnSettings.setAttribute('aria-expanded', String(!hidden));
  }

  toggleAll() {
    const chs = this.D.res.querySelectorAll('.ch');
    this.allExp = !this.allExp;
    chs.forEach(ch => ch.classList.toggle('collapsed', !this.allExp));
    this.updToggleBtn();
  }

  updToggleBtn() {
    const btn = this.D.btnToggleAll;
    const expI = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" width="16" height="16"><path fill-rule="evenodd" d="M4.25 5.5a.75.75 0 0 0-.75.75v8.5c0 .414.336.75.75.75h8.5a.75.75 0 0 0 .75-.75v-8.5a.75.75 0 0 0-.75-.75h-8.5zm0-1.5A2.25 2.25 0 0 0 2 6.25v8.5A2.25 2.25 0 0 0 4.25 17h8.5A2.25 2.25 0 0 0 15 14.75v-8.5A2.25 2.25 0 0 0 12.75 4h-8.5zM8 6a.75.75 0 0 1 .75.75v2.25H11a.75.75 0 0 1 0 1.5H8.75v2.25a.75.75 0 0 1-1.5 0v-2.25H5a.75.75 0 0 1 0-1.5h2.25V6.75A.75.75 0 0 1 8 6z" clip-rule="evenodd"></path></svg> Expand All';
    const colI = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" width="16" height="16"><path fill-rule="evenodd" d="M4.25 5.5a.75.75 0 0 0-.75.75v8.5c0 .414.336.75.75.75h8.5a.75.75 0 0 0 .75-.75v-8.5a.75.75 0 0 0-.75-.75h-8.5zm0-1.5A2.25 2.25 0 0 0 2 6.25v8.5A2.25 2.25 0 0 0 4.25 17h8.5A2.25 2.25 0 0 0 15 14.75v-8.5A2.25 2.25 0 0 0 12.75 4h-8.5zM5 9.25a.75.75 0 0 1 .75-.75h5.5a.75.75 0 0 1 0 1.5h-5.5A.75.75 0 0 1 5 9.25z" clip-rule="evenodd"></path></svg> Collapse All';
    btn.innerHTML = this.allExp ? colI : expI;
  }

  handleFilt(key, val) {
    if (key === 'timeFilter') this.tf = val;
    else if (key === 'hideWatched') this.hideW = val;
    this[key] = val;
    chrome.storage.sync.set({ [key]: val });
    this.updateUI();
  }

  saveSetting(key, val) {
    this.set[key] = val;
    chrome.storage.sync.set({ [key]: val });
  }

  switchView(vw) {
    if (this.view === vw) return;
    this.view = vw;
    const isCh = vw === 'channels', isWL = vw === 'watchLater', isWV = vw === 'watched';
    this.D.tabCh.classList.toggle('active', isCh);
    this.D.tabWl.classList.toggle('active', isWL);
    this.D.tabWv.classList.toggle('active', isWV);
    this.D.tabCh.setAttribute('aria-selected', String(isCh));
    this.D.tabWl.setAttribute('aria-selected', String(isWL));
    this.D.tabWv.setAttribute('aria-selected', String(isWV));
    this.D.controlSet.forEach(c => c.classList.toggle('hidden', !isCh));
    this.D.settingsPanel.classList.add('hidden');
    this.D.btnSettings.setAttribute('aria-expanded', 'false');
    this.updateUI();
  }

  getTimeCutoff() {
    if (this.tf === 'all') return 0;
    if (this.tf === 'sincelastvisit' || this.tf === 'lastcheck') {
      return this.lastManualCheck || (Date.now() - 864e5);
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
    return Date.now() - (mp[this.tf] || 864e5);
  }

  applyFilt() {
    const ts = this.getTimeCutoff();
    this.fltRes = this.chRes.map(ch => {
      if (!ch || ch.error) return null;
      let vids = (ch.totalVideos || []).map(v => ({
        ...v,
        pubTS: Number.isFinite(v.pubTS) ? v.pubTS : this.parsePT(v.published, v.discoveredAt || Date.now())
      })).filter(v => v.pubTS >= ts);

      if (this.hideW) vids = vids.filter(v => !this.wv[v.id]);

      if (this.srchQ) {
        const q = this.srchQ;
        const chMatch = (ch.channelTitle || '').toLowerCase().includes(q);
        const tMatchVids = vids.filter(v => (v.title || '').toLowerCase().includes(q));
        if (!chMatch) {
          vids = tMatchVids;
          if (vids.length === 0) return null;
        }
      }

      const newIds = new Set((ch.newVideos || []).map(nv => nv.id));
      const filteredNewCount = vids.filter(v => newIds.has(v.id)).length;
      return { ...ch, filteredVideos: vids, _newIds: newIds, _filteredNewCount: filteredNewCount };
    }).filter(ch => ch && ch.filteredVideos.length > 0);
  }

  updateUI() {
    if (this.updSched) return;
    this.updSched = true;
    requestAnimationFrame(() => {
      this.updSched = false;
      const sts = this.view === 'channels' ? this.storeStates() : null;
      this.applyFilt();
      if (this.view === 'channels') {
        this.renderCh();
        this.restoreStates(sts);
        this.updToggleBtn();
      } else if (this.view === 'watchLater') {
        this.renderWL();
      } else if (this.view === 'watched') {
        this.renderWV();
      }
      this.updStats();
    });
  }

  updStats() {
    const { sCh, sNew, sTotal } = this.D;
    sCh.textContent = this.fltRes.length;
    sNew.textContent = this.fltRes.reduce((s, c) => s + (c._filteredNewCount || 0), 0);
    sTotal.textContent = this.fltRes.reduce((s, c) => s + (c.filteredVideos?.length || 0), 0);
  }

  async updStatus(txt = null, typ = 'normal') {
    if (txt) {
      this.D.stText.textContent = txt;
      this.D.ind.className = `indicator ${typ}`;
      return;
    }
    try {
      const r = await chrome.runtime.sendMessage({ action: 'getStatus' });
      if (!r) throw new Error('No response');
      if (r.lastCheck) {
        const ago = Math.max(0, Math.floor((Date.now() - r.lastCheck) / 6e4));
        const lc = ago < 1 ? 'just now' : `${ago}m ago`;
        this.D.stText.textContent = `Last check: ${lc}`;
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

  async checkNow() {
    if (this.checking) return;
    this.checking = true;
    this.D.btnCheck.disabled = true;
    this.updStatus('Checking...', 'checking');
    try {
      const r = await chrome.runtime.sendMessage({ action: 'checkNow' });
      if (!r?.success) throw new Error(r?.error || 'Check failed');
      await this.refreshData();
      this.toast('Check complete', 'success');
    } catch {
      this.toast('Check failed', 'error');
    } finally {
      this.checking = false;
      this.D.btnCheck.disabled = false;
      this.updStatus();
    }
  }

  renderCh() {
    this.fltRes.sort((a, b) => {
      if (a.error && !b.error) return 1;
      if (b.error && !a.error) return -1;
      if (this.sort === 'new') return (b._filteredNewCount || 0) - (a._filteredNewCount || 0);
      if (this.sort === 'views') {
        return Math.max(...(b.filteredVideos?.map(v => v.viewCountNum || 0) || [0])) -
               Math.max(...(a.filteredVideos?.map(v => v.viewCountNum || 0) || [0]));
      }
      if (this.sort === 'activity') {
        return Math.max(...(b.filteredVideos?.map(v => v.pubTS || 0) || [0])) -
               Math.max(...(a.filteredVideos?.map(v => v.pubTS || 0) || [0]));
      }
      return (a.channelTitle || '').localeCompare(b.channelTitle || '');
    });

    if (!this.fltRes.length) {
      this.D.res.innerHTML = this.emptyState('channels');
      return;
    }

    this.D.res.innerHTML = this.fltRes.map(ch => {
      const nCnt = ch._filteredNewCount || 0;
      const chH = this.hash(ch.channelUrl);
      const isMuted = this.mutedCh.has(chH);
      const safeChUrl = this.safeUrl(ch.channelUrl);
      const chTitle = ch.channelTitle || 'Unknown';
      const isChChecking = this.checkingChannels.has(ch.channelUrl);
      return `<div class="ch collapsed" data-channel-url="${this.esc(safeChUrl)}">
<div class="ch-h">
<div class="ch-t" title="${this.esc(chTitle)}">${this.esc(chTitle)}</div>
<div class="ch-s">${nCnt > 0 ? `<span class="badge new">${nCnt} New</span>` : ''}
<span>${ch.filteredVideos?.length || 0} Videos</span></div>
<div class="ch-a">
<button type="button" class="ch-btn open" title="Open channel">🔗</button>
<button type="button" class="ch-btn check" title="Check now" ${isChChecking ? 'disabled' : ''}>⟳</button>
<button type="button" class="ch-btn mute ${isMuted ? 'active' : ''}" title="${isMuted ? 'Unmute' : 'Mute'} notifications">🔕</button>
</div>
<svg class="ch-h-arrow" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" width="20"><path fill-rule="evenodd" d="M5.22 8.22a.75.75 0 0 1 1.06 0L10 11.94l3.72-3.72a.75.75 0 1 1 1.06 1.06l-4.25 4.25a.75.75 0 0 1-1.06 0L5.22 9.28a.75.75 0 0 1 0-1.06z" clip-rule="evenodd"></path></svg>
</div>
<div class="vids">${ch.filteredVideos.slice(0, 20).map(v => this.vidHTML(v, ch)).join('')}</div>
</div>`;
    }).join('');
  }

  vidHTML(v, ch) {
    const isNew = ch._newIds ? ch._newIds.has(v.id) : (ch.newVideos || []).some(nv => nv.id === v.id);
    const isW = !!this.wv[v.id];
    const inWl = this.wlMap.has(v.id);
    const safeVUrl = this.safeUrl(v.url);
    const safeThumb = this.safeUrl(v.thumbnail);
    const safeId = this.esc(v.id || '');
    const title = v.title || 'Untitled';
    const pub = v.published || '';
    const chTitle = ch.channelTitle || 'Unknown';
    return `<div class="vid ${isNew ? 'new' : ''} ${isW ? 'watched' : ''}" data-url="${this.esc(safeVUrl)}" data-video-id="${safeId}" data-channel-title="${this.esc(chTitle)}" data-thumbnail="${this.esc(safeThumb)}">
<div class="vid-c"><div class="vid-t" title="${this.esc(title)}">${this.esc(title)}</div><div class="vid-p">${this.esc(pub)}</div></div>
<div class="vid-a">
<button class="vid-btn wl ${inWl ? 'active' : ''}" data-id="${safeId}" title="Watch Later"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" width="18"><path fill-rule="evenodd" d="M10 18a8 8 0 1 0 0-16 8 8 0 0 0 0 16zm.75-13a.75.75 0 0 0-1.5 0v5c0 .414.336.75.75.75h4a.75.75 0 0 0 0-1.5h-3.25V5z" clip-rule="evenodd"></path></svg></button>
<button class="vid-btn watched ${isW ? 'active' : ''}" data-id="${safeId}" title="Mark Watched"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" width="18"><path d="M10 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z"></path><path fill-rule="evenodd" d="M.664 10.59a1.651 1.651 0 0 1 0-1.18l.88-1.473a1.65 1.65 0 0 1 1.52-.906l1.67.001c.497 0 .962.214 1.285.572l.786.812a1.65 1.65 0 0 1 0 2.316l-.786.812a1.65 1.65 0 0 1-1.285.572l-1.67-.001a1.65 1.65 0 0 1-1.52-.906l-.88-1.473ZM17.456 10.59a1.651 1.651 0 0 1 0-1.18l.88-1.473a1.65 1.65 0 0 1 1.52-.906l1.67.001c.497 0 .962.214 1.285.572l.786.812a1.65 1.65 0 0 1 0 2.316l-.786.812a1.65 1.65 0 0 1-1.285.572l-1.67-.001a1.65 1.65 0 0 1-1.52-.906l-.88-1.473z" clip-rule="evenodd"></path></svg></button>
</div></div>`;
  }

  renderWL() {
    if (!this.wl.length) {
      this.D.res.innerHTML = this.emptyState('wl');
      return;
    }
    const itms = [...this.wl];
    if (this.wlSort === 'added') itms.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    else if (this.wlSort === 'title') itms.sort((a, b) => (a.title || '').localeCompare(b.title || ''));
    else if (this.wlSort === 'channel') itms.sort((a, b) => (a.channelTitle || '').localeCompare(b.channelTitle || ''));

    const tool = `<div class="wl-toolbar">
<label>Sort: <select id="wl-sort"><option value="added" ${this.wlSort === 'added' ? 'selected' : ''}>Recently Added</option><option value="title" ${this.wlSort === 'title' ? 'selected' : ''}>Title</option><option value="channel" ${this.wlSort === 'channel' ? 'selected' : ''}>Channel</option></select></label>
<label style="margin-left:auto;display:flex;align-items:center;gap:6px;"><input type="checkbox" id="wl-select-all"> Select All</label>
<button class="btn remove-selected" ${this.wlSel.size ? '' : 'disabled'}>Remove Selected</button></div>`;

    const lst = `<div class="wl-list">${itms.map(v => {
      const thumb = this.safeUrl(v.thumbnail) || THUMB_FALLBACK;
      const safeUrl = this.safeUrl(v.url);
      return `<div class="wl-item" data-id="${this.esc(v.id)}" data-url="${this.esc(safeUrl)}">
<input type="checkbox" class="wl-select" ${this.wlSel.has(v.id) ? 'checked' : ''}>
<img src="${this.esc(thumb)}" class="wl-thumb" loading="lazy" alt="">
<div class="wl-meta"><div class="wl-t" title="${this.esc(v.title || '')}">${this.esc(v.title || '')}</div>
<div class="wl-ch">${this.esc(v.channelTitle || '')}</div></div>
<div class="wl-a"><button class="btn primary">Open</button><button class="btn remove">Remove</button></div></div>`;
    }).join('')}</div>`;

    this.D.res.innerHTML = tool + lst;
    this.updWLTool();
  }

  getWVList() {
    const ids = Object.keys(this.wv || {});
    if (!ids.length) return [];
    const mp = new Map();
    (this.chRes || []).forEach(ch => {
      (ch.totalVideos || []).forEach(v => {
        if (!mp.has(v.id)) mp.set(v.id, { ...v, channelTitle: ch.channelTitle });
      });
    });
    const bldFb = id => ({
      id,
      title: id,
      url: `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`,
      channelTitle: '',
      thumbnail: /^[a-zA-Z0-9_-]{6,20}$/.test(id) ? `https://i.ytimg.com/vi/${encodeURIComponent(id)}/hqdefault.jpg` : '',
      watchedAt: this.wv[id] || 0
    });
    return ids.map(id => {
      const inf = mp.get(id) || this.wlMap.get(id);
      if (inf) {
        return {
          id: inf.id,
          title: inf.title,
          url: inf.url,
          channelTitle: inf.channelTitle || '',
          thumbnail: inf.thumbnail || '',
          watchedAt: this.wv[id] || 0
        };
      }
      return bldFb(id);
    });
  }

  renderWV() {
    const itms = this.getWVList();
    if (!itms.length) {
      this.D.res.innerHTML = this.emptyState('wv');
      return;
    }
    const lst = [...itms];
    if (this.wvSort === 'watched') lst.sort((a, b) => (b.watchedAt || 0) - (a.watchedAt || 0));
    else if (this.wvSort === 'title') lst.sort((a, b) => (a.title || '').localeCompare(b.title || ''));
    else if (this.wvSort === 'channel') lst.sort((a, b) => (a.channelTitle || '').localeCompare(b.channelTitle || ''));

    const tool = `<div class="wl-toolbar">
<label>Sort: <select id="wv-sort"><option value="watched" ${this.wvSort === 'watched' ? 'selected' : ''}>Recently Watched</option><option value="title" ${this.wvSort === 'title' ? 'selected' : ''}>Title</option><option value="channel" ${this.wvSort === 'channel' ? 'selected' : ''}>Channel</option></select></label>
<label style="margin-left:auto;display:flex;align-items:center;gap:6px;"><input type="checkbox" id="wv-select-all"> Select All</label>
<button class="btn remove-selected-wv" ${this.wvSel.size ? '' : 'disabled'}>Unmark Selected</button></div>`;

    const lstH = `<div class="wv-list">${lst.map(v => {
      const thumb = this.safeUrl(v.thumbnail) || THUMB_FALLBACK;
      const safeUrl = this.safeUrl(v.url);
      return `<div class="wv-item" data-id="${this.esc(v.id)}" data-url="${this.esc(safeUrl)}">
<input type="checkbox" class="wv-select" ${this.wvSel.has(v.id) ? 'checked' : ''}>
<img src="${this.esc(thumb)}" class="wv-thumb" loading="lazy" alt="">
<div class="wv-meta"><div class="wv-t" title="${this.esc(v.title || '')}">${this.esc(v.title || '')}</div>
<div class="wv-ch">${this.esc(v.channelTitle || '')}</div></div>
<div class="wv-a"><button class="btn primary">Open</button><button class="btn unmark">Unmark</button></div></div>`;
    }).join('')}</div>`;

    this.D.res.innerHTML = tool + lstH;
    this.updWVTool();
  }

  updWVTool() {
    const selAll = this.D.res.querySelector('#wv-select-all');
    const rmSel = this.D.res.querySelector('.remove-selected-wv');
    if (!selAll || !rmSel) return;
    const itms = this.getWVList();
    selAll.checked = itms.length > 0 && this.wvSel.size === itms.length;
    rmSel.disabled = !this.wvSel.size;
  }

  withWatchedLock(fn) {
    const next = this._wvLock.then(fn, fn);
    this._wvLock = next.catch(() => {});
    return next;
  }

  async unmarkW(id, conf = false) {
    if (!id) return;
    if (conf && !confirm('Unmark as watched?')) return;
    try {
      await this.withWatchedLock(async () => {
        const { watchedVideos: latest = {} } = await chrome.storage.local.get('watchedVideos');
        if (latest[id]) {
          delete latest[id];
          await chrome.storage.local.set({ watchedVideos: latest });
        }
        this.wv = latest;
        this.wvSel.delete(id);
      });
      this.toast('Unmarked', 'success');
      await this.refreshData();
    } catch {
      this.toast('Failed', 'error');
    }
  }

  async rmSelWV() {
    if (!this.wvSel.size) return;
    if (!confirm(`Unmark ${this.wvSel.size} selected item(s)?`)) return;
    try {
      const ids = [...this.wvSel];
      await this.withWatchedLock(async () => {
        const { watchedVideos: latest = {} } = await chrome.storage.local.get('watchedVideos');
        for (const id of ids) delete latest[id];
        await chrome.storage.local.set({ watchedVideos: latest });
        this.wv = latest;
        this.wvSel.clear();
      });
      await this.refreshData();
      this.toast('Selected items unmarked', 'success');
    } catch {
      this.toast('Failed', 'error');
    }
  }

  async toggleWLSel(btn) {
    const id = btn.dataset.id;
    const vidEl = btn.closest('.vid');
    if (!id || !vidEl) return;
    const v = {
      id,
      url: vidEl.dataset.url,
      title: vidEl.querySelector('.vid-t')?.textContent || '',
      channelTitle: vidEl.dataset.channelTitle || '',
      published: vidEl.querySelector('.vid-p')?.textContent || '',
      thumbnail: vidEl.dataset.thumbnail || ''
    };
    btn.disabled = true;
    try {
      if (this.wlMap.has(id)) {
        const r = await chrome.runtime.sendMessage({ action: 'removeFromWatchLater', videoId: id });
        if (!r?.success) throw new Error(r?.error || 'Failed to remove');
        btn.classList.remove('active');
        this.wlMap.delete(id);
        this.wl = this.wl.filter(item => item.id !== id);
        this.wlSel.delete(id);
        this.toast('Removed from Watch Later', 'success');
      } else {
        const r = await chrome.runtime.sendMessage({ action: 'addToWatchLater', video: v });
        if (!r?.success) throw new Error(r?.error || 'Watch Later failed');
        const item = r.item || { ...v, addedAt: Date.now() };
        btn.classList.add('active');
        if (!this.wlMap.has(id)) this.wl.unshift(item);
        this.wlMap.set(id, item);
        this.toast('Added to Watch Later', 'success');
      }
      this.updStats();
    } catch {
      this.toast('Watch Later failed', 'error');
    } finally {
      btn.disabled = false;
    }
  }

  async toggleWSel(btn) {
    const id = btn.dataset.id;
    const vidEl = btn.closest('.vid');
    if (!id || !vidEl) return;
    btn.disabled = true;
    try {
      let marked = false;
      await this.withWatchedLock(async () => {
        const { watchedVideos: latest = {} } = await chrome.storage.local.get('watchedVideos');
        if (latest[id]) {
          delete latest[id];
          marked = false;
        } else {
          latest[id] = Date.now();
          marked = true;
        }
        await chrome.storage.local.set({ watchedVideos: latest });
        this.wv = latest;
      });
      vidEl.classList.toggle('watched', marked);
      btn.classList.toggle('active', marked);
      if (this.hideW && marked) setTimeout(() => !this.destroyed && this.updateUI(), 200);
      else this.updStats();
    } catch {
      this.toast('Watched action failed', 'error');
    } finally {
      btn.disabled = false;
    }
  }

  async rmWL(id, conf = false) {
    if (!id) return;
    if (conf && !confirm('Remove from Watch Later?')) return;
    try {
      const r = await chrome.runtime.sendMessage({ action: 'removeFromWatchLater', videoId: id });
      if (!r?.success) throw new Error(r?.error || 'Failed to remove');
      this.wlSel.delete(id);
      this.toast('Removed from Watch Later', 'success');
      await this.loadWL();
      this.updateUI();
    } catch {
      this.toast('Failed to remove', 'error');
    }
  }

  async rmSelWL() {
    if (!this.wlSel.size) return;
    if (!confirm(`Remove ${this.wlSel.size} selected item(s)?`)) return;
    try {
      const r = await chrome.runtime.sendMessage({ action: 'removeManyFromWatchLater', videoIds: [...this.wlSel] });
      if (!r?.success) throw new Error(r?.error || 'Failed');
      this.wlSel.clear();
      await this.loadWL();
      this.updateUI();
      this.toast('Selected items removed', 'success');
    } catch {
      this.toast('Failed', 'error');
    }
  }

  async clearWV() {
    if (!confirm('Clear all watched flags?')) return;
    try {
      const r = await chrome.runtime.sendMessage({ action: 'clearWatchedVideos' });
      if (!r?.success) throw new Error(r?.error || 'Failed');
      this.wvSel.clear();
      this.toast('Watched flags cleared', 'success');
      await this.refreshData();
    } catch {
      this.toast('Failed', 'error');
    }
  }

  async clearData() {
    if (!confirm('Clear video cache?')) return;
    try {
      const r = await chrome.runtime.sendMessage({ action: 'clearCache' });
      if (!r?.success) throw new Error(r?.error || 'Failed');
      this.toast('Cache cleared', 'success');
    } catch {
      this.toast('Failed', 'error');
    }
  }

  async openVid(url) {
    const safe = this.safeUrl(url);
    if (!safe) return;
    if (this.set.autoOpen === 'current') {
      const [curTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (curTab?.id) chrome.tabs.update(curTab.id, { url: safe });
      else chrome.tabs.create({ url: safe, active: true });
    } else {
      chrome.tabs.create({ url: safe, active: this.set.autoOpen !== 'background' });
    }
  }

  async openCh(url) {
    const safe = this.safeUrl(url);
    if (!safe) return;
    chrome.tabs.create({ url: safe, active: true });
  }

  async openFeed() {
    try {
      const r = await chrome.runtime.sendMessage({ action: 'openFeedTab' });
      if (!r?.success) throw new Error(r?.error || 'Failed');
      window.close();
    } catch {
      const feedUrl = chrome.runtime.getURL('feed.html');
      chrome.tabs.create({ url: feedUrl, active: true });
      window.close();
    }
  }

  async checkChNow(ch, btn) {
    if (!ch?.url || this.checkingChannels.has(ch.url)) return;
    this.checkingChannels.add(ch.url);
    if (btn) btn.disabled = true;
    try {
      const r = await chrome.runtime.sendMessage({ action: 'checkChannelNow', channel: ch });
      if (!r?.success) throw new Error(r?.error || 'Failed to refresh');
      await this.refreshData();
      this.toast('Channel refreshed', 'success');
    } catch {
      this.toast('Failed to refresh', 'error');
    } finally {
      this.checkingChannels.delete(ch.url);
      if (btn && btn.isConnected) btn.disabled = false;
    }
  }

  async toggleMute(url, btn) {
    if (!url) return;
    if (btn) btn.disabled = true;
    const run = async () => {
      const h = this.hash(url);
      const prefs = await chrome.storage.sync.get(['mutedChannels']);
      const lst = Array.isArray(prefs.mutedChannels) ? [...prefs.mutedChannels] : [];
      const i = lst.indexOf(h);
      if (i >= 0) {
        lst.splice(i, 1);
        btn?.classList.remove('active');
        if (btn) btn.title = 'Mute notifications';
        this.mutedCh.delete(h);
        this.toast('Unmuted', 'success');
      } else {
        lst.push(h);
        btn?.classList.add('active');
        if (btn) btn.title = 'Unmute notifications';
        this.mutedCh.add(h);
        this.toast('Muted', 'success');
      }
      await chrome.storage.sync.set({ mutedChannels: lst });
    };
    const next = this._muteLock.then(run, run);
    this._muteLock = next.catch(() => {});
    try {
      await next;
    } catch {
      this.toast('Mute toggle failed', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  updWLTool() {
    const selAll = this.D.res.querySelector('#wl-select-all');
    const rmSel = this.D.res.querySelector('.remove-selected');
    if (!selAll || !rmSel) return;
    selAll.checked = this.wl.length > 0 && this.wlSel.size === this.wl.length;
    rmSel.disabled = !this.wlSel.size;
  }

  toast(msg, typ = 'success') {
    document.querySelector('.toast')?.remove();
    const t = document.createElement('div');
    t.className = `toast ${typ === 'error' ? 'error' : 'success'}`;
    t.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor"><path fill-rule="evenodd" d="M10 18a8 8 0 1 0 0-16 8 8 0 0 0 0 16zm3.857-9.809a.75.75 0 0 0-1.214-.882l-3.483 4.79-1.88-1.88a.75.75 0 1 0-1.06 1.061l2.5 2.5a.75.75 0 0 0 1.137-.089l4-5.5z" clip-rule="evenodd"></path></svg> ${this.esc(msg)}`;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 3e3);
  }

  loading(msg) {
    this.D.res.innerHTML = `<div class="loading"><div class="icon-loader">⟳</div><div>${this.esc(msg)}</div></div>`;
  }

  esc(s) {
    if (s == null) return '';
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  safeUrl(u) {
    if (!u || typeof u !== 'string') return '';
    try {
      const p = new URL(u.trim());
      return (p.protocol === 'https:' || p.protocol === 'http:') ? p.href : '';
    } catch {
      return '';
    }
  }

  emptyState(typ) {
    if (typ === 'wl') {
      return `<div class="empty"><div class="empty-icon">🕰</div><h3>Watch Later is Empty</h3><p>Add videos using the clock icon.</p></div>`;
    }
    if (typ === 'wv') {
      return `<div class="empty"><div class="empty-icon">👁️</div><h3>No Watched Videos</h3><p>Videos you mark as watched appear here.</p></div>`;
    }
    return `<div class="empty"><div class="empty-icon">📺</div><h3>No Videos Found</h3><p>Try adjusting your filters or adding more channels to your "${this.esc(this.bookmarkFolder || 'Vid')}" bookmarks folder.</p></div>`;
  }

  destroy() {
    this.destroyed = true;
    clearInterval(this.statInt);
    clearTimeout(this.srchDeb);
  }

  hash(url) {
    if (!url) return '0';
    let h = 0;
    for (let i = 0; i < url.length; i++) {
      h = ((h << 5) - h) + url.charCodeAt(i);
      h &= h;
    }
    return Math.abs(h).toString();
  }

  parsePT(tx, baseTime = Date.now()) {
    if (!tx) return baseTime - 864e5;
    const s = tx.toLowerCase().trim();
    const m = s.match(/(\d+)\s*(second|sec|minute|min|hour|hr|day|d|week|wk|month|mo|year|yr)s?\b/i);
    if (m) {
      const amt = parseInt(m[1], 10);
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
    if (/\b(just now|right now|now|moment|live)\b/.test(s)) return baseTime;
    if (s.includes('yesterday')) return baseTime - 864e5;
    if (/[-/,]/.test(tx) || /[a-z]{3}\s+\d/i.test(tx)) {
      const parsed = Date.parse(tx);
      if (Number.isFinite(parsed)) return parsed;
    }
    return baseTime - 864e5;
  }
}
