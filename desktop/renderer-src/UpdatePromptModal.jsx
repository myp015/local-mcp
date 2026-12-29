import React, { useEffect } from "react";
import { Download, Laptop, RefreshCw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ICON_CLS, ICON_SIZE, ICON_STROKE } from "@/lib/icons";
import {
  pickLocalizedHighlights,
  pickLocalizedNotes,
  pickLocalizedSummary,
} from "../../src/ui/copy.js";
import {
  getTechnicalDetailsLabel,
  parseInlineTokens,
  parseReleaseNotesBlocks,
  pickTechnicalDetails,
} from "../../src/ui/public/release-notes.js";
import {
  cleanVersionString,
  formatBytesCompact,
} from "../../src/ui/public/host-update-module.js";

function renderInlineNodes(text) {
  return parseInlineTokens(String(text || "")).map((tok, idx) => {
    if (tok.type === "bold") {
      return (
        <strong key={idx} className="font-semibold text-foreground">
          {tok.text}
        </strong>
      );
    }
    if (tok.type === "code") {
      return (
        <code
          key={idx}
          className="rounded-[2px] border border-border bg-muted/60 px-1 py-0.5 font-mono text-[13px] text-foreground"
        >
          {tok.text}
        </code>
      );
    }
    return <React.Fragment key={idx}>{tok.text}</React.Fragment>;
  });
}

export function UpdatePromptModal({
  open,
  target = null,
  langPref = "zh",
  dCopy = {},
  wbCopy = {},
  busy = false,
  onClose,
  onLater,
  onSkip,
  onUpdateNow,
}) {
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e) => {
      if (e.key === "Escape" && !busy) onClose?.();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, busy, onClose]);

  if (!open || !target) return null;

  const peerCopy = dCopy?.peers || {};
  const aboutCopy = dCopy?.about || {};
  const isSelf = target.kind === "self";
  const info = target.updateInfo?.updateInfo || target.updateInfo || {};
  const fromVer = cleanVersionString(
    target.currentVersion || info.currentVersion || target.updateInfo?.currentVersion || ""
  );
  const toVer = cleanVersionString(
    info.latestVersion || target.updateInfo?.latestVersion || ""
  );
  if (!toVer) return null;

  const sizeText = formatBytesCompact(info.expectedBytes || info.sizeBytes || 0);
  const chRaw = String(target.channel || target.updateInfo?.channel || info.channel || "")
    .trim()
    .toLowerCase();
  const channelLabel =
    chRaw === "stable"
      ? wbCopy.appUpdateChannelStable || aboutCopy.channelStable || "Stable"
      : chRaw === "preview"
        ? wbCopy.appUpdateChannelPreview || aboutCopy.channelPreview || "Preview"
        : "";
  const targetName =
    String(target.deviceName || "").trim() ||
    (isSelf ? peerCopy.updateBannerTargetSelf || "This Desktop" : "");
  const subText = isSelf
    ? peerCopy.updatePromptSubSelf || "A newer version is ready. LocalMCP will restart and reconnect automatically."
    : peerCopy.updatePromptSubPeer || "A newer version is ready on this device. It will reconnect automatically.";
  const canApply = target.updateInfo?.canApply !== false;
  const upgradeCmd = String(target.updateInfo?.upgradeCommand || info.upgradeCommand || "").trim();

  const summary = pickLocalizedSummary(info, langPref);
  const rawNotes = pickLocalizedNotes(info, langPref);
  const fallbackHighlights = pickLocalizedHighlights(info, langPref, "", 6);
  const noteItems = rawNotes.length > 0 ? rawNotes : fallbackHighlights;
  const blocks = parseReleaseNotesBlocks(noteItems);
  const technicalDetails = pickTechnicalDetails(info);
  const technicalLabel = getTechnicalDetailsLabel(langPref);

  return (
    <div
      data-desktop-update-modal="true"
      data-update-target-kind={isSelf ? "self" : "peer"}
      className="fixed inset-0 z-[88] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose?.();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="desktop-update-modal-title"
        className="hg-modal-card flex max-h-[calc(100vh-32px)] w-full max-w-[460px] flex-col overflow-hidden rounded-[3px] border border-border bg-popover text-popover-foreground shadow-[0_18px_40px_-14px_rgba(0,0,0,0.62)]"
      >
        <span className="block h-[2px] w-full shrink-0 bg-[var(--hg-accent)]" />
        <div className="hg-hatch flex shrink-0 items-center justify-between gap-3 border-b border-border px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="shrink-0 font-mono text-[13px] font-semibold text-muted-foreground">
              [ {wbCopy.hostUpdateTag || "UPDATE"} ]
            </span>
            <h2
              id="desktop-update-modal-title"
              className="truncate text-[15px] font-semibold text-foreground"
            >
              {wbCopy.hostUpdatePromptTitle || "Update Available"}
            </h2>
          </div>
          <button
            type="button"
            disabled={busy}
            aria-label={peerCopy.closeBtn || "Close"}
            onClick={() => onClose?.()}
            className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-[2px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
          >
            <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
          {targetName && (
            <div className="inline-flex max-w-full items-center gap-1.5 rounded-[2px] border border-border bg-muted/40 px-2.5 py-1 text-[13px] text-muted-foreground">
              <Laptop size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="shrink-0" />
              <span className="truncate text-foreground">{targetName}</span>
              {channelLabel && (
                <span className="ml-1 shrink-0 rounded-[2px] border border-border bg-card px-1.5 py-0.5 font-mono text-[13px] leading-none text-muted-foreground">
                  {channelLabel}
                </span>
              )}
            </div>
          )}

          <div
            data-desktop-update-versions="true"
            className="flex flex-wrap items-center gap-2 font-mono text-[13px] tabular-nums"
          >
            {fromVer && (
              <>
                <span className="rounded-[2px] border border-border bg-muted/40 px-2 py-0.5 font-semibold text-muted-foreground">
                  v{fromVer}
                </span>
                <span className="text-muted-foreground" aria-hidden="true">
                  →
                </span>
              </>
            )}
            <span className="rounded-[2px] border border-[var(--hg-accent)] bg-[var(--hg-accent)]/15 px-2 py-0.5 font-semibold text-foreground">
              v{toVer}
            </span>
            {sizeText && <span className="text-muted-foreground">{sizeText}</span>}
          </div>

          <p className="text-[13.5px] leading-relaxed text-muted-foreground">{subText}</p>

          {!canApply && upgradeCmd && (
            <code className="block overflow-x-auto rounded-[2px] border border-border bg-muted/40 px-2.5 py-2 font-mono text-[13px] text-foreground">
              {upgradeCmd}
            </code>
          )}

          {(summary || blocks.length > 0 || technicalDetails.length > 0) && (
            <div
              data-release-notes-scroll="true"
              className="max-h-[240px] space-y-2 overflow-y-auto border-l-2 border-[var(--hg-accent)] pl-3 text-[13px] leading-relaxed text-muted-foreground"
            >
              {summary && <p className="font-medium text-foreground">{summary}</p>}
              {blocks.map((blk, bIdx) => (
                <div key={bIdx} className="space-y-1">
                  {blk.heading && (
                    <div className="font-semibold text-foreground">{blk.heading}</div>
                  )}
                  {Array.isArray(blk.items) && blk.items.length > 0 && (
                    <ul className="list-disc space-y-1 pl-4">
                      {blk.items.map((item, iIdx) => (
                        <li key={iIdx}>{renderInlineNodes(item)}</li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
              {technicalDetails.length > 0 && (
                <details className="pt-1">
                  <summary className="cursor-pointer font-mono text-[13px] text-muted-foreground hover:text-foreground">
                    {technicalLabel}
                  </summary>
                  <ul className="mt-1 list-disc space-y-1 pl-4">
                    {technicalDetails.map((d, dIdx) => (
                      <li key={dIdx}>{renderInlineNodes(d)}</li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-card/60 px-5 py-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            data-desktop-update-skip="true"
            onClick={() => onSkip?.(target, toVer)}
            className="h-8 rounded-[2px] px-2.5 text-[13px] text-muted-foreground hover:text-foreground"
          >
            {peerCopy.updateSkipBtn || "Skip Version"}
          </Button>
          <div className="ml-auto flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              data-desktop-update-later="true"
              onClick={() => onLater?.(target, toVer)}
              className="h-8 rounded-[2px] px-3 text-[13px]"
            >
              {peerCopy.updateLaterBtn || "Later"}
            </Button>
            {canApply && (
              <Button
                type="button"
                size="sm"
                disabled={busy}
                data-desktop-update-now="true"
                onClick={() => onUpdateNow?.(target)}
                className="hg-accent-btn h-8 gap-1.5 rounded-[2px] border border-foreground/15 px-3 text-[13px] font-semibold"
              >
                {busy ? (
                  <RefreshCw size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={`${ICON_CLS.sm} animate-spin`} />
                ) : (
                  <Download size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                )}
                <span>{peerCopy.versionUpdateBtn || aboutCopy.updateNowBtn || "Update Now"}</span>
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
