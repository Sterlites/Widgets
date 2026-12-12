/**
 * YouTube Channel Monitor — Watch Sync Content Script
 * Bi-directionally syncs watch status: detects when a video is watched
 * on YouTube (>80% progress or completed) and automatically marks it as watched.
 */

(() => {
  const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{6,20}$/;
  const MAX_REPORTED_CACHE = 500;
  const reportedVideos = new Set();

  let currentVideoId = null;
  let attachedVideo = null;
  let checkIntervalId = null;
  let attachTimerId = null;
  let cleanedUp = false;

  function isContextValid() {
    try {
      return typeof chrome !== 'undefined' && !!chrome.runtime?.id;
    } catch {
      return false;
    }
  }

  function getVideoId() {
    try {
      const url = new URL(window.location.href);
      let rawId = null;
      if (url.pathname === '/watch') {
        rawId = url.searchParams.get('v');
      } else if (url.pathname.startsWith('/shorts/')) {
        rawId = url.pathname.split('/shorts/')[1]?.split('/')[0];
      }
      if (!rawId) return null;
      const trimmed = rawId.trim();
      return VIDEO_ID_RE.test(trimmed) ? trimmed : null;
    } catch {
      return null;
    }
  }

  function findActiveVideoElement() {
    if (window.location.pathname.startsWith('/shorts/')) {
      const activeReelVideo = document.querySelector('ytd-reel-video-renderer[is-active] video');
      if (activeReelVideo) return activeReelVideo;
    }

    const candidates = document.querySelectorAll('video.html5-main-video, video');
    for (const v of candidates) {
      if (v.offsetParent !== null && !v.paused && v.readyState > 0) {
        return v;
      }
    }
    for (const v of candidates) {
      if (v.offsetParent !== null) {
        return v;
      }
    }
    return document.querySelector('video.html5-main-video') || document.querySelector('video');
  }

  function isAdPlaying(video) {
    const player = video?.closest('.html5-video-player') || document.getElementById('movie_player');
    if (!player) return false;
    return player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting');
  }

  function detachVideoListeners() {
    if (attachedVideo) {
      attachedVideo.removeEventListener('ended', handleVideoEnded);
      attachedVideo.removeEventListener('timeupdate', checkProgress);
      attachedVideo = null;
    }
  }

  function stopPolling() {
    if (checkIntervalId !== null) {
      clearInterval(checkIntervalId);
      checkIntervalId = null;
    }
  }

  function startPolling() {
    if (cleanedUp || checkIntervalId !== null) return;
    checkIntervalId = setInterval(() => {
      if (!isContextValid()) {
        cleanup();
        return;
      }
      const newId = getVideoId();
      if (!newId) {
        currentVideoId = null;
        detachVideoListeners();
        stopPolling();
        return;
      }
      if (newId !== currentVideoId) {
        attachListeners();
      } else {
        if (!attachedVideo || !attachedVideo.isConnected) {
          attachListeners();
        } else {
          checkProgress();
        }
      }
    }, 3000);
  }

  function cleanup() {
    if (cleanedUp) return;
    cleanedUp = true;
    stopPolling();
    if (attachTimerId !== null) {
      clearTimeout(attachTimerId);
      attachTimerId = null;
    }
    detachVideoListeners();
    window.removeEventListener('yt-navigate-start', handleNavigateStart);
    window.removeEventListener('yt-navigate-finish', handleNavigateFinish);
    window.removeEventListener('popstate', handleNavigateFinish);
    document.removeEventListener('DOMContentLoaded', attachListeners);
  }

  function reportWatched(videoId) {
    if (!videoId || reportedVideos.has(videoId)) return;
    if (!isContextValid()) {
      cleanup();
      return;
    }

    if (reportedVideos.size >= MAX_REPORTED_CACHE) {
      const oldest = reportedVideos.values().next().value;
      if (oldest !== undefined) reportedVideos.delete(oldest);
    }
    reportedVideos.add(videoId);

    try {
      chrome.runtime.sendMessage({
        action: 'markVideoWatched',
        videoId,
        source: 'youtube-web'
      }, (res) => {
        if (!isContextValid()) {
          cleanup();
          return;
        }
        if (chrome.runtime.lastError || (res && res.success === false)) {
          // Allow retry on transient service worker wakeup errors
          reportedVideos.delete(videoId);
        }
      });
    } catch {
      if (!isContextValid()) {
        cleanup();
      } else {
        reportedVideos.delete(videoId);
      }
    }
  }

  function handleVideoEnded() {
    if (cleanedUp) return;
    const activeId = getVideoId();
    if (!activeId || activeId !== currentVideoId) return;
    const video = attachedVideo || findActiveVideoElement();
    if (!video || isAdPlaying(video)) return;
    reportWatched(activeId);
  }

  function checkProgress() {
    if (cleanedUp) return;
    const activeId = getVideoId();
    if (!activeId || activeId !== currentVideoId) return;

    const video = (attachedVideo && attachedVideo.isConnected ? attachedVideo : null) || findActiveVideoElement();
    if (!video || isAdPlaying(video)) return;
    if (reportedVideos.has(activeId)) return;

    const duration = video.duration;
    const currentTime = video.currentTime;

    if (Number.isFinite(duration) && duration > 0 && Number.isFinite(currentTime) && currentTime > 0) {
      const ratio = currentTime / duration;
      const remaining = duration - currentTime;

      if (ratio >= 0.8 || (duration > 60 && remaining <= 20)) {
        reportWatched(activeId);
      }
    }
  }

  function attachListeners() {
    if (cleanedUp) return;
    if (!isContextValid()) {
      cleanup();
      return;
    }

    const videoId = getVideoId();
    if (!videoId) {
      currentVideoId = null;
      detachVideoListeners();
      stopPolling();
      return;
    }

    currentVideoId = videoId;
    startPolling();

    const video = findActiveVideoElement();
    if (!video) return;

    if (attachedVideo !== video) {
      detachVideoListeners();
      attachedVideo = video;
      video.addEventListener('ended', handleVideoEnded);
      video.addEventListener('timeupdate', checkProgress);
    }
  }

  function handleNavigateStart() {
    currentVideoId = null;
    if (attachTimerId !== null) {
      clearTimeout(attachTimerId);
      attachTimerId = null;
    }
    detachVideoListeners();
  }

  function handleNavigateFinish() {
    if (cleanedUp) return;
    if (attachTimerId !== null) {
      clearTimeout(attachTimerId);
    }
    attachListeners();
    attachTimerId = setTimeout(() => {
      attachTimerId = null;
      attachListeners();
    }, 800);
  }

  window.addEventListener('yt-navigate-start', handleNavigateStart);
  window.addEventListener('yt-navigate-finish', handleNavigateFinish);
  window.addEventListener('popstate', handleNavigateFinish);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', attachListeners, { once: true });
  } else {
    attachListeners();
  }
})();
