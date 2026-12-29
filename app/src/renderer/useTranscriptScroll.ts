import { useLayoutEffect, useRef, type KeyboardEvent, type UIEvent, type WheelEvent } from 'react';
import type { TranscriptItem } from '../shared/types';

// scrollTop can be fractional at a non-integer zoom, while the heights are rounded.
const atEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 2;

/** Follow new content while at the end. An upward gesture takes precedence over layout updates. */
export function useTranscriptScroll(taskId: string, items: TranscriptItem[]) {
  const ref = useRef<HTMLDivElement>(null);
  const state = useRef({ taskId, following: true, top: 0, gestureUntil: 0 });
  const pause = () => {
    state.current.following = false;
    state.current.gestureUntil = 0;
  };
  const keep = () => {
    const el = ref.current;
    if (!el || !state.current.following) return;
    el.scrollTop = el.scrollHeight;
    state.current.top = el.scrollTop;
  };
  useLayoutEffect(() => {
    if (state.current.taskId !== taskId)
      state.current = { taskId, following: true, top: 0, gestureUntil: 0 };
    keep();
  }, [taskId, items]);
  // Attach to the current transcript before its first paint. A passive effect can
  // leave the old observer active while the new transcript already receives input.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // At most once a frame: no synchronous scrollHeight reflow on every resize while dragging (upstream v0.26.0).
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        keep();
      });
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    const follow = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== taskId) return;
      state.current.following = true;
      state.current.gestureUntil = 0;
      keep();
    };
    window.addEventListener('amw:transcript-leave-end', pause);
    window.addEventListener('amw:transcript-follow-end', follow);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('amw:transcript-leave-end', pause);
      window.removeEventListener('amw:transcript-follow-end', follow);
    };
  }, [taskId]);
  const gesture = () => { state.current.gestureUntil = performance.now() + 800; };
  const down = (el: HTMLElement) => {
    gesture();
    if (atEnd(el)) state.current.following = true;
  };
  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    if (event.deltaY < 0) pause();
    else if (event.deltaY > 0) down(event.currentTarget);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)) pause();
    else if (['ArrowDown', 'PageDown', 'End', ' '].includes(event.key)) down(event.currentTarget);
  };
  const onScroll = ({ currentTarget: el }: UIEvent<HTMLDivElement>) => {
    const s = state.current;
    if (atEnd(el)) {
      if (performance.now() <= s.gestureUntil) s.following = true;
    } else if (el.scrollTop < s.top) {
      s.following = false;
    }
    s.top = el.scrollTop;
  };
  return { ref, pause, onWheel, onKeyDown, onScroll, onPointerDown: gesture, onTouchMove: gesture };
}
