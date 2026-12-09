/**
 * YouTube Channel Monitor — Watch Sync Content Script
 * Bi-directionally syncs watch status: detects when a video is watched
 * on YouTube (>80% progress or completed) and automatically marks it as watched.
 */

(() => {
  const reportedVideos = new Set();
  const reportedChannels = new Set();
  let currentVideoId = null;
  let attachedVideo = null;
  let checkIntervalId = null;
  let hasSpaNavigated = false;

  function extractChannelIdFromText(str) {
    const m = String(str || '').match(/(?:\/channel\/|channel_id=)(UC[a-zA-Z0-9_-]{10,})/);
    return m ? m[1] : null;
  }

  function extractHandleFromPath(path) {
    const m = String(path || '').match(/^\/@([^/?#]+)/);
    return m ? decodeURIComponent(m[1]).toLowerCase() : null;
  }

  function sendChannelId(channelId, handle, channelUrl) {
    if (!channelId || !/^UC[a-zA-Z0-9_-]{10,}$/.test(channelId)) return;
    const key = `${channelId}:${handle || ''}`;
    if (reportedChannels.has(key)) return;
    reportedChannels.add(key);

    try {
      chrome.runtime.sendMessage({
        action: 'registerChannelId',
        channelId,
        handle: handle || null,
        channelUrl: channelUrl || null
      }, () => {
        if (chrome.runtime.lastError) {
          // Extension might have reloaded; ignore gracefully
        }
      });
    } catch {}
  }

  async function resolveHandleSameOrigin(handle) {
    try {
      const res = await fetch('https://www.youtube.com/youtubei/v1/navigation/resolve_url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          context: { client: { clientName: 'WEB', clientVersion: '2.20250101.00.00' } },
          url: `https://www.youtube.com/@${handle}`
        })
      });
      if (!res.ok) return null;
      const data = await res.json();
      const id = data?.endpoint?.browseEndpoint?.browseId;
      return id && /^UC[a-zA-Z0-9_-]{10,}$/.test(id) ? id : null;
    } catch {
      return null;
    }
  }

  async function discoverChannelId() {
    try {
      const path = window.location.pathname;
      const directId = extractChannelIdFromText(path);
      if (directId) {
        sendChannelId(directId, null, window.location.href);
        return;
      }

      const handle = extractHandleFromPath(path);
      if (handle) {
        if (!hasSpaNavigated) {
          const metaId = document.querySelector('meta[itemprop="channelId"]')?.getAttribute('content');
          const rssHref = document.querySelector('link[rel="alternate"][type="application/rss+xml"]')?.getAttribute('href');
          const canonHref = document.querySelector('link[rel="canonical"]')?.getAttribute('href');
          const resolved = (metaId && /^UC[a-zA-Z0-9_-]{10,}$/.test(metaId) ? metaId : null)
            || extractChannelIdFromText(rssHref)
            || extractChannelIdFromText(canonHref);
          if (resolved) {
            sendChannelId(resolved, handle, `https://www.youtube.com/@${handle}`);
            return;
          }
        }

        // SPA-safe DOM lookup inside active channel header
        const header = document.querySelector('ytd-browse:not([hidden]) #page-header, ytd-browse:not([hidden]) #channel-header-container');
        const chLink = header?.querySelector('a[href*="/channel/UC"]');
        const linkId = extractChannelIdFromText(chLink?.getAttribute('href'));
        if (linkId) {
          sendChannelId(linkId, handle, `https://www.youtube.com/@${handle}`);
          return;
        }

        // Same-origin fallback (runs on youtube.com, never sends chrome-extension:// Origin)
        const apiId = await resolveHandleSameOrigin(handle);
        if (apiId) {
          sendChannelId(apiId, handle, `https://www.youtube.com/@${handle}`);
        }
        return;
      }

      if (path === '/watch') {
        const owner = document.querySelector('#above-the-fold #owner, ytd-video-owner-renderer');
        const handleLink = owner?.querySelector('a[href^="/@"]');
        const ownerHandle = extractHandleFromPath(handleLink?.getAttribute('href'));
        const idLink = owner?.querySelector('a[href*="/channel/UC"]');
        let ownerId = extractChannelIdFromText(idLink?.getAttribute('href'));
        if (!ownerId && !hasSpaNavigated) {
          const metaId = document.querySelector('meta[itemprop="channelId"]')?.getAttribute('content');
          if (metaId && /^UC[a-zA-Z0-9_-]{10,}$/.test(metaId)) ownerId = metaId;
        }
        if (!ownerId && ownerHandle) {
          ownerId = await resolveHandleSameOrigin(ownerHandle);
        }
        if (ownerId && ownerHandle) {
          sendChannelId(ownerId, ownerHandle, `https://www.youtube.com/@${ownerHandle}`);
        }
      }
    } catch {}
  }

  function getVideoId() {
    try {
      const url = new URL(window.location.href);
      if (url.pathname === '/watch') {
        return url.searchParams.get('v');
      }
      if (url.pathname.startsWith('/shorts/')) {
        return url.pathname.split('/shorts/')[1]?.split('?')[0];
      }
    } catch {}
    return null;
  }

  function reportWatched(videoId) {
    if (!videoId || reportedVideos.has(videoId)) return;
    reportedVideos.add(videoId);

    try {
      chrome.runtime.sendMessage({
        action: 'markVideoWatched',
        videoId,
        source: 'youtube-web'
      }, () => {
        if (chrome.runtime.lastError) {
          // Extension might have reloaded; ignore gracefully
        }
      });
    } catch {}
  }

  function checkProgress() {
    const video = attachedVideo || document.querySelector('video.html5-main-video') || document.querySelector('video');
    if (!video || !currentVideoId) return;

    if (reportedVideos.has(currentVideoId)) return;

    const duration = video.duration;
    const currentTime = video.currentTime;

    if (duration > 0 && currentTime > 0) {
      // If watched past 80% or less than 30s remaining
      const ratio = currentTime / duration;
      const remaining = duration - currentTime;

      if (ratio >= 0.8 || (duration > 60 && remaining <= 20)) {
        reportWatched(currentVideoId);
      }
    }
  }

  function attachListeners() {
    const videoId = getVideoId();
    if (!videoId) {
      currentVideoId = null;
      return;
    }

    currentVideoId = videoId;
    const video = document.querySelector('video.html5-main-video') || document.querySelector('video');
    if (!video) return;

    if (attachedVideo !== video) {
      attachedVideo = video;
      video.addEventListener('ended', () => {
        if (currentVideoId) reportWatched(currentVideoId);
      });
      video.addEventListener('timeupdate', checkProgress);
    }
  }

  function onPageReady() {
    attachListeners();
    discoverChannelId();
  }

  // Handle YouTube SPA Navigation
  window.addEventListener('yt-navigate-finish', () => {
    hasSpaNavigated = true;
    setTimeout(onPageReady, 800);
  });
  window.addEventListener('popstate', () => {
    hasSpaNavigated = true;
    setTimeout(onPageReady, 800);
  });

  // Polling fallback to guarantee video element detection
  checkIntervalId = setInterval(() => {
    const newId = getVideoId();
    if (newId !== currentVideoId) {
      attachListeners();
    } else {
      checkProgress();
    }
  }, 3000);

  // Allow background worker to resolve @handle via same-origin YouTube tab when available
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.action === 'resolveHandleInTab' && msg.handle) {
      resolveHandleSameOrigin(msg.handle)
        .then(channelId => sendResponse({ channelId }))
        .catch(() => sendResponse({ channelId: null }));
      return true;
    }
  });

  // Initial setup
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onPageReady);
  } else {
    onPageReady();
  }
})();
