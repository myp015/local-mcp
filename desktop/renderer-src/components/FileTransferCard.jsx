import React, { useState } from "react";
import { ArrowLeftRight, ChevronRight } from "lucide-react";
import { ICON_CLS, ICON_SIZE, ICON_STROKE } from "@/lib/icons";

export function FileTransferCard({
  copy = {},
  unreadCount = 0,
  lastPreview = "",
  onOpen,
  onDropFiles,
}) {
  const [dragOver, setDragOver] = useState(false);

  const handleDragOver = (e) => {
    if (!e.dataTransfer) return;
    e.preventDefault();
    e.stopPropagation();
    if (!dragOver) setDragOver(true);
  };

  const handleDragLeave = (e) => {
    if (e.currentTarget.contains(e.relatedTarget)) return;
    setDragOver(false);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length === 0) return;
    const paths = files
      .map((f) => window.mcpDesktop?.getPathForFile?.(f) || f?.path || "")
      .filter(Boolean);
    if (paths.length > 0) {
      onDropFiles?.(paths);
    } else {
      onOpen?.();
    }
  };

  const badgeText =
    unreadCount > 0
      ? String(copy.cardBadgeNew || "{n} new").replace("{n}", String(unreadCount))
      : "";
  const subText = lastPreview || copy.cardSub || "My Drop · Drop files or images to send";

  return (
    <button
      type="button"
      data-file-transfer-card="true"
      onClick={() => onOpen?.()}
      onDragEnter={handleDragOver}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`group flex w-full shrink-0 cursor-pointer items-center gap-2.5 rounded-[3px] border px-2.5 py-2 text-left transition-colors outline-none ${
        dragOver
          ? "border-[var(--hg-accent)] bg-[var(--hg-accent)]/16"
          : "border-[var(--hg-accent)]/35 bg-card/85 hover:border-[var(--hg-accent)]/75 hover:bg-muted/50"
      }`}
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-[2px] border border-[var(--hg-accent)]/40 bg-[var(--hg-accent)]/12 text-[var(--hg-accent)]">
        <ArrowLeftRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-[13.5px] font-semibold text-foreground">
            {copy.title || "File Transfer"}
          </span>
          {badgeText && (
            <span className="shrink-0 rounded-[2px] bg-[var(--hg-accent)] px-1.5 py-0.5 font-mono text-[13px] leading-none font-semibold text-[#16130d] tabular-nums">
              {badgeText}
            </span>
          )}
        </span>
        <span className="truncate text-[13px] text-muted-foreground">{subText}</span>
      </span>
      <ChevronRight
        size={ICON_SIZE.sm}
        strokeWidth={ICON_STROKE}
        className={`${ICON_CLS.sm} shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground`}
      />
    </button>
  );
}
