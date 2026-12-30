import mpegts from "mpegts.js";

export function isSupported() {
  try {
    return Boolean(mpegts?.getFeatureList?.()?.mseLivePlayback || mpegts?.isSupported?.());
  } catch {
    return false;
  }
}

export function attachMpegtsPlayer(videoEl, { url, type = "mpegts", headers, onError } = {}) {
  if (!videoEl || !url || !isSupported()) {
    onError?.(new Error("MSE playback not supported in this browser"));
    return { destroy() {} };
  }

  const isSameOrigin = (() => {
    try {
      const parsed = new URL(url, window.location.href);
      return parsed.origin === window.location.origin;
    } catch {
      return true;
    }
  })();

  const player = mpegts.createPlayer(
    {
      type: type === "flv" ? "flv" : "mpegts",
      url,
      isLive: false,
      cors: true,
    },
    {
      enableWorker: false,
      lazyLoad: true,
      autoCleanupSourceBuffer: true,
      ...(!isSameOrigin && headers && typeof headers === "object" ? { headers } : {}),
    }
  );

  let destroyed = false;
  player.on(mpegts.Events.ERROR, (errType, errDetail) => {
    if (destroyed) return;
    onError?.(new Error(`${errType || "MSE"}: ${errDetail || "playback failed"}`));
  });

  player.attachMediaElement(videoEl);
  player.load();

  return {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      try {
        player.pause();
      } catch {}
      try {
        player.unload();
      } catch {}
      try {
        player.detachMediaElement();
      } catch {}
      try {
        player.destroy();
      } catch {}
    },
  };
}
