import * as XLSX from "@e965/xlsx";

const INITIAL_ROW_LIMIT = 500;
const ROW_STEP = 500;
const MAX_COL_LIMIT = 100;

function escHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function colIndexToLetter(colIdx) {
  let n = colIdx + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function buildMergeMaps(merges, maxRow, maxCol) {
  const spanMap = new Map();
  const skipSet = new Set();
  if (!Array.isArray(merges)) return { spanMap, skipSet };
  for (const m of merges) {
    if (!m?.s || !m?.e) continue;
    const sr = Math.max(0, m.s.r);
    const sc = Math.max(0, m.s.c);
    const er = Math.min(maxRow, m.e.r);
    const ec = Math.min(maxCol, m.e.c);
    if (sr > er || sc > ec) continue;
    const rowspan = er - sr + 1;
    const colspan = ec - sc + 1;
    if (rowspan === 1 && colspan === 1) continue;
    spanMap.set(`${sr}:${sc}`, { rowspan, colspan });
    for (let r = sr; r <= er; r += 1) {
      for (let c = sc; c <= ec; c += 1) {
        if (r === sr && c === sc) continue;
        skipSet.add(`${r}:${c}`);
      }
    }
  }
  return { spanMap, skipSet };
}

export async function mountXlsxViewer(container, arrayBuffer, { labels = {}, onMeta } = {}) {
  if (!container) return { destroy() {} };

  const wb = XLSX.read(new Uint8Array(arrayBuffer), {
    type: "array",
    cellDates: true,
    cellNF: true,
    cellText: true,
  });

  const sheetNames = Array.isArray(wb.SheetNames) ? wb.SheetNames : [];
  let activeIndex = 0;
  let rowLimit = INITIAL_ROW_LIMIT;

  const renderActiveSheet = () => {
    container.innerHTML = "";
    if (sheetNames.length === 0) {
      container.innerHTML = `<div class="empty-state"><div class="empty-hint">${escHtml(labels.emptySheet || "Empty workbook")}</div></div>`;
      onMeta?.({ type: "xlsx", sheetNames: [], activeIndex: 0, totalRows: 0, totalCols: 0 });
      return;
    }

    const sheetName = sheetNames[activeIndex] || sheetNames[0];
    const ws = wb.Sheets[sheetName];
    const ref = ws?.["!ref"];
    const range = ref ? XLSX.utils.decode_range(ref) : null;
    const totalRows = range ? Math.max(0, range.e.r - range.s.r + 1) : 0;
    const totalCols = range ? Math.max(0, range.e.c - range.s.c + 1) : 0;
    const visibleRows = Math.min(totalRows, rowLimit);
    const visibleCols = Math.min(totalCols, MAX_COL_LIMIT);

    const startRow = range ? range.s.r : 0;
    const startCol = range ? range.s.c : 0;
    const endRow = startRow + visibleRows - 1;
    const endCol = startCol + visibleCols - 1;
    const { spanMap, skipSet } = buildMergeMaps(ws?.["!merges"], endRow, endCol);

    const tabsHtml =
      sheetNames.length > 1
        ? `<div class="wb-xlsx-tabs" role="tablist">
            ${sheetNames
              .map(
                (name, idx) =>
                  `<button type="button" class="wb-xlsx-tab${idx === activeIndex ? " is-active" : ""}" role="tab" aria-selected="${idx === activeIndex ? "true" : "false"}" data-xlsx-sheet="${idx}">${escHtml(name)}</button>`
              )
              .join("")}
          </div>`
        : "";

    if (!range || visibleRows === 0 || visibleCols === 0) {
      container.innerHTML = `
        ${tabsHtml}
        <div class="empty-state"><div class="empty-hint">${escHtml(labels.emptySheet || "Empty sheet")}</div></div>
      `;
      onMeta?.({ type: "xlsx", sheetNames, activeIndex, totalRows: 0, totalCols: 0 });
      bindEvents();
      return;
    }

    const colHeaders = Array.from({ length: visibleCols }, (_, i) =>
      `<th class="wb-xlsx-col-hdr">${colIndexToLetter(startCol + i)}</th>`
    ).join("");

    const rowsHtml = [];
    for (let r = startRow; r <= endRow; r += 1) {
      const cells = [`<th class="wb-xlsx-row-hdr">${r + 1}</th>`];
      for (let c = startCol; c <= endCol; c += 1) {
        const key = `${r}:${c}`;
        if (skipSet.has(key)) continue;
        const addr = XLSX.utils.encode_cell({ r, c });
        const cell = ws[addr];
        let text = "";
        let isNum = false;
        if (cell) {
          if (typeof cell.w === "string") {
            text = cell.w;
          } else if (cell.v instanceof Date) {
            text = cell.v.toISOString().slice(0, 10);
          } else if (cell.v !== undefined && cell.v !== null) {
            text = String(cell.v);
          }
          isNum = cell.t === "n";
        }
        const span = spanMap.get(key);
        const spanAttrs = span
          ? `${span.rowspan > 1 ? ` rowspan="${span.rowspan}"` : ""}${span.colspan > 1 ? ` colspan="${span.colspan}"` : ""}`
          : "";
        const numCls = isNum ? ' class="is-num"' : "";
        cells.push(`<td${numCls}${spanAttrs}>${escHtml(text)}</td>`);
      }
      rowsHtml.push(`<tr>${cells.join("")}</tr>`);
    }

    const hasMoreRows = totalRows > visibleRows;
    const moreLabel = (labels.loadMoreRows || "Load more rows ({shown} / {total})")
      .replace("{shown}", visibleRows.toLocaleString())
      .replace("{total}", totalRows.toLocaleString());

    container.innerHTML = `
      ${tabsHtml}
      <div class="wb-xlsx-scroll">
        <table class="wb-csv-table wb-xlsx-table">
          <thead>
            <tr>
              <th class="wb-xlsx-corner"></th>
              ${colHeaders}
            </tr>
          </thead>
          <tbody>
            ${rowsHtml.join("")}
          </tbody>
        </table>
        ${
          hasMoreRows
            ? `<div class="wb-xlsx-more">
                <button type="button" class="btn btn-compact" data-xlsx-more="1">${escHtml(moreLabel)}</button>
              </div>`
            : ""
        }
      </div>
    `;

    onMeta?.({
      type: "xlsx",
      sheetNames,
      activeIndex,
      activeSheetName: sheetName,
      totalRows,
      totalCols,
      truncatedCols: totalCols > visibleCols,
    });
    bindEvents();
  };

  const bindEvents = () => {
    container.querySelectorAll("[data-xlsx-sheet]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-xlsx-sheet") || 0);
        if (idx >= 0 && idx < sheetNames.length && idx !== activeIndex) {
          activeIndex = idx;
          rowLimit = INITIAL_ROW_LIMIT;
          renderActiveSheet();
        }
      });
    });
    const moreBtn = container.querySelector("[data-xlsx-more]");
    if (moreBtn) {
      moreBtn.addEventListener("click", () => {
        rowLimit += ROW_STEP;
        renderActiveSheet();
      });
    }
  };

  renderActiveSheet();

  return {
    selectSheet(index) {
      const idx = Math.max(0, Math.min(sheetNames.length - 1, Number(index) || 0));
      if (idx !== activeIndex) {
        activeIndex = idx;
        rowLimit = INITIAL_ROW_LIMIT;
        renderActiveSheet();
      }
    },
    destroy() {
      container.innerHTML = "";
    },
  };
}
