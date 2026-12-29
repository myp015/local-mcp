import { PPTXViewer } from "pptxviewjs";

export async function mountPptxViewer(container, arrayBuffer, { onMeta } = {}) {
  if (!container) return { destroy() {} };

  let destroyed = false;
  let currentSlide = 0;
  let viewMode = "all"; // "all" | "single"
  let slideCount = 0;
  let resizeObs = null;
  let intersectionObs = null;
  let resizeTimer = null;

  const scratchCanvas = document.createElement("canvas");
  scratchCanvas.width = 1280;
  scratchCanvas.height = 720;

  const viewer = new PPTXViewer({
    canvas: scratchCanvas,
    slideSizeMode: "fit",
    backgroundColor: "#ffffff",
    autoChartRerenderDelayMs: 0,
  });

  await viewer.loadFile(new Uint8Array(arrayBuffer));
  if (destroyed) {
    try {
      viewer.destroy();
    } catch {}
    return { destroy() {} };
  }

  slideCount = Math.max(0, Number(viewer.getSlideCount?.() || 0));

  const computeCanvasSize = () => {
    const availW = Math.max(260, (container.clientWidth || 640) - 28);
    const width = Math.min(1280, Math.round(availW));
    const height = Math.max(180, Math.round((width * 9) / 16));
    return { width, height };
  };

  const emitMeta = () => {
    onMeta?.({
      type: "pptx",
      slideCount,
      currentSlide: currentSlide + 1,
      viewMode,
    });
  };

  let renderQueue = Promise.resolve();
  const queueSlideRender = (slideIdx, canvasEl) => {
    renderQueue = renderQueue
      .then(async () => {
        if (destroyed || !canvasEl || !canvasEl.isConnected) return;
        const { width, height } = computeCanvasSize();
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvasEl.width = Math.round(width * dpr);
        canvasEl.height = Math.round(height * dpr);
        canvasEl.style.width = `${width}px`;
        canvasEl.style.height = `${height}px`;
        viewer.setCanvas(canvasEl);
        await viewer.renderSlide(slideIdx, canvasEl, { quality: "high" });
      })
      .catch(() => {});
    return renderQueue;
  };

  const renderLayout = () => {
    if (destroyed) return;
    try {
      intersectionObs?.disconnect();
    } catch {}
    intersectionObs = null;
    container.innerHTML = "";

    if (slideCount === 0) {
      emitMeta();
      return;
    }

    const host = document.createElement("div");
    host.className = "wb-pptx-slides";
    container.appendChild(host);

    const { width, height } = computeCanvasSize();

    if (viewMode === "single") {
      const slot = document.createElement("div");
      slot.className = "wb-pptx-slide-slot";
      slot.style.width = `${width}px`;
      const badge = document.createElement("span");
      badge.className = "wb-pdf-page-num";
      badge.textContent = `${currentSlide + 1} / ${slideCount}`;
      const canvas = document.createElement("canvas");
      canvas.className = "wb-pptx-canvas";
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      slot.appendChild(badge);
      slot.appendChild(canvas);
      host.appendChild(slot);
      void queueSlideRender(currentSlide, canvas);
      emitMeta();
      return;
    }

    const rendered = new Set();
    const slots = [];
    for (let i = 0; i < slideCount; i += 1) {
      const slot = document.createElement("div");
      slot.className = "wb-pptx-slide-slot";
      slot.dataset.slide = String(i);
      slot.style.width = `${width}px`;
      slot.style.minHeight = `${height}px`;
      const badge = document.createElement("span");
      badge.className = "wb-pdf-page-num";
      badge.textContent = `${i + 1} / ${slideCount}`;
      const canvas = document.createElement("canvas");
      canvas.className = "wb-pptx-canvas";
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      slot.appendChild(badge);
      slot.appendChild(canvas);
      host.appendChild(slot);
      slots.push({ idx: i, slot, canvas });
    }

    if (typeof IntersectionObserver === "function") {
      intersectionObs = new IntersectionObserver(
        (entries) => {
          if (destroyed) return;
          for (const ent of entries) {
            if (!ent.isIntersecting) continue;
            const idx = Number(ent.target?.dataset?.slide || 0);
            if (!rendered.has(idx)) {
              rendered.add(idx);
              const item = slots[idx];
              if (item) void queueSlideRender(idx, item.canvas);
            }
            if (ent.intersectionRatio > 0.35 && idx !== currentSlide) {
              currentSlide = idx;
              emitMeta();
            }
          }
        },
        { root: container, rootMargin: "320px 0px 320px 0px", threshold: [0.01, 0.4] }
      );
      for (const item of slots) {
        intersectionObs.observe(item.slot);
      }
    }

    // Eagerly render first 2 slides for immediate visual feedback
    for (let i = 0; i < Math.min(2, slideCount); i += 1) {
      rendered.add(i);
      void queueSlideRender(i, slots[i].canvas);
    }
    emitMeta();
  };

  renderLayout();

  if (typeof ResizeObserver === "function") {
    let lastW = container.clientWidth || 0;
    resizeObs = new ResizeObserver(() => {
      if (destroyed) return;
      const nextW = container.clientWidth || 0;
      if (Math.abs(nextW - lastW) < 16) return;
      lastW = nextW;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => renderLayout(), 140);
    });
    resizeObs.observe(container);
  }

  return {
    nextSlide() {
      if (slideCount <= 1) return;
      currentSlide = Math.min(slideCount - 1, currentSlide + 1);
      if (viewMode === "single") {
        renderLayout();
      } else {
        const el = container.querySelector(`[data-slide="${currentSlide}"]`);
        el?.scrollIntoView({ behavior: "smooth", block: "start" });
        emitMeta();
      }
    },
    prevSlide() {
      if (slideCount <= 1) return;
      currentSlide = Math.max(0, currentSlide - 1);
      if (viewMode === "single") {
        renderLayout();
      } else {
        const el = container.querySelector(`[data-slide="${currentSlide}"]`);
        el?.scrollIntoView({ behavior: "smooth", block: "start" });
        emitMeta();
      }
    },
    setViewMode(mode) {
      viewMode = mode === "single" ? "single" : "all";
      renderLayout();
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
      void renderQueue.finally(() => {
        try {
          viewer.destroy();
        } catch {}
      });
    },
  };
}
