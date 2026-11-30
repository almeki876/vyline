import { tr as uiText } from "@/i18n";
import { Avatar } from "@/components/vy-ui";
import { IconPhone, IconVideo } from "@/components/icons";

/**
 * 着信バナー — store の incomingCall（Talk Operation 由来）を表示し、
 * 応答 / 拒否（閉じる）を受け付ける。応答は useCall.answerCall が担う。
 */
export function IncomingCallBanner({
  name,
  glyph,
  color,
  imageUrl,
  callType,
  onAnswer,
  onDismiss,
}: {
  name: string;
  glyph: string;
  color: string;
  imageUrl?: string;
  callType: "audio" | "video";
  onAnswer: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="vy-fade-in fixed left-1/2 top-4 z-[70] flex w-[min(92vw,420px)] -translate-x-1/2 items-center gap-3 rounded-2xl bg-[var(--vy-surface)] px-4 py-3 shadow-2xl ring-1 ring-[var(--vy-border)]">
      <span className="relative shrink-0">
        <span
          className="absolute -inset-1 animate-ping rounded-full"
          style={{ background: `color-mix(in oklab, ${color} 30%, transparent)` }}
          aria-hidden
        />
        <Avatar glyph={glyph} color={color} size={44} imageUrl={imageUrl} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold">{name}</p>
        <p className="text-xs text-[var(--vy-text-dim)]">
          {callType === "video" ? uiText("ビデオ通話の着信") : uiText("音声通話の着信")}
        </p>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={uiText("拒否")}
        className="flex h-11 w-11 rotate-[135deg] items-center justify-center rounded-full text-white transition-transform hover:scale-105 active:scale-95"
        style={{ background: "var(--vy-danger)" }}
      >
        <IconPhone size={20} />
      </button>
      <button
        type="button"
        onClick={onAnswer}
        aria-label={uiText("応答")}
        className="flex h-11 w-11 items-center justify-center rounded-full text-white transition-transform hover:scale-105 active:scale-95"
        style={{ background: "var(--vy-accent)" }}
      >
        {callType === "video" ? <IconVideo size={20} /> : <IconPhone size={20} />}
      </button>
    </div>
  );
}
