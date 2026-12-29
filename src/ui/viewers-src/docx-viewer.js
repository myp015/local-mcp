import { renderAsync } from "docx-preview";

function clampZoom(z) {
  return Math.max(0.4, Math.min(2.5, Math.round(z * 100) / 100));
}

export async function mountDocxViewer(container, arrayBuffer, { showChanges = true, onMeta } = {}) {
  if (!container) return { destroy() {} };

  let destroyed = false;
  let zoomMode = "fit"; // "fit" | "manual"
  let zoomScale = 1;
  let changesVisible = Boolean(showChanges);
  let resizeObs = null;
  let resizeTimer = null;

  container.innerHTML = "";
  const stage = document.createElement("div");
  stage.className = "wb-docx-stage";
  const shadowHost = document.createElement("div");
  shadowHost.className = "wb-docx-shadow-host";
  stage.appendChild(shadowHost);
  container.appendChild(stage);

  const shadowRoot =
    typeof shadowHost.attachShadow === "function"
      ? shadowHost.attachShadow({ mode: "open" })
      : shadowHost;

  const baseStyle = document.createElement("style");
  baseStyle.textContent = `
    :host { display: block; width: 100%; }
    .lmcp-docx-viewport {
      position: relative;
      width: 100%;
      overflow: visible;
    }
    .lmcp-docx-scaler {
      transform-origin: top left;
      will-change: transform;
    }
    .lmcp-docx-wrap {
      background: transparent !important;
      padding: 0 !important;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 14px;
    }
    .lmcp-docx-wrap > section.lmcp-docx {
      background: #ffffff !important;
      color: #161618 !important;
      box-shadow: 0 2px 12px rgba(0, 0, 0, 0.24) !important;
      border: 1px solid rgba(128, 128, 128, 0.26);
      margin-bottom: 0 !important;
      box-sizing: border-box;
    }
    .lmcp-docx-wrap ins {
      color: #c62828;
      text-decoration: underline;
      text-decoration-color: #c62828;
      background: rgba(198, 40, 40, 0.08);
    }
    .lmcp-docx-wrap del {
      color: #8b1e3f;
      text-decoration: line-through;
      background: rgba(139, 30, 63, 0.08);
    }
    .lmcp-docx-wrap.hide-changes ins {
      color: inherit !important;
      text-decoration: none !important;
      background: transparent !important;
    }
    .lmcp-docx-wrap.hide-changes del {
      display: none !important;
    }
    .lmcp-docx-wrap img {
      max-width: 100%;
      height: auto;
    }
    .lmcp-docx-wrap table {
      border-collapse: collapse;
    }
  `;

  const styleContainer = document.createElement("div");
  const viewportEl = document.createElement("div");
  viewportEl.className = "lmcp-docx-viewport";
  const scalerEl = document.createElement("div");
  scalerEl.className = "lmcp-docx-scaler";
  const bodyContainer = document.createElement("div");
  scalerEl.appendChild(bodyContainer);
  viewportEl.appendChild(scalerEl);

  shadowRoot.appendChild(baseStyle);
  shadowRoot.appendChild(styleContainer);
  shadowRoot.appendChild(viewportEl);

  await renderAsync(arrayBuffer, bodyContainer, styleContainer, {
    className: "lmcp-docx",
    inWrapper: true,
    ignoreWidth: false,
    ignoreHeight: false,
    ignoreFonts: false,
    breakPages: true,
    experimental: true,
    trimXmlDeclaration: true,
    renderHeaders: true,
    renderFooters: true,
    renderFootnotes: true,
    renderEndnotes: true,
    renderChanges: true,
    renderComments: false,
    ignoreLastRenderedPageBreak: true,
    useBase64URL: true,
  });

  if (destroyed) return { destroy() {} };

  const wrapper = bodyContainer.querySelector(".lmcp-docx-wrapper");
  if (wrapper) {
    wrapper.classList.add("lmcp-docx-wrap");
    wrapper.classList.toggle("hide-changes", !changesVisible);
  }

  const sections = Array.from(bodyContainer.querySelectorAll("section.lmcp-docx"));
  const insCount = bodyContainer.querySelectorAll("ins").length;
  const delCount = bodyContainer.querySelectorAll("del").length;
  const hasChanges = insCount > 0 || delCount > 0;
  const pageCount = Math.max(1, sections.length);

  const measureNaturalWidth = () => {
    let maxW = 0;
    for (const sec of sections) {
      const w = sec.scrollWidth || sec.offsetWidth || 0;
      if (w > maxW) maxW = w;
    }
    return maxW > 120 ? maxW : Math.max(320, bodyContainer.scrollWidth || 794);
  };

  const applyScale = () => {
    if (destroyed) return;
    scalerEl.style.transform = "";
    scalerEl.style.width = "";
    viewportEl.style.height = "";
    viewportEl.style.width = "";

    const natW = measureNaturalWidth();
    const availW = Math.max(240, (container.clientWidth || 640) - 24);
    const scale = zoomMode === "fit" ? Math.min(1, availW / natW) : clampZoom(zoomScale);

    scalerEl.style.width = `${natW}px`;
    const natH = Math.max(120, scalerEl.scrollHeight || bodyContainer.scrollHeight || 400);
    const scaledW = Math.round(natW * scale);
    const scaledH = Math.round(natH * scale);

    scalerEl.style.transform = scale === 1 ? "" : `scale(${scale})`;
    viewportEl.style.width = `${scaledW}px`;
    viewportEl.style.height = `${scaledH}px`;
    viewportEl.style.margin = "0 auto";

    onMeta?.({
      type: "docx",
      pageCount,
      hasChanges,
      insCount,
      delCount,
      showChanges: changesVisible,
      zoomMode,
      zoomPercent: Math.round(scale * 100),
    });
  };

  applyScale();
  requestAnimationFrame(() => applyScale());

  if (typeof ResizeObserver === "function") {
    let lastW = container.clientWidth || 0;
    resizeObs = new ResizeObserver(() => {
      if (destroyed || zoomMode !== "fit") return;
      const nextW = container.clientWidth || 0;
      if (Math.abs(nextW - lastW) < 8) return;
      lastW = nextW;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => applyScale(), 80);
    });
    resizeObs.observe(container);
  }

  return {
    setShowChanges(visible) {
      changesVisible = Boolean(visible);
      if (wrapper) {
        wrapper.classList.toggle("hide-changes", !changesVisible);
      }
      applyScale();
    },
    zoomIn() {
      const natW = measureNaturalWidth();
      const availW = Math.max(240, (container.clientWidth || 640) - 24);
      const cur = zoomMode === "fit" ? Math.min(1, availW / natW) : zoomScale;
      zoomMode = "manual";
      zoomScale = clampZoom(cur + 0.15);
      applyScale();
    },
    zoomOut() {
      const natW = measureNaturalWidth();
      const availW = Math.max(240, (container.clientWidth || 640) - 24);
      const cur = zoomMode === "fit" ? Math.min(1, availW / natW) : zoomScale;
      zoomMode = "manual";
      zoomScale = clampZoom(cur - 0.15);
      applyScale();
    },
    fitWidth() {
      zoomMode = "fit";
      applyScale();
    },
    destroy() {
      destroyed = true;
      clearTimeout(resizeTimer);
      try {
        resizeObs?.disconnect();
      } catch {}
    },
  };
}
