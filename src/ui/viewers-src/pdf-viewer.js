import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";

const MAX_RENDER_DPR = 2.5;
const VIRTUAL_UNLOAD_THRESHOLD = 40;
const KEEP_NEAR_PAGES = 10;

function clampZoom(z) {
  return Math.max(0.4, Math.min(3.0, Math.round(z * 100) / 100));
}

export async function mountPdfViewer(container, arrayBuffer, { workerUrl = "", labels = {}, onMeta } = {}) {
  if (!container) return { destroy() {} };
  if (workerUrl) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
  }

  let destroyed = false;
  let zoomMode = "fit"; // "fit" | "manual"
  let zoomScale = 1;
  let currentPage = 1;
  const renderedPages = new Map(); // pageNum -> { scale, task }
  const pageSlots = [];
  let intersectionObs = null;
  let resizeObs = null;
  let resizeTimer = null;

  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(arrayBuffer.slice(0)),
    useSystemFonts: true,
    isEvalSupported: false,
  });

  const pdfDoc = await loadingTask.promise;
  if (destroyed) {
    try {
      await pdfDoc.destroy();
    } catch {}
    return { destroy() {} };
  }

  const numPages = pdfDoc.numPages || 0;
  const pagesHost = document.createElement("div");
  pagesHost.className = "wb-pdf-pages";
  container.innerHTML = "";
  container.appendChild(pagesHost);

  const firstPage = numPages > 0 ? await pdfDoc.getPage(1) : null;
  const defaultViewport = firstPage ? firstPage.getViewport({ scale: 1 }) : { width: 612, height: 792 };

  const computeEffectiveScale = (baseWidth) => {
    const hostWidth = Math.max(240, (container.clientWidth || 640) - 28);
    if (zoomMode === "fit") {
      return Math.max(0.35, Math.min(2.4, hostWidth / Math.max(1, baseWidth)));
    }
    return clampZoom(zoomScale);
  };

  const emitMeta = () => {
    const effective = computeEffectiveScale(defaultViewport.width);
    onMeta?.({
      type: "pdf",
      numPages,
      currentPage,
      zoomMode,
      zoomPercent: Math.round(effective * 100),
    });
  };

  for (let i = 1; i <= numPages; i += 1) {
    const slot = document.createElement("div");
    slot.className = "wb-pdf-page-slot";
    slot.dataset.page = String(i);
    const scale = computeEffectiveScale(defaultViewport.width);
    slot.style.width = `${Math.round(defaultViewport.width * scale)}px`;
    slot.style.minHeight = `${Math.round(defaultViewport.height * scale)}px`;

    const badge = document.createElement("span");
    badge.className = "wb-pdf-page-num";
    badge.textContent = `${i} / ${numPages}`;
    slot.appendChild(badge);

    const canvas = document.createElement("canvas");
    canvas.className = "wb-pdf-canvas";
    slot.appendChild(canvas);

    pagesHost.appendChild(slot);
    pageSlots.push({ pageNum: i, slot, canvas, baseWidth: defaultViewport.width, baseHeight: defaultViewport.height });
  }

  const pruneDistantPages = (centerPage) => {
    if (numPages <= VIRTUAL_UNLOAD_THRESHOLD) return;
    for (const [pNum, info] of renderedPages.entries()) {
      if (Math.abs(pNum - centerPage) <= KEEP_NEAR_PAGES) continue;
      if (info.task) {
        try {
          info.task.cancel();
        } catch {}
      }
      const item = pageSlots[pNum - 1];
      if (item?.canvas) {
        item.canvas.width = 0;
        item.canvas.height = 0;
      }
      renderedPages.delete(pNum);
    }
  };

  const renderPage = async (pageNum, force = false) => {
    if (destroyed || pageNum < 1 || pageNum > numPages) return;
    const item = pageSlots[pageNum - 1];
    if (!item) return;

    const prev = renderedPages.get(pageNum);
    const targetScale = computeEffectiveScale(item.baseWidth);
    if (!force && prev && Math.abs(prev.scale - targetScale) < 0.02 && !prev.task) {
      return;
    }
    if (prev?.task) {
      try {
        prev.task.cancel();
      } catch {}
    }

    const entry = { scale: targetScale, task: null };
    renderedPages.set(pageNum, entry);

    try {
      const page = await pdfDoc.getPage(pageNum);
      if (destroyed) return;
      const baseVp = page.getViewport({ scale: 1 });
      item.baseWidth = baseVp.width;
      item.baseHeight = baseVp.height;

      const scale = computeEffectiveScale(baseVp.width);
      entry.scale = scale;
      const vp = page.getViewport({ scale });
      const dpr = Math.min(window.devicePixelRatio || 1, MAX_RENDER_DPR);

      item.slot.style.width = `${Math.round(vp.width)}px`;
      item.slot.style.minHeight = `${Math.round(vp.height)}px`;

      const canvas = item.canvas;
      canvas.width = Math.max(1, Math.floor(vp.width * dpr));
      canvas.height = Math.max(1, Math.floor(vp.height * dpr));
      canvas.style.width = `${Math.round(vp.width)}px`;
      canvas.style.height = `${Math.round(vp.height)}px`;

      const ctx = canvas.getContext("2d", { alpha: false });
      if (!ctx) return;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined;

      const renderTask = page.render({ canvasContext: ctx, viewport: vp, transform });
      entry.task = renderTask;
      await renderTask.promise;
      if (entry.task === renderTask) {
        entry.task = null;
      }
      pruneDistantPages(currentPage);
    } catch (err) {
      if (err?.name !== "RenderingCancelledException") {
        // Ignore transient cancellation; surface other errors in console only
      }
      if (renderedPages.get(pageNum) === entry) {
        renderedPages.delete(pageNum);
      }
    }
  };

  const visibleSet = new Set();
  const refreshVisiblePages = (force = false) => {
    if (destroyed) return;
    for (const item of pageSlots) {
      const scale = computeEffectiveScale(item.baseWidth);
      item.slot.style.width = `${Math.round(item.baseWidth * scale)}px`;
      item.slot.style.minHeight = `${Math.round(item.baseHeight * scale)}px`;
    }
    const targets = visibleSet.size > 0 ? Array.from(visibleSet) : [1, Math.min(2, numPages)];
    for (const pNum of targets) {
      void renderPage(pNum, force);
    }
    emitMeta();
  };

  if (typeof IntersectionObserver === "function") {
    intersectionObs = new IntersectionObserver(
      (entries) => {
        if (destroyed) return;
        let bestPage = currentPage;
        let bestRatio = -1;
        for (const ent of entries) {
          const pNum = Number(ent.target?.dataset?.page || 0);
          if (!pNum) continue;
          if (ent.isIntersecting) {
            visibleSet.add(pNum);
            void renderPage(pNum, false);
            if (ent.intersectionRatio > bestRatio) {
              bestRatio = ent.intersectionRatio;
              bestPage = pNum;
            }
          } else {
            visibleSet.delete(pNum);
          }
        }
        if (bestRatio >= 0 && bestPage !== currentPage) {
          currentPage = bestPage;
          emitMeta();
        }
      },
      { root: container, rootMargin: "420px 0px 420px 0px", threshold: [0.01, 0.25, 0.6] }
    );
    for (const item of pageSlots) {
      intersectionObs.observe(item.slot);
    }
  } else {
    for (let i = 1; i <= Math.min(numPages, 12); i += 1) {
      void renderPage(i, false);
    }
  }

  if (typeof ResizeObserver === "function") {
    let lastWidth = container.clientWidth || 0;
    resizeObs = new ResizeObserver(() => {
      if (destroyed || zoomMode !== "fit") return;
      const nextW = container.clientWidth || 0;
      if (Math.abs(nextW - lastWidth) < 12) return;
      lastWidth = nextW;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        refreshVisiblePages(true);
      }, 120);
    });
    resizeObs.observe(container);
  }

  // Always eagerly render page 1 so initial paint is immediate
  if (numPages > 0) {
    visibleSet.add(1);
    if (numPages > 1) visibleSet.add(2);
    void renderPage(1, true);
    if (numPages > 1) void renderPage(2, true);
  }
  emitMeta();

  return {
    zoomIn() {
      const cur = computeEffectiveScale(defaultViewport.width);
      zoomMode = "manual";
      zoomScale = clampZoom(cur + 0.2);
      refreshVisiblePages(true);
    },
    zoomOut() {
      const cur = computeEffectiveScale(defaultViewport.width);
      zoomMode = "manual";
      zoomScale = clampZoom(cur - 0.2);
      refreshVisiblePages(true);
    },
    fitWidth() {
      zoomMode = "fit";
      refreshVisiblePages(true);
    },
    goToPage(pageNum) {
      const target = Math.max(1, Math.min(numPages, Number(pageNum) || 1));
      const item = pageSlots[target - 1];
      if (item?.slot) {
        item.slot.scrollIntoView({ behavior: "smooth", block: "start" });
        currentPage = target;
        void renderPage(target, false);
        emitMeta();
      }
    },
    destroy() {
      destroyed = true;
      clearTimeout(resizeTimer);
      try {
        intersectionObs?.disconnect();
      } catch {}
      try {
        resizeObs?.disconnect();
      } catch {}
      for (const info of renderedPages.values()) {
        try {
          info.task?.cancel();
        } catch {}
      }
      renderedPages.clear();
      try {
        void pdfDoc.destroy();
      } catch {}
      try {
        void loadingTask.destroy();
      } catch {}
    },
  };
}
