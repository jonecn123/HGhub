import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { Episode } from "./types";

export type DownloadTarget = {
  videoId: number;
  title: string;
  episodes: Episode[];
};

type Ctx = {
  target: DownloadTarget;
  open: boolean;
  minimized: boolean;
  /** 从任意页面打开下载弹层 */
  start: (t: DownloadTarget) => void;
  setOpen: (v: boolean) => void;
  setMinimized: (v: boolean) => void;
};

const empty: DownloadTarget = { videoId: 0, title: "", episodes: [] };
const DownloadCtx = createContext<Ctx | null>(null);

/**
 * 下载弹层的全局宿主。弹层本体挂在 App 根上，切页/回列表都不会卸载，
 * 所以最小化胶囊在任何页面都能看到并展开。
 */
export function DownloadHost({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<DownloadTarget>(empty);
  const [open, setOpen] = useState(false);
  const [minimized, setMinimized] = useState(false);

  const start = useCallback((t: DownloadTarget) => {
    setTarget(t);
    setMinimized(false);
    setOpen(true);
  }, []);

  const value = useMemo(
    () => ({ target, open, minimized, start, setOpen, setMinimized }),
    [target, open, minimized, start],
  );
  return <DownloadCtx.Provider value={value}>{children}</DownloadCtx.Provider>;
}

export function useDownloadHost(): Ctx {
  const c = useContext(DownloadCtx);
  if (!c) throw new Error("useDownloadHost 必须在 DownloadHost 内使用");
  return c;
}
