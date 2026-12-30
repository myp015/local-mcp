import Hls from "hls.js/dist/hls.light.min.mjs";

export function isSupported() {
  try {
    return Boolean(Hls?.isSupported?.());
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

export function attachHlsPlayer(videoEl, { url, headers, authOrigin, onError } = {}) {
  if (!videoEl || !url) {
    return { destroy() {} };
  }

  // Prefer hls.js (MSE) whenever supported so scoped auth headers work across Chromium and Android WebView;
  // fall back to native HLS only when MSE is unavailable (e.g. iOS Safari).
  if (!isSupported()) {
    if (typeof videoEl.canPlayType === "function" && videoEl.canPlayType("application/vnd.apple.mpegurl")) {
      videoEl.src = url;
      return {
        destroy() {
          try {
            videoEl.removeAttribute("src");
            videoEl.load();
          } catch {}
        },
      };
    }
    onError?.(new Error("HLS playback not supported in this browser"));
    return { destroy() {} };
  }

  const pageHref =
    typeof window !== "undefined" && window.location?.href ? window.location.href : "http://127.0.0.1/";
  const pageOrigin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : normalizeHttpOrigin(pageHref, "http://127.0.0.1/");
  let playlistHref = pageHref;
  try {
    playlistHref = new URL(String(url), pageHref).href;
  } catch {}
  const allowedAuthOrigin = authOrigin
    ? normalizeHttpOrigin(authOrigin, pageHref)
    : normalizeHttpOrigin(url, pageHref);

  let destroyed = false;
  const hls = new Hls({
    enableWorker: false,
    lowLatencyMode: false,
    xhrSetup(xhr, reqUrl) {
      const targetUrl = reqUrl || url;
      const reqOrigin = normalizeHttpOrigin(targetUrl, playlistHref);
      if (pageOrigin && reqOrigin && reqOrigin === pageOrigin) {
        xhr.withCredentials = true;
        return;
      }
      xhr.withCredentials = false;
      if (
        allowedAuthOrigin &&
        reqOrigin &&
        reqOrigin === allowedAuthOrigin &&
        headers &&
        typeof headers === "object"
      ) {
        if (!xhr.readyState) {
          let resolvedTargetHref = String(targetUrl);
          try {
            resolvedTargetHref = new URL(resolvedTargetHref, playlistHref).href;
          } catch {}
          xhr.open("GET", resolvedTargetHref, true);
        }
        for (const [k, v] of Object.entries(headers)) {
          if (k && v) {
            try {
              xhr.setRequestHeader(k, String(v));
            } catch {}
          }
        }
      }
    },
  });

  hls.on(Hls.Events.ERROR, (_ev, data) => {
    if (destroyed) return;
    if (data?.fatal) {
      onError?.(new Error(data.details || "Fatal HLS playback error"));
    }
  });

  hls.loadSource(url);
  hls.attachMedia(videoEl);

  return {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      try {
        hls.destroy();
      } catch {}
    },
  };
}
