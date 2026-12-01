import { useCallback, useEffect, useRef, useState } from 'react';
import type { Toast } from '../utils/send-status';

/** How long a toast stays. */
export const TOAST_MS = 4_000;

/** The toasts on screen: one per chat at a time, so a new one replaces the old and starts its 4 s again. */
export function useToasts(): { toasts: readonly Toast[]; show(toast: Toast): void } {
  const [toasts, setToasts] = useState<readonly Toast[]>([]);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const show = useCallback((toast: Toast) => {
    clearTimeout(timers.current.get(toast.convId));
    setToasts((current) => [...current.filter((t) => t.convId !== toast.convId), toast]);
    timers.current.set(toast.convId, setTimeout(() => {
      timers.current.delete(toast.convId);
      setToasts((current) => current.filter((t) => t.convId !== toast.convId));
    }, TOAST_MS));
  }, []);

  useEffect(() => () => { for (const timer of timers.current.values()) clearTimeout(timer); timers.current.clear(); }, []);
  return { toasts, show };
}
