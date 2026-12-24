// VoiceNotePlayer — a WhatsApp-style voice-note player.
//
// Looks and behaves like a real WhatsApp voice note, not a browser player:
// a round green play/pause button, a waveform that fills as the note plays
// (click/tap to seek), and a duration that reads the total length when idle
// and the current time while playing, with a small mic glyph — the way
// WhatsApp shows it. The <audio> element stays, but hidden: it carries the
// sound and the metadata, never the native controls.
//
// The waveform is the REAL audio when it can be decoded: the blob behind
// `src` is decoded with AudioContext.decodeAudioData and sampled into
// peaks (samplePeaks in voiceNoteUtils.js). When decoding fails — a corrupt
// file, or no AudioContext — it falls back to a deterministic
// pseudo-waveform seeded by message id (pseudoWaveform), so the track is
// never a flat line and never changes shape between renders.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { IconMicrophone as MicrophoneIcon, IconPlayerPause as PauseIcon, IconPlayerPlay as PlayIcon } from "@tabler/icons-react";
import { formatVoiceTime, pseudoWaveform, samplePeaks } from "./voiceNoteUtils.js";

const BAR_COUNT = 40;

export default function VoiceNotePlayer({ src, messageId, onLoadedMetadata }) {
  const audioRef = useRef(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [peaks, setPeaks] = useState(null);

  // Decode the real waveform; fall back to the deterministic pseudo shape.
  useEffect(() => {
    let cancelled = false;
    setPeaks(null);
    if (!src) return undefined;
    const fallback = () => {
      if (!cancelled) setPeaks(pseudoWaveform(messageId, BAR_COUNT));
    };
    const AC =
      typeof window !== "undefined"
        ? window.AudioContext || window.webkitAudioContext
        : null;
    if (!AC) {
      fallback();
      return undefined;
    }
    let ctx = null;
    fetch(src)
      .then((r) => r.arrayBuffer())
      .then((buf) => {
        ctx = new AC();
        return ctx.decodeAudioData(buf);
      })
      .then((audioBuf) => {
        if (cancelled) return;
        const data = audioBuf.getChannelData(0);
        setPeaks(samplePeaks(data, BAR_COUNT));
      })
      .catch(fallback)
      .finally(() => {
        if (ctx && typeof ctx.close === "function") ctx.close().catch(() => {});
      });
    return () => {
      cancelled = true;
    };
  }, [src, messageId]);

  const toggle = useCallback(() => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      el.play().catch(() => setPlaying(false));
    } else {
      el.pause();
    }
  }, []);

  const seek = useCallback(
    (e) => {
      const el = audioRef.current;
      if (!el || !duration || !Number.isFinite(duration)) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      el.currentTime = frac * duration;
      setCurrentTime(frac * duration);
    },
    [duration]
  );

  const playedBars =
    duration > 0 && peaks
      ? Math.floor((currentTime / duration) * peaks.length)
      : 0;
  const bars = peaks || pseudoWaveform(messageId, BAR_COUNT);
  const timeLabel = formatVoiceTime(playing ? currentTime : duration);

  return (
    <div className="flex w-full max-w-[240px] items-center gap-2 py-0.5">
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        className="hidden"
        onLoadedMetadata={(e) => {
          setDuration(e.currentTarget.duration || 0);
          if (typeof onLoadedMetadata === "function") onLoadedMetadata();
        }}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime || 0)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setCurrentTime(0);
        }}
      />
      <button
        type="button"
        onClick={toggle}
        aria-label={playing ? "Pause voice note" : "Play voice note"}
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#008069] text-white transition hover:opacity-90 active:scale-95 dark:bg-[#25D366] dark:text-[#111B21]"
      >
        {playing ? (
          <PauseIcon className="h-4 w-4" aria-hidden="true" />
        ) : (
          <PlayIcon className="h-4 w-4 translate-x-[1px]" aria-hidden="true" />
        )}
      </button>
      <div
        role="slider"
        aria-label="Voice note progress"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration || 0)}
        aria-valuenow={Math.round(currentTime || 0)}
        onClick={seek}
        className="flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-[2px]"
      >
        {bars.map((p, i) => (
          <span
            key={i}
            style={{ height: `${Math.round(6 + p * 22)}px` }}
            className={`w-[3px] shrink-0 rounded-full ${
              i < playedBars
                ? "bg-[#008069] dark:bg-[#25D366]"
                : "bg-[#8696A0]/70 dark:bg-[#8696A0]/60"
            }`}
          />
        ))}
      </div>
      <span className="flex shrink-0 items-center gap-1 text-[11px] tabular-nums text-[#667781] dark:text-[#8696A0]">
        <span data-testid="voice-note-time">{timeLabel}</span>
        <MicrophoneIcon className="h-3.5 w-3.5" aria-hidden="true" />
      </span>
    </div>
  );
}
