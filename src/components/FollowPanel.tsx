import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  DOWNLOAD_EVENT, api,
  type DownloadNaming, type DownloadProgress, type DownloadSummary,
  type FollowSearchItem, type FollowShow,
} from "../api";
import { useStore } from "../store";
import { ICheck, IExpand, IRefresh, ISparkF } from "../icons";

type Row = FollowShow & {
  /** 搜索反查的候选，用户点选后登记 */
  candidates?: FollowSearchItem[];
  searching?: boolean;
  /** 本轮补下的集 */
  todo?: number[];
  state?: "idle" | "queued" | "running" | "done" | "error";
  msg?: string;
};

type Prefs = {
  naming: DownloadNaming;
  quality: "main" | "hevc";
  remux: boolean;
  concurrency: number;
};

const PREFS_KEY = "hg.download.prefs";
function readPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { naming: "e_title", quality: "main", remux: true, concurrency: 4 };
    const p = JSON.parse(raw) as Partial<Prefs>;
    return {
      naming: p.naming || "e_title",
      quality: p.quality || "main",
      remux: p.remux !== false,
      concurrency: p.concurrency || 4,
    };
  } catch {
    return { naming: "e_title", quality: "main", remux: true, concurrency: 4 };
  }
}

/**
 * 自动追更：扫描下载目录，列出连载中的剧，按缺集串行补下。
 * 下载共用的 RunGuard 只允许一个任务，所以这里显式排队，不和手动下载抢。
 */
export default function FollowPanel({ open, dir }: { open: boolean; dir: string }) {
  const { toast } = useStore();
  const [rows, setRows] = useState<Row[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [root, setRoot] = useState("");
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ show: string; text: string; pct: number } | null>(null);
  const alive = useRef(true);
  const prefs = useRef<Prefs>(readPrefs());

  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  // 进度事件：只在本面板追更期间显示；手动下载的进度由全局胶囊负责。
  useEffect(() => {
    if (!open || !running) return;
    let un: (() => void) | undefined;
    listen<DownloadProgress>(DOWNLOAD_EVENT, (e) => {
      const p = e.payload;
      if (!alive.current) return;
      if (p.phase === "progress" || p.phase === "ep_start") {
        const pct = p.seg_total ? Math.round(((p.seg_done || 0) / p.seg_total) * 100) : 0;
        setProgress({ show: `E${String(p.ep).padStart(2, "0")}`, text: p.ep_title || "", pct });
      } else if (p.phase === "done") {
        setProgress(null);
      }
    }).then((u) => { if (alive.current) un = u; else u(); }).catch(() => {});
    return () => un?.();
  }, [open, running]);

  const scan = async () => {
    setLoading(true);
    setRows([]);
    setSkipped([]);
    setProgress(null);
    try {
      const r = await api.followScan(dir);
      if (!alive.current) return;
      setRoot(r.root);
      setSkipped(r.skipped);
      setRows(r.shows.map((s) => ({
        ...s,
        todo: s.total && s.id > 0
          ? Array.from({ length: s.total }, (_, i) => i + 1).filter((n) => !s.have.includes(n))
          : [],
        state: "idle",
      })));
      const todo = r.shows.reduce((n, s) => n + (s.total && s.id > 0
        ? Array.from({ length: s.total }, (_, i) => i + 1).filter((x) => !s.have.includes(x)).length
        : 0), 0);
      toast(todo ? `发现 ${todo} 集待补` : "没有需要补的剧集", todo ? "ok" : "info");
    } catch (e) {
      toast((e as Error).message || "扫描失败", "info");
    } finally {
      if (alive.current) setLoading(false);
    }
  };

  useEffect(() => { if (open) void scan(); }, [open, dir]);

  const search = async (i: number) => {
    const row = rows[i];
    if (!row) return;
    setRows((prev) => prev.map((r, k) => (k === i ? { ...r, searching: true } : r)));
    try {
      const r = await api.followSearch(row.show);
      if (!alive.current) return;
      setRows((prev) => prev.map((x, k) => (k === i ? { ...x, searching: false, candidates: r.items } : x)));
      if (!r.items.length) toast("没有搜到同名剧集", "info");
    } catch (e) {
      setRows((prev) => prev.map((x, k) => (k === i ? { ...x, searching: false } : x)));
      toast((e as Error).message || "搜索失败", "info");
    }
  };

  const confirm = async (i: number, item: FollowSearchItem) => {
    const row = rows[i];
    if (!row) return;
    try {
      await api.followSubAdd(row.show, item.id, true);
      const total = item.episode_count || 0;
      const todo = total ? Array.from({ length: total }, (_, k) => k + 1).filter((n) => !row.have.includes(n)) : [];
      setRows((prev) => prev.map((r, k) => (k === i
        ? { ...r, id: item.id, confirmed: true, total, todo, state: "idle", candidates: undefined, error: null }
        : r)));
      toast(`已登记「${row.show}」`, "ok");
    } catch (e) {
      toast((e as Error).message || "登记失败", "info");
    }
  };

  const run = async () => {
    const jobs = rows.filter((r) => r.id > 0 && (r.todo?.length || 0) > 0);
    if (!jobs.length) {
      toast("没有可补的剧集（未确认 ID 的请先搜索确认）", "info");
      return;
    }
    setRunning(true);
    const p = prefs.current;
    let ok = 0;
    let failed = 0;
    try {
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!row.id || !row.todo?.length) continue;
        setRows((prev) => prev.map((r, k) => (k === i ? { ...r, state: "running" } : r)));
        try {
          const summary: DownloadSummary = await api.downloadEpisodes({
            id: row.id,
            title: row.show,
            eps: row.todo,
            dir: dir || root || "",
            quality: p.quality,
            naming: p.naming,
            remux: p.remux ? "auto" : "off",
            concurrency: p.concurrency,
            overwrite: false,
          });
          ok += summary.ok;
          failed += summary.failed;
          setRows((prev) => prev.map((r, k) => (k === i
            ? { ...r, state: "done", have: [...new Set([...r.have, ...row.todo!])].sort((a, b) => a - b), todo: [] }
            : r)));
        } catch (e) {
          failed += row.todo.length;
          setRows((prev) => prev.map((r, k) => (k === i ? { ...r, state: "error", msg: (e as Error).message } : r)));
        }
      }
      toast(`追更完成：成功 ${ok} 集${failed ? ` · 失败 ${failed}` : ""}`, failed ? "info" : "ok");
      void scan();
    } finally {
      if (alive.current) setRunning(false);
      setProgress(null);
    }
  };

  if (!open) return null;
  const todoAll = rows.reduce((n, r) => n + (r.todo?.length || 0), 0);
  const needConfirm = rows.filter((r) => r.id === 0).length;

  return (
    <div className="mt-3 rounded-(--r-md) bg-s2 divide-y divide-s3">
      <div className="flex items-center gap-2 px-3.5 py-3">
        <ISparkF size={15} className="text-primary" />
        <div className="flex-1 min-w-0">
          <div className="text-[12.5px] text-on">追更扫描</div>
          <div className="text-[10.5px] text-mut truncate">
            {loading ? "扫描中…" : root ? `${root} · ${rows.length} 部连载${skipped.length ? ` · 跳过 ${skipped.length} 部完结` : ""}` : "先扫描下载目录"}
          </div>
        </div>
        <button onClick={() => void scan()} disabled={loading || running} aria-label="重新扫描"
          className="w-7 h-7 rounded-full bg-s3 grid place-items-center text-mut pressable disabled:opacity-50">
          <IRefresh size={13} />
        </button>
      </div>

      {rows.map((r, i) => {
        const done = r.total ? r.have.filter((n) => n <= r.total).length : r.have.length;
        const pct = r.total ? Math.min(100, Math.round((done / r.total) * 100)) : 0;
        return (
          <div key={r.show} className="px-3.5 py-3">
            <div className="flex items-start gap-2">
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="text-[12px] text-on truncate">{r.show}</span>
                  {r.confirmed && <ICheck size={12} className="text-mint shrink-0" />}
                  {!!r.error && <span className="text-[10px] text-danger">{r.error}</span>}
                </div>
                <div className="text-[10.5px] text-mut mt-0.5 tabular-nums">
                  {r.total ? `本地 ${done}/${r.total} 集` : `本地 ${done} 集`}
                  {!!r.todo?.length && <span className="text-primary"> · 待补 {r.todo.length} 集</span>}
                </div>
              </div>
              {r.id === 0 && (
                <button onClick={() => void search(i)} disabled={r.searching || running}
                  className="shrink-0 h-7 px-2.5 rounded-(--r-ctl) bg-s3 text-[11px] text-on/80 pressable disabled:opacity-50">
                  {r.searching ? "搜索中…" : "查找 ID"}
                </button>
              )}
            </div>
            {r.total > 0 && (
              <div className="h-1 rounded-full bg-s3 mt-2 overflow-hidden">
                <div className="h-full bg-primary transition-all" style={{ width: `${pct}%` }} />
              </div>
            )}
            {/* 搜索反查的结果必须人工确认，标黄提示 */}
            {!!r.candidates?.length && (
              <div className="mt-2 rounded-(--r-sm) bg-s3 p-2">
                <div className="text-[10.5px] text-amber mb-1.5">搜到候选，请确认是否同一部剧：</div>
                <div className="flex flex-wrap gap-1.5">
                  {r.candidates.map((c) => (
                    <button key={c.id} onClick={() => void confirm(i, c)}
                      className="h-7 px-2 rounded-(--r-ctl) bg-s3 text-[10.5px] text-on pressable truncate max-w-[180px]">
                      #{c.id} {c.title}{c.episode_count ? ` (${c.episode_count}集)` : ""}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {r.state === "error" && <div className="text-[10.5px] text-danger mt-1.5">{r.msg}</div>}
          </div>
        );
      })}

      {!rows.length && !loading && (
        <div className="px-3.5 py-5 text-center text-[11px] text-mut">
          未找到连载中的剧集目录（名字含「完结」的会自动跳过）
        </div>
      )}

      {running && progress && (
        <div className="px-3.5 py-2.5">
          <div className="flex items-center justify-between text-[10.5px] text-mut">
            <span className="truncate">{progress.show} {progress.text}</span>
            <span className="tabular-nums">{progress.pct}%</span>
          </div>
          <div className="h-1 rounded-full bg-s3 mt-1.5 overflow-hidden">
            <div className="h-full bg-primary transition-all" style={{ width: `${progress.pct}%` }} />
          </div>
        </div>
      )}

      <div className="flex items-center gap-2 px-3.5 py-3">
        <div className="flex-1 text-[10.5px] text-mut">
          {needConfirm > 0 ? `${needConfirm} 部剧需要先确认 ID` : `${todoAll} 集待补`}
        </div>
        <button onClick={() => void run()} disabled={running || !todoAll}
          className="h-8 px-3 rounded-(--r-ctl) bg-primary text-[11.5px] font-semibold text-on-primary pressable disabled:opacity-50">
          {running ? "追更中…" : `开始追更${todoAll ? ` (${todoAll})` : ""}`}
        </button>
      </div>
    </div>
  );
}
