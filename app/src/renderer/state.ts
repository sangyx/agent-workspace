import { useCallback, useEffect, useRef, useState } from 'react';
import type { TranscriptItem, WorkspaceSnapshot } from '../shared/types';
import { call } from './api';
import { t } from './i18n';

/** Snapshot-on-start, then push updates from the main process (spec 03: recover from missed events). */
export function useWorkspace(): WorkspaceSnapshot | null {
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  useEffect(() => {
    let live = true;
    let pushed = false;
    const off = window.amw.onWorkspace((s) => {
      pushed = true;
      setSnapshot(s);
    });
    void call('workspace:snapshot', {}).then((s) => {
      if (live && !pushed) setSnapshot(s);
    });
    return () => {
      live = false;
      off();
    };
  }, []);
  return snapshot;
}

/** Transcripts are loaded per task on demand and kept current from pushed item upserts. */
export function useTranscripts(): {
  transcripts: Record<string, TranscriptItem[]>;
  load: (taskId: string) => void;
} {
  const [transcripts, setTranscripts] = useState<Record<string, TranscriptItem[]>>({});
  const loaded = useRef(new Set<string>());
  useEffect(
    () =>
      window.amw.onTranscript(({ items, resets }) => {
        // The native history replaced this task's transcript (resume): reload it wholesale.
        for (const taskId of resets)
          if (loaded.current.has(taskId))
            void call('transcript:get', { taskId }).then((list) => setTranscripts((prev) => ({ ...prev, [taskId]: list })));
        if (!items.some((item) => loaded.current.has(item.taskId))) return;
        setTranscripts((prev) => {
          let next: Record<string, TranscriptItem[]> | null = null;
          for (const item of items) {
            if (!loaded.current.has(item.taskId)) continue;
            if (!next) next = { ...prev };
            const list = [...(next[item.taskId] ?? [])];
            const i = list.findIndex((x) => x.id === item.id);
            if (i === -1) list.push(item);
            else list[i] = item;
            next[item.taskId] = list;
          }
          return next ?? prev;
        });
      }),
    [],
  );
  // A conversation is fetched once: pushed items and resets (which reload it) keep it current after
  // that, so opening it again costs nothing. A full transcript can be many megabytes.
  const load = useCallback((taskId: string) => {
    if (loaded.current.has(taskId)) return;
    loaded.current.add(taskId);
    void call('transcript:get', { taskId })
      .then((items) => setTranscripts((prev) => ({ ...prev, [taskId]: items })))
      .catch(() => loaded.current.delete(taskId)); // a failed fetch is tried again on the next open
  }, []);
  return { transcripts, load };
}

export function timeAgo(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 45) return t('just now');
  const m = Math.round(s / 60);
  if (m < 60) return t('{n}m ago', { n: m });
  const h = Math.round(m / 60);
  if (h < 24) return t('{n}h ago', { n: h });
  return t('{n}d ago', { n: Math.round(h / 24) });
}

/** Re-render periodically so relative times stay fresh. */
export function useTick(ms = 30_000): number {
  const [t, setT] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setT(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return t;
}

/** The conversation warmed last, and when: showing it again soon after does not warm it again. */
let lastWarm: { taskId: string; at: number } | undefined;
/** Warm now? Another conversation: yes; the same one: only once the interval (less a second for timer drift) has passed. */
export function shouldWarm(last: { taskId: string; at: number } | undefined, taskId: string, now: number, every: number): boolean {
  return !last || last.taskId !== taskId || now - last.at >= every - 1_000;
}

/**
 * Refresh the visible conversation when it is opened, on app focus and when it is shown again: that
 * is when a conversation continued in a terminal comes back into view. There is no timer: re-reading
 * a finished conversation (for Codex and ACP agents, starting their CLI) every few seconds while it
 * sits open kept the computer busy. Warming can wake a session (on an SSH host too), so returning to
 * the same conversation warms it only once the interval has passed; opening another one warms at once.
 */
export function useHistoryRefresh(taskId: string, host?: string): void {
  useEffect(() => {
    let pending = false;
    const every = host ? 30_000 : 15_000;
    const refresh = () => {
      if (pending || document.visibilityState === 'hidden') return;
      if (!shouldWarm(lastWarm, taskId, Date.now(), every)) return;
      pending = true;
      lastWarm = { taskId, at: Date.now() };
      void call('task:warm', { taskId }).catch(() => {}).finally(() => { pending = false; });
    };
    refresh();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [taskId, host]);
}
