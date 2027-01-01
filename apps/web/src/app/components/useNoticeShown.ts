import { useEffect } from "react";

export function useNoticeShown(onShown?: () => void) {
  useEffect(() => {
    if (!onShown) return;
    if (!document.hidden) {
      onShown();
      return;
    }
    const show = () => {
      if (!document.hidden) onShown();
    };
    document.addEventListener("visibilitychange", show);
    return () => document.removeEventListener("visibilitychange", show);
  }, [onShown]);
}
