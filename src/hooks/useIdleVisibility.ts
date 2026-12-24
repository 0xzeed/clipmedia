import { useEffect, useRef, useState } from 'react';

const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Tracks both browser tab visibility (`document.hidden`) and user inactivity (>5 min).
 * Automatically pauses background polling when the tab is hidden or unattended, and
 * fires `onResume` once when the user returns.
 */
export function useIdleVisibility(options?: {
  idleTimeoutMs?: number;
  enabled?: boolean;
  onResume?: () => void;
}): { isVisible: boolean; isIdle: boolean; shouldPoll: boolean } {
  const idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const enabled = options?.enabled !== false;
  const onResumeRef = useRef(options?.onResume);
  onResumeRef.current = options?.onResume;

  const [isVisible, setIsVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : !document.hidden
  );
  const [isIdle, setIsIdle] = useState<boolean>(false);
  const wasPausedRef = useRef<boolean>(false);
  const lastActivityRef = useRef<number>(Date.now());

  useEffect(() => {
    if (!enabled || typeof window === 'undefined' || typeof document === 'undefined') return;

    let idleTimer: number | null = null;

    const scheduleIdleCheck = () => {
      if (idleTimer !== null) window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => {
        if (Date.now() - lastActivityRef.current >= idleTimeoutMs) {
          setIsIdle(true);
        }
      }, idleTimeoutMs + 250);
    };

    const markActive = () => {
      const now = Date.now();
      if (now - lastActivityRef.current < 1500 && !isIdle) return;
      lastActivityRef.current = now;
      setIsIdle(false);
      scheduleIdleCheck();
    };

    const handleVisibilityChange = () => {
      const visible = !document.hidden;
      setIsVisible(visible);
      if (visible) {
        lastActivityRef.current = Date.now();
        setIsIdle(false);
        scheduleIdleCheck();
      }
    };

    scheduleIdleCheck();
    const events: Array<keyof WindowEventMap> = [
      'pointerdown',
      'mousemove',
      'keydown',
      'scroll',
      'touchstart',
    ];
    for (const ev of events) {
      window.addEventListener(ev, markActive, { passive: true });
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      if (idleTimer !== null) window.clearTimeout(idleTimer);
      for (const ev of events) {
        window.removeEventListener(ev, markActive);
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [enabled, idleTimeoutMs, isIdle]);

  const shouldPoll = enabled && isVisible && !isIdle;

  useEffect(() => {
    if (!shouldPoll) {
      wasPausedRef.current = true;
      return;
    }
    if (wasPausedRef.current) {
      wasPausedRef.current = false;
      onResumeRef.current?.();
    }
  }, [shouldPoll]);

  return { isVisible, isIdle, shouldPoll };
}
