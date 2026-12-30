import Hls from "hls.js/dist/hls.light.min.mjs";

export function isSupported() {
  try {
    return Boolean(Hls?.isSupported?.());
  } catch {
    return false;
  }
}

export function attachHlsPlayer(videoEl, { url, headers, onError } = {}) {
  if (!videoEl || !url) {
    return { destroy() {} };
  }

  // Native HLS (Safari / iOS Safari)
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

  if (!isSupported()) {
    onError?.(new Error("HLS playback not supported in this browser"));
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

  let destroyed = false;
  const hls = new Hls({
    enableWorker: false,
    lowLatencyMode: false,
    xhrSetup(xhr) {
      if (isSameOrigin) {
        xhr.withCredentials = true;
      } else {
        xhr.withCredentials = false;
        if (headers && typeof headers === "object") {
          for (const [k, v] of Object.entries(headers)) {
            if (k && v) {
              try {
                xhr.setRequestHeader(k, String(v));
              } catch {}
            }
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
