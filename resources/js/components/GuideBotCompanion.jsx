// resources/js/components/GuideBotCompanion.jsx
// Perf Batch 1: the bottom roaming Cube companion, split out of
// FeatureGuideBot.jsx so the 696 KB Guide Bot chunk (knowledge data,
// chat, tours) downloads only when the bot is first opened. The mascot
// itself, its tricks and click-to-open behaviour are unchanged.
import React, { useState, useEffect, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import { GuideBotAvatar } from "./GuideBotTrigger.jsx";

// Stationary tricks performed along the bottom
const STATIONARY_TRICKS = [
  { id: "rubiks", durationMs: 3600, badge: "Solving Cube" },
  { id: "headphones", durationMs: 3600, badge: "Music Vibe" },
  { id: "backflip", durationMs: 2600, badge: "360° Flip!" },
  { id: "dance", durationMs: 3400, badge: "Robot Boogie" },
  { id: "juggle", durationMs: 3200, badge: "Cube Juggle" },
  { id: "shades", durationMs: 3000, badge: "Cool Shades" },
  { id: "charge", durationMs: 3000, badge: "Supercharge" },
  { id: "scan", durationMs: 2800, badge: "Screen Scan" },
];


const TRICK_BADGES = {
  rubiks: "Solving Cube",
  headphones: "Music Vibe",
  spy: "Inspecting",
  backflip: "360° Flip!",
  dance: "Robot Boogie",
  juggle: "Cube Juggle",
  shades: "Cool Shades",
  charge: "Supercharge",
  scan: "Screen Scan",
  hoverboard: "Hover-Glide",
  sleep: "Resting...",
  wake: "Ready!",
};

/**
 * Bottom Free-Roaming Full-Body Cube Companion (`RoamingCubeCompanion`):
 * - Roams freely along the bottom of the app with a cute walking cycle, full Cube body,
 *   and an autonomous Finite State Machine that performs 8 entertaining tricks:
 *   ('backflip', 'dance', 'hoverboard', 'juggle', 'shades', 'charge', 'scan', 'sleep' + 'wake').
 * - Portaled to `document.body` inside a viewport-clipped fixed container so it never affects
 *   layout or causes horizontal overflow.
 */
export default function RoamingCubeCompanion({ onOpen, screenTitle }) {
  const mascotBtnRef = useRef(null);
  const stateRef = useRef({
    x: 320,
    bottomOffset: 6,
    isWalking: false,
    walkDirection: "left",
    moveDurationMs: 0,
    activeTrick: "dance",
    isVanishing: false,
    isHovered: false,
  });
  const roamTimerRef = useRef(null);
  const actionEndTimerRef = useRef(null);
  const lastTrickRef = useRef("dance");
  const lastUserActivityRef = useRef(Date.now());
  const stepCounterRef = useRef(0);
  const sidebarBoundsCacheRef = useRef({ minX: 28, ts: 0 });

  const [state, setState] = useState(() => {
    const startX =
      typeof window !== "undefined"
        ? Math.max(140, Math.min(window.innerWidth - 140, Math.round(window.innerWidth * 0.56)))
        : 320;
    const initial = {
      x: startX,
      bottomOffset: 6,
      isWalking: false,
      walkDirection: "left",
      moveDurationMs: 0,
      activeTrick: "dance",
      isVanishing: false,
      isHovered: false,
    };
    stateRef.current = initial;
    return initial;
  });

  const updateState = useCallback((patch) => {
    setState((prev) => {
      const next = typeof patch === "function" ? patch(prev) : { ...prev, ...patch };
      stateRef.current = next;
      return next;
    });
  }, []);

  const pickNextTrick = useCallback(() => {
    const candidates = STATIONARY_TRICKS.filter((t) => t.id !== lastTrickRef.current);
    const chosen =
      candidates[Math.floor(Math.random() * candidates.length)] || STATIONARY_TRICKS[0];
    lastTrickRef.current = chosen.id;
    return chosen;
  }, []);

  const findSafeSpot = useCallback((avoidX = null, currentX = stateRef.current.x) => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return { x: 320, bottomOffset: 6 };
    }

    const vw = window.innerWidth;
    const cubeW = 68;
    const now = Date.now();

    if (now - sidebarBoundsCacheRef.current.ts > 4000) {
      let minX = 28;
      const sidebarEl = document.querySelector(".workspace-sidebar");
      if (sidebarEl) {
        const sbRect = sidebarEl.getBoundingClientRect();
        if (sbRect.width > 0 && sbRect.right > 0 && sbRect.left >= 0 && sbRect.right < vw * 0.5) {
          minX = Math.max(28, Math.ceil(sbRect.right + 20));
        }
      }
      sidebarBoundsCacheRef.current = { minX, ts: now };
    }

    const minX = sidebarBoundsCacheRef.current.minX;
    const maxX = Math.max(minX + 40, vw - cubeW - 48);

    const safeSlots = [];
    for (let candX = minX; candX <= maxX; candX += 36) {
      safeSlots.push(candX);
    }

    if (safeSlots.length > 0) {
      if (typeof avoidX === "number") {
        const farSlots = safeSlots.filter((sx) => Math.abs(sx + cubeW / 2 - avoidX) >= 140);
        if (farSlots.length > 0) {
          farSlots.sort(
            (a, b) => Math.abs(b + cubeW / 2 - avoidX) - Math.abs(a + cubeW / 2 - avoidX)
          );
          return { x: farSlots[0], bottomOffset: 6 };
        }
      }

      const strollSlots = safeSlots.filter(
        (sx) => Math.abs(sx - currentX) >= 90 && Math.abs(sx - currentX) <= 360
      );
      const pool = strollSlots.length > 0 ? strollSlots : safeSlots;
      const chosen = pool[Math.floor(Math.random() * pool.length)];
      return { x: chosen, bottomOffset: 6 };
    }

    return { x: Math.round((minX + maxX) * 0.62), bottomOffset: 6 };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let isCancelled = false;

    const clearTimers = () => {
      if (roamTimerRef.current) window.clearTimeout(roamTimerRef.current);
      if (actionEndTimerRef.current) window.clearTimeout(actionEndTimerRef.current);
    };

    const runCycle = (delayMs = 900) => {
      if (isCancelled) return;
      if (roamTimerRef.current) window.clearTimeout(roamTimerRef.current);

      roamTimerRef.current = window.setTimeout(() => {
        if (isCancelled) return;

        if (typeof document !== "undefined" && document.hidden) {
          runCycle(3000);
          return;
        }

        const cur = stateRef.current;
        if (cur.isVanishing) return;

        if (cur.isHovered) {
          runCycle(1200);
          return;
        }

        const inactiveMs = Date.now() - lastUserActivityRef.current;
        if (inactiveMs > 45000) {
          if (cur.activeTrick !== "sleep") {
            updateState({
              isWalking: false,
              moveDurationMs: 0,
              activeTrick: "sleep",
            });
          }
          runCycle(3500);
          return;
        }

        stepCounterRef.current += 1;
        const doStationaryTrick = stepCounterRef.current % 3 !== 0;

        if (doStationaryTrick) {
          const trickSpec = pickNextTrick();
          updateState({
            isWalking: false,
            moveDurationMs: 0,
            activeTrick: trickSpec.id,
          });

          if (actionEndTimerRef.current) window.clearTimeout(actionEndTimerRef.current);
          actionEndTimerRef.current = window.setTimeout(() => {
            if (isCancelled) return;
            updateState((prev) =>
              prev.activeTrick === trickSpec.id ? { ...prev, activeTrick: null } : prev
            );
            runCycle(1100);
          }, trickSpec.durationMs);
          return;
        }

        const nextSpot = findSafeSpot(null, cur.x);
        const dist = Math.abs(nextSpot.x - cur.x);

        if (dist < 30 && nextSpot.bottomOffset === cur.bottomOffset) {
          const trickSpec = pickNextTrick();
          updateState({
            isWalking: false,
            moveDurationMs: 0,
            activeTrick: trickSpec.id,
          });
          if (actionEndTimerRef.current) window.clearTimeout(actionEndTimerRef.current);
          actionEndTimerRef.current = window.setTimeout(() => {
            if (isCancelled) return;
            updateState({ activeTrick: null });
            runCycle(1100);
          }, trickSpec.durationMs);
          return;
        }

        const useHoverboard = dist >= 140 && Math.random() < 0.55;
        const speedPxPerSec = useHoverboard ? 115 : 75;
        const durationMs = Math.min(
          3400,
          Math.max(1200, Math.round((dist / speedPxPerSec) * 1000))
        );
        const dir = nextSpot.x < cur.x ? "left" : "right";

        updateState({
          x: nextSpot.x,
          bottomOffset: nextSpot.bottomOffset,
          isWalking: !useHoverboard,
          walkDirection: dir,
          moveDurationMs: durationMs,
          activeTrick: useHoverboard ? "hoverboard" : null,
        });

        if (actionEndTimerRef.current) window.clearTimeout(actionEndTimerRef.current);
        actionEndTimerRef.current = window.setTimeout(() => {
          if (isCancelled) return;
          updateState({
            isWalking: false,
            moveDurationMs: 0,
            activeTrick: null,
          });
          runCycle(600);
        }, durationMs);
      }, delayMs);
    };

    const initialSpot = findSafeSpot(null, stateRef.current.x);
    updateState({
      x: initialSpot.x,
      bottomOffset: initialSpot.bottomOffset,
      moveDurationMs: 0,
      activeTrick: "dance",
    });
    runCycle(2600);

    return () => {
      isCancelled = true;
      clearTimers();
    };
  }, [findSafeSpot, pickNextTrick, updateState]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const recordUserActivity = () => {
      const now = Date.now();
      if (now - lastUserActivityRef.current < 1500 && stateRef.current.activeTrick !== "sleep") {
        return;
      }
      lastUserActivityRef.current = now;
      if (stateRef.current.activeTrick === "sleep") {
        updateState({
          activeTrick: "wake",
          isWalking: false,
        });
        window.setTimeout(() => {
          updateState((prev) =>
            prev.activeTrick === "wake" ? { ...prev, activeTrick: "backflip" } : prev
          );
        }, 480);
      }
    };

    const handleFocusIn = (e) => {
      recordUserActivity();
      const target = e.target;
      if (!target || typeof target.getBoundingClientRect !== "function") return;
      if (target.closest?.("[data-roaming-cube]")) return;
      const r = target.getBoundingClientRect();
      const vh = window.innerHeight;
      const cur = stateRef.current;
      const cubeLeft = cur.x - 10;
      const cubeRight = cur.x + 78;
      const cubeTop = vh - cur.bottomOffset - 86;

      if (r.bottom >= cubeTop && r.right >= cubeLeft && r.left <= cubeRight) {
        const next = findSafeSpot(r.left + r.width / 2, cur.x);
        const dir = next.x < cur.x ? "left" : "right";
        updateState({
          x: next.x,
          bottomOffset: next.bottomOffset,
          isWalking: true,
          walkDirection: dir,
          moveDurationMs: 420,
          activeTrick: null,
        });
        window.setTimeout(() => {
          updateState({ isWalking: false, moveDurationMs: 0 });
        }, 440);
      }
    };

    window.addEventListener("focusin", handleFocusIn, { passive: true });
    window.addEventListener("keydown", recordUserActivity, { passive: true });
    window.addEventListener("pointerdown", recordUserActivity, { passive: true });

    return () => {
      window.removeEventListener("focusin", handleFocusIn);
      window.removeEventListener("keydown", recordUserActivity);
      window.removeEventListener("pointerdown", recordUserActivity);
    };
  }, [findSafeSpot, updateState]);

  if (typeof document === "undefined") return null;

  const handleClickMascot = () => {
    updateState({
      isVanishing: true,
      isWalking: false,
      activeTrick: null,
    });
    window.setTimeout(() => {
      onOpen?.();
    }, 140);
  };

  const pillText = state.isHovered
    ? "Ask Guide Bot"
    : state.activeTrick && TRICK_BADGES[state.activeTrick]
    ? TRICK_BADGES[state.activeTrick]
    : null;

  return createPortal(
    <div
      data-roaming-cube="true"
      className="guidebot-companion hidden md:block fixed inset-x-0 bottom-0 h-32 z-40 pointer-events-none overflow-hidden select-none"
    >
      <div
        className="absolute bottom-0 left-0 pointer-events-none"
        style={{
          transform: `translate3d(${state.x}px, -${state.bottomOffset}px, 0)`,
          transitionProperty: "transform",
          transitionDuration: `${state.moveDurationMs}ms`,
          transitionTimingFunction: "linear",
        }}
      >
        <button
          ref={mascotBtnRef}
          type="button"
          data-roaming-cube="true"
          onClick={handleClickMascot}
          onMouseEnter={() => updateState({ isHovered: true })}
          onMouseLeave={() => updateState({ isHovered: false })}
          aria-label="Open Guide Bot"
          title={screenTitle ? `Guide Bot — Explain ${screenTitle}` : "Click to open Guide Bot"}
          className={`group relative pointer-events-auto flex flex-col items-center cursor-pointer focus:outline-hidden transition-all duration-200 ${
            state.isVanishing
              ? "opacity-0 -translate-y-6 scale-75"
              : "opacity-100 translate-y-0 scale-100 hover:-translate-y-1"
          }`}
        >
          <span
            className={`mb-1.5 px-2.5 py-0.5 rounded-full text-[10.5px] font-extrabold whitespace-nowrap shadow-md border transition-all duration-200 pointer-events-none ${
              pillText
                ? "opacity-100 translate-y-0 scale-100"
                : "opacity-0 translate-y-1 scale-95"
            } ${
              state.isHovered
                ? "bg-blue-600 text-white border-blue-400"
                : "bg-slate-900/95 text-white border-slate-700 dark:bg-white/95 dark:text-slate-900 dark:border-slate-200"
            }`}
          >
            {pillText || "Guide Bot"}
          </span>

          <GuideBotAvatar
            className="w-[72px] h-[84px] drop-shadow-lg"
            fullBody={true}
            walking={state.isWalking}
            walkDirection={state.walkDirection}
            waving={state.isHovered}
            trick={state.activeTrick}
          />
        </button>
      </div>
    </div>,
    document.body
  );
}
