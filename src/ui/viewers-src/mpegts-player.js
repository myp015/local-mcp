import mpegts from "mpegts.js";

export function isSupported() {
  try {
    return Boolean(mpegts?.getFeatureList?.()?.mseLivePlayback || mpegts?.isSupported?.());
  } catch {
    return false;
  }
}

function normalizeHttpOrigin(rawUrl, baseHref) {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(String(rawUrl), baseHref);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.origin;
  } catch {
    return "";
  }
}

export function attachMpegtsPlayer(videoEl, { url, type = "mpegts", headers, authOrigin, onError } = {}) {
  if (!videoEl || !url || !isSupported()) {
    onError?.(new Error("MSE playback not supported in this browser"));
    return { destroy() {} };
  }

  const pageHref =
    typeof window !== "undefined" && window.location?.href ? window.location.href : "http://127.0.0.1/";
  const pageOrigin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : normalizeHttpOrigin(pageHref, "http://127.0.0.1/");
  const targetOrigin = normalizeHttpOrigin(url, pageHref);
  const allowedAuthOrigin = authOrigin
    ? normalizeHttpOrigin(authOrigin, pageHref)
    : targetOrigin;
  const allowHeaders = Boolean(
    targetOrigin &&
      targetOrigin !== pageOrigin &&
      allowedAuthOrigin &&
      targetOrigin === allowedAuthOrigin &&
      headers &&
      typeof headers === "object"
  );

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
      ...(allowHeaders ? { headers } : {}),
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
