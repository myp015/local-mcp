import { htmlEscape, normalizeSsrLang } from "../core/auth-page.js";
import { assetWithVersion, renderShareUnavailableDocument } from "./share-page.js";

const DROP_PAGE_I18N = Object.freeze({
  zh: {
    kicker: "DROP // LOCALMCP",
    pageTitle: "本地快传空间",
    routeHint: "优先局域网直连 -> P2P -> 公网回退",
    dropTitle: "点击选择、拍照或拖入文件",
    dropSub: "支持多文件、粘贴截图或文字，两端实时同步",
    textPlaceholder: "输入或粘贴文字、链接、验证码...",
    sendBtn: "发送",
    downloadBtn: "下载",
    copyBtn: "复制",
    copiedToast: "已复制",
    emptyState: "暂无文件或消息，拖入即可实时同步",
    uploading: "正在传输",
    downloading: "正在接收",
    verifying: "校验 SHA-256...",
    doneLabel: "已同步",
    unavailableTitle: "快传房间不可用",
    unavailableDesc: "该链接已过期、被撤销或不存在。",
    disabledDesc: "宿主已关闭公网分享，此链接当前不可访问。",
    isolatedNote: "独立临时空间，仅可访问本房间内的文件。",
    transportLan: "LAN 直连",
    transportP2p: "P2P 直连",
    transportTunnel: "公网回退",
  },
  "zh-Hant": {
    kicker: "DROP // LOCALMCP",
    pageTitle: "本機快傳空間",
    routeHint: "優先區域網直連 -> P2P -> 公網回退",
    dropTitle: "點擊選擇、拍照或拖入檔案",
    dropSub: "支援多檔案、貼上截圖或文字，兩端即時同步",
    textPlaceholder: "輸入或貼上文字、連結、驗證碼...",
    sendBtn: "傳送",
    downloadBtn: "下載",
    copyBtn: "複製",
    copiedToast: "已複製",
    emptyState: "尚無檔案或訊息，拖入即可即時同步",
    uploading: "正在傳輸",
    downloading: "正在接收",
    verifying: "校驗 SHA-256...",
    doneLabel: "已同步",
    unavailableTitle: "快傳房間不可用",
    unavailableDesc: "此連結已過期、被撤銷或不存在。",
    disabledDesc: "主機已關閉公網分享，此連結目前無法存取。",
    isolatedNote: "獨立臨時空間，僅可存取本房間內的檔案。",
    transportLan: "LAN 直連",
    transportP2p: "P2P 直連",
    transportTunnel: "公網回退",
  },
  en: {
    kicker: "DROP // LOCALMCP",
    pageTitle: "Quick Drop Room",
    routeHint: "LAN first -> WebRTC P2P -> Tunnel fallback",
    dropTitle: "Tap to pick, shoot, or drop files",
    dropSub: "Multi-file, pasted screenshots & text sync live",
    textPlaceholder: "Type or paste text, link, or code...",
    sendBtn: "Send",
    downloadBtn: "Download",
    copyBtn: "Copy",
    copiedToast: "Copied",
    emptyState: "Nothing here yet. Drop a file to sync live.",
    uploading: "Uploading",
    downloading: "Downloading",
    verifying: "Verifying SHA-256...",
    doneLabel: "Synced",
    unavailableTitle: "Drop room unavailable",
    unavailableDesc: "This link has expired, been revoked, or does not exist.",
    disabledDesc: "Public sharing is disabled on the host.",
    isolatedNote: "Isolated drop room. No access to other host paths.",
    transportLan: "LAN Direct",
    transportP2p: "P2P Direct",
    transportTunnel: "Tunnel",
  },
  ja: {
    kicker: "DROP // LOCALMCP",
    pageTitle: "クイックドロップ",
    routeHint: "LAN優先 -> P2P -> トンネルフォールバック",
    dropTitle: "タップして選択・撮影またはドロップ",
    dropSub: "複数ファイル・スクリーンショット・テキストを即時同期",
    textPlaceholder: "テキスト・リンク・コードを入力...",
    sendBtn: "送信",
    downloadBtn: "保存",
    copyBtn: "コピー",
    copiedToast: "コピーしました",
    emptyState: "ファイルはまだありません",
    uploading: "送信中",
    downloading: "受信中",
    verifying: "SHA-256 検証中...",
    doneLabel: "同期済み",
    unavailableTitle: "ルームを利用できません",
    unavailableDesc: "リンクは期限切れか取り消されています。",
    disabledDesc: "ホスト側で外部共有が無効になっています。",
    isolatedNote: "隔離された一時ルームです。",
    transportLan: "LAN 直結",
    transportP2p: "P2P 直結",
    transportTunnel: "中継",
  },
  es: {
    kicker: "DROP // LOCALMCP",
    pageTitle: "Sala Quick Drop",
    routeHint: "LAN primero -> P2P -> Tunel",
    dropTitle: "Toca para elegir o suelta archivos",
    dropSub: "Archivos, capturas y texto en tiempo real",
    textPlaceholder: "Escribe o pega texto, enlace o codigo...",
    sendBtn: "Enviar",
    downloadBtn: "Descargar",
    copyBtn: "Copiar",
    copiedToast: "Copiado",
    emptyState: "Sin archivos todavia. Suelta uno para sincronizar.",
    uploading: "Subiendo",
    downloading: "Descargando",
    verifying: "Verificando SHA-256...",
    doneLabel: "Sincronizado",
    unavailableTitle: "Sala no disponible",
    unavailableDesc: "Este enlace expiro, fue revocado o no existe.",
    disabledDesc: "El host desactivo los enlaces publicos.",
    isolatedNote: "Sala aislada. Sin acceso a otras rutas del equipo.",
    transportLan: "LAN directa",
    transportP2p: "P2P directo",
    transportTunnel: "Tunel",
  },
  ko: {
    kicker: "DROP // LOCALMCP",
    pageTitle: "빠른 전송 공간",
    routeHint: "LAN 우선 -> P2P -> 터널",
    dropTitle: "파일 선택, 촬영 또는 드래그",
    dropSub: "여러 파일, 스크린샷, 텍스트 실시간 동기화",
    textPlaceholder: "텍스트, 링크, 코드 입력 또는 붙여넣기...",
    sendBtn: "전송",
    downloadBtn: "다운로드",
    copyBtn: "복사",
    copiedToast: "복사됨",
    emptyState: "아직 항목이 없습니다.",
    uploading: "업로드 중",
    downloading: "다운로드 중",
    verifying: "SHA-256 확인 중...",
    doneLabel: "동기화됨",
    unavailableTitle: "전송 공간을 열 수 없음",
    unavailableDesc: "링크가 만료되었거나 취소되었습니다.",
    disabledDesc: "호스트에서 외부 공유가 비활성화되었습니다.",
    isolatedNote: "격리된 임시 전송 공간입니다.",
    transportLan: "LAN 직결",
    transportP2p: "P2P 직결",
    transportTunnel: "터널",
  },
  fr: {
    kicker: "DROP // LOCALMCP",
    pageTitle: "Espace Drop rapide",
    routeHint: "LAN -> P2P -> Tunnel",
    dropTitle: "Toucher ou deposer des fichiers",
    dropSub: "Fichiers, captures et texte synchronises en direct",
    textPlaceholder: "Saisir ou coller texte, lien ou code...",
    sendBtn: "Envoyer",
    downloadBtn: "Telecharger",
    copyBtn: "Copier",
    copiedToast: "Copie",
    emptyState: "Aucun fichier pour le moment.",
    uploading: "Envoi",
    downloading: "Reception",
    verifying: "Verification SHA-256...",
    doneLabel: "Synchronise",
    unavailableTitle: "Espace indisponible",
    unavailableDesc: "Ce lien a expire ou a ete revoque.",
    disabledDesc: "Le partage public est desactive sur l'hote.",
    isolatedNote: "Espace temporaire isole.",
    transportLan: "LAN direct",
    transportP2p: "P2P direct",
    transportTunnel: "Tunnel",
  },
  de: {
    kicker: "DROP // LOCALMCP",
    pageTitle: "Schnelltransfer-Raum",
    routeHint: "LAN -> P2P -> Tunnel",
    dropTitle: "Dateien auswaehlen oder ablegen",
    dropSub: "Dateien, Screenshots und Text live synchronisiert",
    textPlaceholder: "Text, Link oder Code eingeben...",
    sendBtn: "Senden",
    downloadBtn: "Laden",
    copyBtn: "Kopieren",
    copiedToast: "Kopiert",
    emptyState: "Noch keine Dateien vorhanden.",
    uploading: "Sende",
    downloading: "Empfange",
    verifying: "SHA-256 pruefen...",
    doneLabel: "Synchron",
    unavailableTitle: "Raum nicht verfuegbar",
    unavailableDesc: "Dieser Link ist abgelaufen oder ungueltig.",
    disabledDesc: "Oeffentliche Freigabe ist deaktiviert.",
    isolatedNote: "Isolierter temporaerer Raum.",
    transportLan: "LAN direkt",
    transportP2p: "P2P direkt",
    transportTunnel: "Tunnel",
  },
  pt: {
    kicker: "DROP // LOCALMCP",
    pageTitle: "Sala Quick Drop",
    routeHint: "LAN -> P2P -> Tunel",
    dropTitle: "Toque ou solte arquivos aqui",
    dropSub: "Arquivos, capturas e texto sincronizados ao vivo",
    textPlaceholder: "Digite ou cole texto, link ou codigo...",
    sendBtn: "Enviar",
    downloadBtn: "Baixar",
    copyBtn: "Copiar",
    copiedToast: "Copiado",
    emptyState: "Nenhum arquivo ainda.",
    uploading: "Enviando",
    downloading: "Baixando",
    verifying: "Verificando SHA-256...",
    doneLabel: "Sincronizado",
    unavailableTitle: "Sala indisponivel",
    unavailableDesc: "Este link expirou ou foi revogado.",
    disabledDesc: "O compartilhamento publico esta desativado.",
    isolatedNote: "Sala temporaria isolada.",
    transportLan: "LAN direta",
    transportP2p: "P2P direto",
    transportTunnel: "Tunel",
  },
});

function resolveLang(lang) {
  const hit = normalizeSsrLang(lang, "zh");
  return DROP_PAGE_I18N[hit] ? hit : "zh";
}

function safeJsonScript(value) {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

export const DROP_PAGE_CSP =
  "default-src 'self'; img-src 'self' data: blob:; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' http: https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

export function renderDropRoomPageHtml({
  token = "",
  room = null,
  items = [],
  lanApiBases = [],
  iceServers = [],
  lang = "zh",
  serverName = "LocalMCP",
  assetVersion = "",
} = {}) {
  const l = resolveLang(lang);
  const t = DROP_PAGE_I18N[l];
  const cssUrl = assetWithVersion("/assets/styles.css", assetVersion);
  const themeUrl = assetWithVersion("/assets/theme-init.js", assetVersion);
  const jsUrl = assetWithVersion("/assets/file-drop.js", assetVersion);
  const faviconUrl = assetWithVersion("/assets/favicon.ico", assetVersion);

  const bootstrap = {
    token: String(token || ""),
    lang: l,
    serverName: String(serverName || "LocalMCP"),
    copy: t,
    room,
    items,
    lanApiBases: Array.isArray(lanApiBases) ? lanApiBases : [],
    iceServers: Array.isArray(iceServers) ? iceServers : [],
  };

  return `<!DOCTYPE html>
<html lang="${htmlEscape(l)}" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${htmlEscape(room?.title ? `${room.title} · ${t.pageTitle}` : t.pageTitle)}</title>
  <link rel="icon" href="${htmlEscape(faviconUrl)}" />
  <link rel="stylesheet" href="${htmlEscape(cssUrl)}" />
  <script src="${htmlEscape(themeUrl)}"></script>
</head>
<body class="share-page-body drop-page-body">
  <main id="drop-root" class="drop-page-shell">
    <header class="drop-page-head hg-hatch">
      <div class="drop-head-left">
        <span class="share-kicker">${htmlEscape(t.kicker)}</span>
        <strong class="drop-head-title">${htmlEscape(room?.title || t.pageTitle)}</strong>
      </div>
      <span class="drop-route-pill" id="drop-route-pill">${htmlEscape(t.transportLan)}</span>
    </header>
    <section class="drop-zone-card" id="drop-zone-card" role="button" tabindex="0">
      <input type="file" id="drop-file-input" multiple hidden />
      <div class="drop-zone-title">${htmlEscape(t.dropTitle)}</div>
      <div class="drop-zone-sub">${htmlEscape(t.dropSub)}</div>
    </section>
    <section class="drop-feed" id="drop-feed" aria-live="polite"></section>
    <div class="drop-active-bar" id="drop-active-bar" hidden></div>
    <footer class="drop-composer">
      <button type="button" class="btn btn-icon" id="drop-pick-btn" aria-label="${htmlEscape(t.dropTitle)}">+</button>
      <input type="text" class="drop-text-input" id="drop-text-input" placeholder="${htmlEscape(t.textPlaceholder)}" autocomplete="off" />
      <button type="button" class="btn btn-gold" id="drop-send-btn">${htmlEscape(t.sendBtn)}</button>
    </footer>
    <div class="drop-page-foot">${htmlEscape(t.isolatedNote)}</div>
  </main>
  <script id="lmcp-drop-bootstrap" type="application/json">${safeJsonScript(bootstrap)}</script>
  <script type="module" src="${htmlEscape(jsUrl)}"></script>
</body>
</html>`;
}

export function renderDropUnavailableHtml({ reason = "not_found", lang = "zh", assetVersion = "" } = {}) {
  const l = resolveLang(lang);
  const t = DROP_PAGE_I18N[l];
  const isDisabled = reason === "disabled";
  return renderShareUnavailableDocument({
    lang: l,
    kicker: t.kicker,
    heading: t.unavailableTitle,
    desc: isDisabled ? t.disabledDesc : t.unavailableDesc,
    readonlyNote: t.isolatedNote,
    assetVersion,
    bodyClass: "share-page-body drop-page-body",
  });
}
