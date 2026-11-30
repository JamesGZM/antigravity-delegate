import { useEffect, useState } from "react";
import { isTaskActive, type TaskStatus } from "../types.js";

export function formatElapsed(startedAt: string | null, completedAt: string | null, nowMs: number): string {
  if (!startedAt) return "";
  const start = Date.parse(startedAt);
  if (Number.isNaN(start)) return "";
  const end = completedAt ? Date.parse(completedAt) : nowMs;
  const sec = Math.max(0, Math.floor((end - start) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${String(rem).padStart(2, "0")}s`;
}

export function StatusDot({ status }: { status: TaskStatus }) {
  const cls =
    status === "waiting"
      ? "waiting"
      : isTaskActive(status)
        ? "running"
        : status === "completed"
          ? "completed"
          : "failed";
  return <span className={`status-dot ${cls}`} title={status} />;
}

export function LiveElapsed({
  status,
  startedAt,
  completedAt,
}: {
  status: TaskStatus;
  startedAt: string | null;
  completedAt: string | null;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const active = isTaskActive(status);

  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);

  const formatted = formatElapsed(startedAt, completedAt, nowMs);
  if (!formatted) return null;
  return <span className="tabular-nums mono" style={{ fontSize: 11, opacity: 0.75 }}>{formatted}</span>;
}
