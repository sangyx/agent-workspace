import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { draftText, setDraftText, useDraft } from '../drafts';
import { t } from '../i18n';
import { mathSelection, passageRange, revisionRequest, selectedPassage, type Passage, type WritingComment } from '../writing-comments';
import { Icon } from './bits';
import { DictateButton } from './DictateButton';
import { joinSpeech } from '../voice/compose';
import { Modal } from './Dialogs';
import { Markdown } from './Markdown';

// Keep unfinished comments in this window only. Closing the canvas never edits the original reply.
const pending = new Map<string, WritingComment[]>();

export function WritingCanvas({ taskId, itemId, text, initial, close }: {
  taskId: string; itemId: string; text: string; initial?: Passage; close: () => void;
}) {
  const key = JSON.stringify([taskId, itemId]);
  const [comments, setComments] = useState(() => {
    const saved = pending.get(key) ?? [];
    if (initial && saved.some((c) => c.start === initial.start && c.end === initial.end && !c.note.trim())) return saved;
    return initial ? [...saved, { ...initial, note: '' }] : saved;
  });
  const [inChat, setInChat] = useState(false);
  const scroll = useRef({ article: 0, list: 0 });
  const [copyStatus, setCopyStatus] = useState('');
  const [selected, setSelected] = useState<Passage>();
  const [active, setActive] = useState(() => initial
    ? comments.findIndex((c) => c.start === initial.start && c.end === initial.end && !c.note.trim())
    : 0);
  const [draft] = useDraft(taskId);
  const article = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const request = revisionRequest(comments);
  const command = /^[!/]/.test(draft.trimStart());
  useLayoutEffect(() => {
    if (comments.length) pending.set(key, comments);
    else pending.delete(key);
  }, [comments, key]);

  useLayoutEffect(() => {
    const root = article.current;
    if (!root) return;
    const ranges = comments.map((c) => passageRange(root, c));
    if (CSS.highlights) {
      CSS.highlights.set('writing-mark', new Highlight(...ranges.filter((r): r is Range => !!r)));
      const focus = ranges[active];
      if (focus) CSS.highlights.set('writing-focus', new Highlight(focus));
    }
    return () => {
      CSS.highlights?.delete('writing-mark');
      CSS.highlights?.delete('writing-focus');
    };
  }, [comments, active, inChat]);

  function jump(index: number) {
    setActive(index);
    const root = article.current;
    const range = root && passageRange(root, comments[index]);
    if (root && range) root.scrollTop += range.getBoundingClientRect().top - root.getBoundingClientRect().top - 60;
  }
  useLayoutEffect(() => {
    if (initial) jump(active);
  }, []);
  useLayoutEffect(() => {
    if (comments[active] && !comments[active].note) list.current?.querySelectorAll('textarea')[active]?.focus();
  }, [comments.length]);

  function viewChat() {
    scroll.current = { article: article.current!.scrollTop, list: list.current!.scrollTop };
    setSelected(undefined);
    setCopyStatus('');
    setInChat(true);
  }

  useLayoutEffect(() => {
    if (inChat || !article.current || !list.current) return;
    const saved = scroll.current;
    if (saved.article || saved.list) {
      article.current.scrollTop = saved.article;
      list.current.scrollTop = saved.list;
    }
  }, [inChat]);

  function readSelection() {
    setCopyStatus('');
    setSelected(selectedPassage(article.current, window.getSelection()));
  }

  async function copy() {
    if (!selected) return;
    try {
      await navigator.clipboard.writeText(selected.quote);
      setCopyStatus(t('Copied'));
    } catch {
      setCopyStatus(t('Copy failed'));
    }
  }

  function add() {
    if (!selected) return;
    setCopyStatus('');
    setActive(comments.length);
    setComments([...comments, { ...selected, note: '' }]);
    window.getSelection()?.removeAllRanges();
    setSelected(undefined);
  }

  function transfer() {
    const current = draftText(taskId);
    if (!request || /^[!/]/.test(current.trimStart())) return;
    setDraftText(taskId, current.trim() ? current + '\n\n' + request : request);
    pending.delete(key);
    close();
  }

  if (inChat) return createPortal(
    <button type="button" className="btn writing-resume" onClick={() => setInChat(false)} data-testid="canvas-resume">
      <Icon name="pencil" size={13} /> {t('Resume canvas')} · {comments.length}
    </button>, document.body,
  );

  return createPortal(
    <Modal title={t('Writing canvas')} onClose={close}>
      <div className="writing-review" data-testid="writing-canvas">
        <div className="writing-toolbar">
          <button type="button" className="btn btn-sm" data-testid="canvas-chat" onClick={viewChat}>{t('View chat')}</button>
          <span className="muted">{t('Select a passage in the reply to comment on it.')}</span>
          <button type="button" className="btn btn-sm" disabled={!selected} onMouseDown={(e) => e.preventDefault()} onClick={copy} data-testid="canvas-copy">
            <Icon name="copy" size={13} /> <span aria-live="polite">{copyStatus || t('Copy selection')}</span>
          </button>
          <button type="button" className="btn btn-sm" disabled={!selected} onMouseDown={(e) => e.preventDefault()} onClick={add} data-testid="canvas-add">
            <Icon name="plus" size={13} /> {t('Add comment')}
          </button>
        </div>
        <article ref={article} tabIndex={0} data-skin="chat" onMouseUp={readSelection} onKeyUp={readSelection}
          onCopy={(event) => {
            const selection = window.getSelection();
            if (!selection?.rangeCount || selection.isCollapsed) return;
            const math = mathSelection(selection.getRangeAt(0));
            if (!math) return;
            event.clipboardData.setData('text/plain', math.text);
            event.preventDefault();
            event.stopPropagation();
          }}>
          <Markdown text={text} />
        </article>
        <aside>
          <div className="writing-notes" ref={list}>
            <strong>{t('Comments')} · {comments.length}</strong>
            {!comments.length && <p className="muted">{t('Your comments will appear here beside the selected text.')}</p>}
            {comments.map((c, i) => (
              <section key={i} className={i === active ? 'current' : ''}>
                <div className="row">
                  <button type="button" className="btn btn-sm" aria-label={t('Show passage {n}', { n: i + 1 })} onClick={() => jump(i)}>{i + 1}</button>
                  <div className="writing-quote" title={c.quote}>{c.hasMath ? <Markdown text={c.quote} /> : c.quote}</div>
                  <button type="button" className="icon-btn" aria-label={t('Remove comment {n}', { n: i + 1 })} onClick={() => {
                    setComments(comments.filter((_, j) => i !== j));
                    setActive(Math.max(0, i - 1));
                  }}><Icon name="trash" size={14} /></button>
                </div>
                <textarea rows={3} aria-label={t('Comment {n}', { n: i + 1 })} placeholder={t('What should change?')}
                  value={c.note} onFocus={() => setActive(i)}
                  onChange={(e) => setComments(comments.map((item, j) => j === i ? { ...item, note: e.target.value } : item))} />
                <DictateButton label={t('Dictate comment {n}', { n: i + 1 })} onText={(said) => {
                  setActive(i);
                  setComments((list) => list.map((item, j) => (j === i ? { ...item, note: joinSpeech(item.note, said) } : item)));
                }} />
              </section>
            ))}
          </div>
          <div className="writing-footer">
            <span className="small muted">{command ? t('Finish your command before adding comments.') : t('Review the passages and comments in your message before sending.')}</span>
            <button type="button" className="btn btn-primary" disabled={!request || command} onClick={transfer} data-testid="canvas-transfer">
              {t('Add to message')}
            </button>
          </div>
        </aside>
      </div>
    </Modal>, document.body,
  );
}
