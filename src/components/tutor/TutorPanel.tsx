import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUp, Camera, Check, ChevronRight, Plus, X } from 'lucide-react';
import { useTutor } from './TutorProvider';
import { TutorText } from './TutorText';
import { RecapBlock, RecapSheet } from './RecapSheet';
import { useAppStore } from '../../services/store';
import { useScrollLock } from '../../hooks/useScrollLock';
import { useWordLookup } from '../../hooks/useWordLookup';
import { WordModal } from '../WordModal';
import { GRAMMAR_POINTS } from '../../services/grammar/catalogue';
import { lookupWord as jmdictLookup } from '../../services/jmdict';
import { isOffline } from '../../services/connectivity';
import {
  fetchRecap, fetchTutorHistory, localDay, longreadErrorMessage, pollResearch, startLongread, streamTutor,
  practiceLine, type RecapRef, type ScreenContext, type TutorAction, type WorkRef,
} from '../../services/tutor';
import { addActivity, useActivityWhile } from '../../services/activity';
import { createEpisode, episodeErrorMessage } from '../../services/podcasts';
import { keepThumb, preparePhoto, thumbsFor, type PreparedPhoto } from '../../services/tutorPhotos';
import { useOnline } from '../../hooks/useOnline';

// ハルカ's side panel (docs/mockups/tutor.html, design-system §6.17). Slides in
// from the hand side over any screen; the screen stays visible beside it. One
// running conversation per day: opening from a new place adds the new screen as
// context instead of starting over.

interface Line {
  key: string;
  role: 'user' | 'assistant' | 'context';
  text: string;
  pending?: boolean;
  /** A photo you sent: the thumbnail kept on this phone (if any), and what she saved of it. */
  photo?: { id: string; thumb?: string; label?: string; transcript?: string; live?: boolean };
  /** Her Sunday opener: the weekly recap's block goes under it. */
  recap?: RecapRef;
  /** A long read she wrote: its block goes under the line that tells you. */
  work?: WorkRef;
}

const COMMIT_PX = 70;
const RESEARCH_POLL_MS = 3000;
const RESEARCH_GIVE_UP_MS = 120_000;
const LONGREAD_GIVE_UP_MS = 20 * 60_000;   // a long read takes a few minutes

// A line of only a dash or dots says nothing (she once ended a tool round with "-").
const BLANK_RE = /^[\s\-–—―・.。…]*$/;

/** Open a long read from the chat: App owns the Reader, so it listens for this. */
export const OPEN_WORK_EVENT = 'yugen:open-work';

export function TutorPanel() {
  const { open, drag, options, openSeq, closeTutor, snapshot } = useTutor();
  const hand = useAppStore((s) => s.tutorHand);
  const setGrammarMastery = useAppStore((s) => s.setGrammarMastery);

  const [lines, setLines] = useState<Line[]>([]);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);       // the first history load has finished, either way
  const [historyOk, setHistoryOk] = useState(false); // ...and succeeded
  const [ctx, setCtx] = useState<ScreenContext | null>(null);
  const [chipOff, setChipOff] = useState(false);
  const [draft, setDraft] = useState('');
  const [photo, setPhoto] = useState<PreparedPhoto | null>(null);   // attached, not sent yet
  const fileRef = useRef<HTMLInputElement>(null);
  const online = useOnline(); // offline she can't reply: the input says so and holds the draft
  const [busy, setBusy] = useState<string | null>(null);   // null idle · '' replying · tool label
  // Offers under her latest reply, keyed so dropping one keeps the others' state.
  const [actions, setActions] = useState<{ key: number; action: TutorAction }[]>([]);
  const actionKeyRef = useRef(0);
  const [opener, setOpener] = useState<string | null>(null);
  // The weekly recap the opener announces (Sunday), and the one open in the sheet.
  const [openerRecapId, setOpenerRecapId] = useState<string | null>(null);
  const [openerRecap, setOpenerRecap] = useState<RecapRef | null>(null);
  const [sheetRecap, setSheetRecap] = useState<string | null>(null);
  // The long read the opener announces (after a long-read night).
  const [openerWork, setOpenerWork] = useState<WorkRef | null>(null);
  // Background lookups ハルカ started (research tool), and long reads the learner
  // asked for: polled until their note lands, then she shares it, in a followup
  // turn if the chat is quiet.
  const [researching, setResearching] = useState<{ id: string; at: number; longread?: boolean }[]>([]);
  const [landed, setLanded] = useState<string[]>([]);
  const threadRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  // A line to say for the learner once the thread is loaded (OpenOptions.send).
  const pendingSendRef = useRef<string | null>(null);
  const lookup = useWordLookup();

  // A long read's block: the Reader opens it (App), and the panel steps aside.
  const openWork = useCallback((work: WorkRef) => {
    window.dispatchEvent(new CustomEvent(OPEN_WORK_EVENT, { detail: { id: work.id } }));
    closeTutor();
  }, [closeTutor]);

  useScrollLock(open);
  useActivityWhile('chat', open);
  useDimmedStatusBar(open);

  // Today's thread from the server. A PWA resumed the next morning used to keep
  // yesterday's lines, because history loaded once per app session (2026-10-18).
  // Now: on a new local day, start clean; after the app was in the background,
  // reload, since the thread may have moved on (a lookup landed, another device).
  const historyDayRef = useRef<string | null>(null);
  const staleRef = useRef(false);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const syncHistory = useCallback(() => {
    const today = localDay();
    if (historyDayRef.current && historyDayRef.current !== today) {
      setLines([]);
      setThreadId(null);
      setActions([]);
      setResearching([]);
      setLanded([]);
      setLoaded(false);
      setHistoryOk(false);
    }
    staleRef.current = false;
    fetchTutorHistory().then(async ({ threadId: id, messages }) => {
      const photoOf = (m: (typeof messages)[number]) => (m.context && 'photo' in m.context ? m.context.photo : undefined);
      const recapOf = (m: (typeof messages)[number]) => (m.context && 'recap' in m.context ? m.context.recap : undefined);
      const workOf = (m: (typeof messages)[number]) => (m.context && 'work' in m.context ? m.context.work : undefined);
      const thumbs = await thumbsFor(messages.map((m) => photoOf(m)?.id).filter((x): x is string => !!x));
      if (busyRef.current !== null) return;   // a reply started meanwhile: keep what's on screen
      historyDayRef.current = today;
      setThreadId(id);
      setLines(messages.map((m): Line => {
        const p = photoOf(m);
        return {
          key: m.id, role: m.role,
          text: m.role === 'context' ? (m.context && 'chip' in m.context ? m.context.chip ?? '' : '') : (m.text ?? ''),
          ...(p && { photo: { ...p, thumb: thumbs[p.id] } }),
          ...(recapOf(m) && { recap: recapOf(m) }),
          ...(workOf(m) && { work: workOf(m) }),
        };
      }).filter((l) => !BLANK_RE.test(l.text) || l.photo));
      setLoaded(true);
      setHistoryOk(true);
    }).catch(() => setLoaded(true)); // still talkable; the next open tries again
  }, []);

  // Each open: snapshot the screen (or the asked-about item), and load today's
  // thread if it isn't loaded, is from another day, or may be stale.
  useEffect(() => {
    if (!open) return;
    const screen = options.ask ?? snapshot();
    setCtx(screen?.detail ? screen : null);
    setChipOff(false);
    setOpener(options.opener ?? screen?.opener ?? null);
    setOpenerRecapId((options.opener ? options.recapId : screen?.recapId) ?? null);
    setOpenerWork((options.opener ? options.work : screen?.work) ?? null);
    if (busy === null && (!historyOk || staleRef.current || historyDayRef.current !== localDay())) syncHistory();
    pendingSendRef.current = options.send ?? null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, openSeq]);

  // The recap's block needs its title; the report itself loads when it's opened.
  useEffect(() => {
    if (!openerRecapId) { setOpenerRecap(null); return; }
    if (openerRecap?.id === openerRecapId) return;
    fetchRecap(openerRecapId).then((r) => setOpenerRecap(r ? { id: r.id, title: r.title } : null)).catch(() => setOpenerRecap(null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openerRecapId]);
  useEffect(() => { if (!open) setSheetRecap(null); }, [open]);

  // Coming back to the app with the panel open counts the same as opening it.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') { staleRef.current = true; return; }
      if (open && busyRef.current === null) syncHistory();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [open, syncHistory]);

  // Keep the newest line in view, including when the keyboard shrinks the panel.
  const [typing, setTyping] = useState(false);
  const keyboard = useKeyboardViewport(typing);
  const keyboardHeight = keyboard?.height;
  useEffect(() => {
    const el = threadRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines, busy, actions, open, keyboardHeight]);

  // One streamed reply from ハルカ, after `before` lines (the learner's message,
  // a context chip) are shown. Her reply can span tool calls ("調べておくね" →
  // research → the conversation goes on): each stretch of text is its own
  // bubble, like the reloaded history.
  const streamReply = useCallback(async (input: Parameters<typeof streamTutor>[0], before: Line[]) => {
    let pendingKey = `p-${Date.now()}`;
    let bubbleText = '';
    let failed = false;   // the connection failed before she said anything
    setLines((prev) => [...prev, ...before, { key: pendingKey, role: 'assistant', text: '', pending: true }]);
    // Word offers belong to the reply they came with: a new turn clears the untapped ones.
    setActions((prev) => prev.filter((x) => x.action.type !== 'add_to_deck'));
    setBusy('');
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      await streamTutor(input, (e) => {
        if (e.type === 'thread') setThreadId(e.threadId);
        else if (e.type === 'photo') {
          setLines((prev) => prev.map((l) => (l.photo?.id === e.id ? { ...l, photo: { ...l.photo, label: e.label, transcript: e.transcript } } : l)));
        }
        else if (e.type === 'text') {
          setBusy('');
          const key = pendingKey;
          const add = bubbleText ? e.text : e.text.trimStart();
          bubbleText += add;
          setLines((prev) => prev.map((l) => (l.key === key ? { ...l, text: l.text + add } : l)));
        } else if (e.type === 'tool') {
          setBusy(TOOL_LABEL[e.name] ?? '考えています…');
          if (bubbleText.trim()) {
            const done = pendingKey;
            const next = `p-${Date.now()}-${e.name}`;
            pendingKey = next;
            bubbleText = '';
            setLines((prev) => [...prev.map((l) => (l.key === done ? { ...l, text: l.text.trimEnd(), pending: false } : l)),
              { key: next, role: 'assistant' as const, text: '', pending: true }]);
          }
        } else if (e.type === 'research') setResearching((prev) => [...prev, { id: e.id, at: Date.now() }]);
        else if (e.type === 'work') {
          const key = pendingKey;
          setLines((prev) => prev.map((l) => (l.key === key ? { ...l, work: e.work } : l)));
          // It's here: the 書いています line has done its job.
          setActions((prev) => prev.filter((x) => !(x.action.type === 'content_offer' && x.action.kind === 'longform')));
        }
        else if (e.type === 'action') setActions((prev) => [...prev, { key: ++actionKeyRef.current, action: e.action }]);
        else if (e.type === 'error') {
          const key = pendingKey;
          setLines((prev) => prev.map((l) => (l.key === key ? { ...l, text: l.text || e.error } : l)));
        }
      }, ac.signal);
    } catch (err) {
      if (!ac.signal.aborted) {
        failed = !bubbleText;
        const code = String(err instanceof Error ? err.message : err).match(/\d{3}/)?.[0];
        const key = pendingKey;
        setLines((prev) => prev.map((l) => (l.key === key
          ? { ...l, text: l.text || `接続できませんでした。もう一度どうぞ。${code ? `（${code}）` : ''}` } : l)));
      }
    } finally {
      setLines((prev) => prev.map((l) => (l.pending ? { ...l, pending: false } : l)).filter((l) => !BLANK_RE.test(l.text) || l.photo));
      setBusy(null);
      abortRef.current = null;
    }
    return !failed;
  }, []);

  const sendText = useCallback(async (raw: string) => {
    const message = raw.trim();
    const sentPhoto = photo;
    if ((!message && !sentPhoto) || busy !== null || isOffline()) return;
    addActivity('turns', 1);
    setDraft('');
    setPhoto(null);
    if (sentPhoto) keepThumb(sentPhoto.upload.id, localDay(), sentPhoto.thumb);
    const sentCtx = ctx && !chipOff ? ctx : undefined;
    const sentOpener = opener && !lines.some((l) => l.role !== 'context') ? opener : undefined;
    const sentRecap = sentOpener && openerRecap ? openerRecap : undefined;
    const sentWork = sentOpener && openerWork ? openerWork : undefined;
    const before: Line[] = [
      ...(sentCtx?.chip && !lines.some((l) => l.role === 'context' && l.text === sentCtx.chip)
        ? [{ key: `c-${Date.now()}`, role: 'context' as const, text: sentCtx.chip }] : []),
      ...(sentOpener ? [{ key: `o-${Date.now()}`, role: 'assistant' as const, text: sentOpener, ...(sentRecap && { recap: sentRecap }), ...(sentWork && { work: sentWork }) }] : []),
      { key: `u-${Date.now()}`, role: 'user', text: message,
        ...(sentPhoto && { photo: { id: sentPhoto.upload.id, thumb: sentPhoto.thumb, live: true } }) },
    ];
    setOpener(null);
    setOpenerRecapId(null);
    setOpenerWork(null);
    // Anything that landed is in the thread now: she sees it in this turn.
    setLanded([]);
    const ok = await streamReply({ message, context: sentCtx, opener: sentOpener, recapId: sentRecap?.id, workId: sentWork?.id, image: sentPhoto?.upload }, before);
    // Nothing got through: hand the message back so it isn't lost (a photo isn't re-attached).
    if (!ok && message) setDraft((d) => d || message);
  }, [busy, ctx, chipOff, opener, openerRecap, openerWork, lines, photo, streamReply]);

  // ハルカと練習する from 進捗: send it once today's thread is on screen, so it lands after it.
  useEffect(() => {
    const line = pendingSendRef.current;
    if (!open || !loaded || busy !== null || !line) return;
    pendingSendRef.current = null;
    void sendText(line);
  }, [open, loaded, busy, sendText]);

  const pickPhoto = async (file: File | undefined) => {
    if (!file) return;
    try {
      setPhoto(await preparePhoto(file));
    } catch (e) {
      console.warn('[tutor] photo failed:', e);
    }
  };

  // Poll the lookups in flight; drop any that never land.
  useEffect(() => {
    if (!researching.length || !threadId) return;
    const t = setTimeout(async () => {
      const ids = researching.map((r) => r.id);
      const done = await pollResearch(threadId, ids).catch(() => [] as string[]);
      const now = Date.now();
      setResearching((prev) => prev.filter((r) => !done.includes(r.id) && now - r.at < (r.longread ? LONGREAD_GIVE_UP_MS : RESEARCH_GIVE_UP_MS)));
      if (done.length) setLanded((prev) => [...prev, ...done]);
    }, RESEARCH_POLL_MS);
    return () => clearTimeout(t);
  }, [researching, threadId]);

  // A lookup landed while ハルカ isn't replying: she brings it up herself. The
  // server skips it if the learner spoke since (she already saw it then).
  useEffect(() => {
    // Not while they're typing: their next message carries it instead.
    if (!landed.length || busy !== null || !threadId || draft.trim()) return;
    const researchId = landed[landed.length - 1];
    setLanded([]);
    void streamReply({ action: 'followup', threadId, researchId }, []);
  }, [landed, busy, threadId, draft, streamReply]);

  // Swipe the open panel back toward its edge to close.
  const swipe = useRef<{ x: number; y: number; locked: boolean | null } | null>(null);
  const [closeDrag, setCloseDrag] = useState(0);
  const onTouchStart = (e: React.TouchEvent) => {
    swipe.current = { x: e.touches[0].clientX, y: e.touches[0].clientY, locked: null };
  };
  const onTouchMove = (e: React.TouchEvent) => {
    const s = swipe.current;
    if (!s) return;
    const dx = e.touches[0].clientX - s.x;
    const dy = e.touches[0].clientY - s.y;
    if (s.locked === null && Math.abs(dx) + Math.abs(dy) > 10) s.locked = Math.abs(dx) > Math.abs(dy) * 1.5;
    if (!s.locked) return;
    const toward = hand === 'right' ? dx : -dx;
    setCloseDrag(Math.max(0, toward));
  };
  const onTouchEnd = () => {
    if (closeDrag > COMMIT_PX) closeTutor();
    setCloseDrag(0);
    swipe.current = null;
  };

  const side = hand === 'left' ? 'l' : 'r';
  const sign = side === 'r' ? 1 : -1;
  // Same as .tutor-panel's width in index.css (--tutor-panel-max).
  const width = Math.min(window.innerWidth * 0.94, 600);
  const offset = open ? closeDrag : drag !== null ? Math.max(0, width - drag) : width * 1.05;
  const dragging = drag !== null || closeDrag > 0;
  const backdropOn = open || (drag !== null && drag > 8);

  const showChip = !!ctx?.chip && !chipOff;
  // Her opener only once we know today's thread is empty: until the history
  // loads, a fresh-looking opener would hide the conversation you're in.
  const firstLine = loaded && opener && !lines.some((l) => l.role !== 'context') ? opener : null;

  return (
    <>
      <div className={`tutor-backdrop${backdropOn ? ' on' : ''}`} onClick={closeTutor} />
      <aside
        className={`tutor-panel ${side}${dragging ? ' dragging' : ''}${keyboard ? ' kb' : ''}`}
        style={{
          transform: `translateX(${sign * offset}px)`,
          visibility: open || drag !== null ? 'visible' : 'hidden',
          ...(keyboard && { top: keyboard.top, height: keyboard.height, bottom: 'auto' }),
        }}
        aria-hidden={!open}
        aria-label="ハルカ"
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
      >
        <div className="tutor-vgrab" />
        {/* No header (docs/mockups/tutor-fullheight.html, B): the thread runs to the
            top edge. Swipe back or tap the dim to close. There is no 終わる: the
            conversation rolls over each day, and the nightly dream summarises it. */}

        {showChip && (
          <div className="tutor-chip">
            <span>{ctx!.chip}</span>
            <button onClick={() => setChipOff(true)} aria-label="この画面を外す"><X size={14} /></button>
          </div>
        )}

          <div className="tutor-thread" ref={threadRef}>
            {!loaded && !lines.length && <div className="tutor-typing" role="status" aria-label="読み込み中"><span /><span /><span /></div>}
            {firstLine && <div className="tutor-t"><TutorText text={firstLine} lookup={lookup} /></div>}
            {firstLine && openerRecap && <RecapBlock recap={openerRecap} onOpen={() => setSheetRecap(openerRecap.id)} />}
            {firstLine && openerWork && <WorkBlock work={openerWork} onOpen={() => openWork(openerWork)} />}
            {lines.map((l) => l.role === 'context'
              ? <div key={l.key} className="tutor-ctx">{l.text}</div>
              : l.role === 'user'
                ? <UserLine key={l.key} line={l} />
                : [
                  <AssistantLine key={l.key} text={l.text} pending={l.pending} lookup={lookup} />,
                  l.recap && <RecapBlock key={`${l.key}-recap`} recap={l.recap} onOpen={() => setSheetRecap(l.recap!.id)} />,
                  l.work && <WorkBlock key={`${l.key}-work`} work={l.work} onOpen={() => openWork(l.work!)} />,
                ])}
            {busy && <div className="tutor-busy">{busy}</div>}
            {busy === null && researching.some((r) => !r.longread) && <div className="tutor-busy">ハルカが調べています…</div>}
            {actions.map((a) => (
              <ActionNote key={a.key} action={a.action} threadId={threadId}
                onRate={(id, r) => { setGrammarMastery(id, r); setActions((prev) => prev.filter((x) => x !== a)); }}
                onLongread={(jobId) => setResearching((prev) => [...prev, { id: jobId, at: Date.now(), longread: true }])}
                onDismiss={() => setActions((prev) => prev.filter((x) => x !== a))} />
            ))}
          </div>
          {photo && (
            <div className="tutor-attach">
              <div className="tutor-photo">
                <img src={photo.thumb} alt="" />
                <button className="tutor-photo-x" onClick={() => setPhoto(null)} aria-label="写真を外す"><X size={11} strokeWidth={2.4} /></button>
              </div>
            </div>
          )}
          <div className="tutor-input">
            {/* The wrapper's ::after holds a hidden copy of the draft and sizes the
                textarea to it; with the keyboard up that also fits its width, so the
                draft reads as the outgoing bubble forming at the end of the thread. */}
            <div className="tutor-draft" data-value={draft || (online ? 'ハルカに話しかける…' : 'オフライン — 接続後に話せます')}>
              <textarea
                ref={inputRef}
                rows={1}
                value={draft}
                placeholder={online ? 'ハルカに話しかける…' : 'オフライン — 接続後に話せます'}
                enterKeyHint="send"
                onFocus={() => setTyping(true)}
                onBlur={() => setTyping(false)}
                autoComplete="off"
                // Her job is to see your mistakes: no autocorrect, no spellcheck, no
                // iOS writing suggestions (Safari's writingsuggestions attribute).
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                {...({ writingsuggestions: 'false' } as Record<string, string>)}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); sendText(draft); }
                }}
              />
            </div>
            {/* No capture attribute: iOS offers Take Photo or Photo Library. */}
            <input ref={fileRef} type="file" accept="image/*" hidden
              onChange={(e) => { pickPhoto(e.target.files?.[0]); e.target.value = ''; }} />
            <button onClick={() => fileRef.current?.click()} aria-label="写真">
              <Camera size={21} strokeWidth={1.6} />
            </button>
            <button onClick={() => sendText(draft)} disabled={(!draft.trim() && !photo) || busy !== null || !online} aria-label="送る">
              <ArrowUp size={21} strokeWidth={1.6} />
            </button>
          </div>
        <div className="tutor-foot" />
      </aside>
      <RecapSheet id={sheetRecap} onClose={() => setSheetRecap(null)}
        onPractice={(pattern) => { setSheetRecap(null); void sendText(practiceLine(pattern)); }} />
      <WordModal {...lookup.modalProps} />
    </>
  );
}

const TOOL_LABEL: Record<string, string> = {
  lookup_word: '辞書を見ています…',
  get_text: '本文を読んでいます…',
  search_history: '前のことを思い出しています…',
  research: '調べ始めています…',
  request_content: '準備しています…',
};

/** Your turn: the photo (if any) above your bubble. Live, it's the photo as
 *  sent; after a reload, the thumbnail this phone kept, smaller; with none kept
 *  (another device, or the conversation ended), a chip. A tap on either shows
 *  what she saved of it. */
function UserLine({ line }: { line: Line }) {
  const [open, setOpen] = useState(false);
  const p = line.photo;
  const canOpen = !!p?.transcript;
  return (
    <div className="tutor-me">
      {p && (p.thumb
        ? <button className={`tutor-photo${p.live ? '' : ' kept'}`} onClick={() => canOpen && setOpen(!open)} aria-label={p.label ?? '写真'}><img src={p.thumb} alt="" /></button>
        : <button className="tutor-photochip" onClick={() => canOpen && setOpen(!open)}><Camera size={15} strokeWidth={1.6} /><span>写真{p.label ? ` · ${p.label}` : ''}</span></button>)}
      {open && p?.transcript && <div className="tutor-a tutor-transcript">{p.transcript}</div>}
      {line.text && <div className="tutor-u">{line.text}</div>}
    </div>
  );
}

const LEAKED_CALL_RE = /<\/?(?:antml:)?(?:invoke|function_calls|parameter)\b[\s\S]*$/;

/** ハルカ's turn: Japanese lines with tappable words, asides set apart. */
function AssistantLine({ text, pending, lookup }: { text: string; pending?: boolean; lookup: ReturnType<typeof useWordLookup> }) {
  // A tool call she wrote out as text (the server strips and carries it out; hide it while streaming).
  text = text.replace(LEAKED_CALL_RE, '').trimEnd();
  if (pending && !text) return <div className="tutor-typing" role="status" aria-label="ハルカが考えています"><span /><span /><span /></div>;
  // A blank line in her turn is a paragraph: each gets its own line, set close
  // together (the gap between speakers is wider; see .tutor-thread).
  return <>{splitAsides(text).flatMap((part, i) => part.aside
    ? [<div key={i} className="tutor-a">{part.text}</div>]
    : part.text.split(/\n\s*\n/).filter((t) => t.trim()).map((t, j) =>
      <div key={`${i}-${j}`} className="tutor-t"><TutorText text={t.trim()} streaming={pending} lookup={lookup} /></div>))}</>;
}

/** <aside>…</aside> blocks come apart from the Japanese; an unclosed one (still
 *  streaming) is an aside already. */
function splitAsides(text: string): { aside: boolean; text: string }[] {
  const out: { aside: boolean; text: string }[] = [];
  const re = /<aside>([\s\S]*?)(<\/aside>|$)/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push({ aside: false, text: text.slice(last, m.index) });
    out.push({ aside: true, text: m[1] });
    last = m.index + m[0].length;
    if (m[0].length === 0) break;
  }
  if (last < text.length) out.push({ aside: false, text: text.slice(last) });
  return out.map((p) => ({ ...p, text: p.text.replace(/<\/?a?s?i?d?e?$/, '').trim() })).filter((p) => p.text);
}

function ActionNote({ action, threadId, onRate, onLongread, onDismiss }: {
  action: TutorAction;
  threadId: string | null;
  onRate: (id: string, r: 'easy' | 'medium' | 'hard') => void;
  onLongread: (jobId: string) => void;
  onDismiss: () => void;
}) {
  if (action.type === 'grammar_rating') {
    const p = GRAMMAR_POINTS[action.pointId];
    if (!p) return null;
    return (
      <div className="tutor-a">
        {action.why} Mark <span className="serif" style={{ color: 'var(--text-main)' }}>{p.pattern}</span> as {action.rating.toUpperCase()}?
        <div className="tutor-suggestion">
          <button onClick={() => onRate(action.pointId, action.rating)}>そうする</button>
          <button onClick={onDismiss}>そのまま</button>
        </div>
      </div>
    );
  }
  if (action.type === 'add_to_deck') return <DeckOffer action={action} onDone={onDismiss} />;
  if (action.type === 'content_queued') {
    return <div className="tutor-ctx">番組「{action.topic}」を作っています · 聞くに届きます</div>;
  }
  if (action.type === 'content_offer' && action.kind === 'longform') {
    return <LongreadOffer action={action} threadId={threadId} onStarted={onLongread} onDismiss={onDismiss} />;
  }
  if (action.type === 'content_offer') return <ContentOffer action={action} onDismiss={onDismiss} />;
  return null;
}

/** ハルカ offers a word for the deck: a chip under her reply, added only when the
 *  learner taps it (CLAUDE.md › Security: side effects need their confirmation).
 *  It goes in like a word graded from reading, through the daily intake. */
function DeckOffer({ action, onDone }: { action: Extract<TutorAction, { type: 'add_to_deck' }>; onDone: () => void }) {
  const gradeDiscoverWord = useAppStore((s) => s.gradeDiscoverWord);
  const [state, setState] = useState<'offer' | 'adding' | 'added' | 'had' | 'error'>('offer');
  // Once it's in (or was already), the confirmation shows a moment, then the chip goes.
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  useEffect(() => {
    if (state !== 'added' && state !== 'had') return;
    const t = setTimeout(() => onDoneRef.current(), 1800);
    return () => clearTimeout(t);
  }, [state]);
  const add = async () => {
    if (state !== 'offer' && state !== 'error') return;
    setState('adding');
    try {
      const hit = (await jmdictLookup(action.word))[0];
      if (!hit) { setState('error'); return; }
      const had = useAppStore.getState().wordDatabase[hit.entryId];
      if (had && (had.intakeStatus === 'active' || had.stability != null)) { setState('had'); return; }
      gradeDiscoverWord({
        entryId: hit.entryId, word: action.word, reading: hit.readings[0] ?? action.reading,
        meaning: hit.senses[0]?.gloss.slice(0, 3).join('; ') || action.meaning,
        jlptLevel: hit.jlptLevel, freqRank: hit.freqRank,
      }, 'medium');
      setState('added');
    } catch (e) {
      console.warn('[tutor] add to deck failed:', e);
      setState('error');
    }
  };
  const done = state === 'added' || state === 'had';
  return (
    <button className={`tutor-deck${done ? ' on' : ''}`} onClick={add} disabled={state === 'adding' || done}>
      {done ? <Check size={15} strokeWidth={2} /> : <Plus size={15} strokeWidth={1.8} />}
      <span className="tutor-deck-w">{action.word}</span>
      <span className="tutor-deck-m">
        {state === 'added' ? 'デッキに入れました' : state === 'had' ? 'もうデッキにあります' : state === 'error' ? '見つかりませんでした' : action.meaning}
      </span>
    </button>
  );
}

/** The tutor offers a podcast; it's made only when the learner taps 作る, with
 *  their own session (and so their own limits). The tutor never starts paid
 *  generation by itself, so text in an article can't trigger it (CLAUDE.md › Security). */
function ContentOffer({ action, onDismiss }: {
  action: Extract<TutorAction, { type: 'content_offer'; kind: 'podcast' }>;
  onDismiss: () => void;
}) {
  const [state, setState] = useState<'offer' | 'making' | 'made' | 'error'>('offer');
  const [error, setError] = useState('');
  const make = async () => {
    setState('making');
    try {
      await createEpisode({ kind: 'topic', topic: action.topic }, 5, action.angle);
      setState('made');
    } catch (e) {
      setError(await episodeErrorMessage(e));
      setState('error');
    }
  };
  if (state === 'made') return <div className="tutor-ctx">番組「{action.topic}」を作っています · 聞くに届きます</div>;
  return (
    <div className="tutor-a">
      番組「{action.topic}」を作る？
      {state === 'error' && <div style={{ color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '0.3rem' }}>{error}</div>}
      <div className="tutor-suggestion">
        <button onClick={make} disabled={state === 'making'}>{state === 'making' ? '準備中…' : '作る'}</button>
        <button onClick={onDismiss}>いいえ</button>
      </div>
    </div>
  );
}

/** The same for a long read: ハルカ starts writing only when the learner taps
 *  書いて, with their own session (and so their own caps). Her note lands in the
 *  thread when it's ready; the panel polls for it like a lookup. */
function LongreadOffer({ action, threadId, onStarted, onDismiss }: {
  action: Extract<TutorAction, { type: 'content_offer'; kind: 'longform' }>;
  threadId: string | null;
  onStarted: (jobId: string) => void;
  onDismiss: () => void;
}) {
  const [state, setState] = useState<'offer' | 'starting' | 'started' | 'error'>('offer');
  const [error, setError] = useState('');
  const start = async () => {
    setState('starting');
    try {
      const jobId = await startLongread({ topic: action.english || action.topic, angle: action.angle, threadId });
      onStarted(jobId);
      setState('started');
    } catch (e) {
      setError(await longreadErrorMessage(e));
      setState('error');
    }
  };
  if (state === 'started') return <div className="tutor-ctx">「{action.topic}」を書いています · 本棚に届きます</div>;
  return (
    <div className="tutor-a">
      「{action.topic}」の長い記事を書く？
      {state === 'error' && <div style={{ color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '0.3rem' }}>{error}</div>}
      <div className="tutor-suggestion">
        <button onClick={start} disabled={state === 'starting'}>{state === 'starting' ? '準備中…' : '書いて'}</button>
        <button onClick={onDismiss}>いいえ</button>
      </div>
    </div>
  );
}

/** A long read she wrote, under the line that tells you: opens it in the Reader
 *  (the recap block's shape, design-system §6.17). Built from the note's work id,
 *  never from her text. */
function WorkBlock({ work, onOpen }: { work: WorkRef; onOpen: () => void }) {
  return (
    <button className="tutor-recap" onClick={onOpen}>
      <span className="tutor-recap-k">LONG READ</span>
      <span className="tutor-recap-h"><span>{work.title}</span><ChevronRight size={18} strokeWidth={1.6} /></span>
      <span className="tutor-recap-s">本棚で読む</span>
    </button>
  );
}

/** iOS paints the status-bar strip from theme-color, outside the page, so the
 *  backdrop can't dim it. While the panel is open, set it to the current colour
 *  under the backdrop's 35% #2d2d2d, and put the old colour back on close. */
function useDimmedStatusBar(open: boolean) {
  useEffect(() => {
    if (!open) return;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    const was = meta?.content;
    if (!meta || !was || !/^#[0-9a-f]{6}$/i.test(was)) return;
    const dim = (i: number) => Math.round(parseInt(was.slice(i, i + 2), 16) * 0.65 + 45 * 0.35).toString(16).padStart(2, '0');
    meta.content = `#${dim(1)}${dim(3)}${dim(5)}`;
    return () => { meta.content = was; };
  }, [open]);
}

/** The visible area while the on-screen keyboard is up, else null. iOS pans the
 *  page to keep a focused input above the keys; pinning the panel to the visual
 *  viewport keeps its header and the latest reply on screen instead. */
function useKeyboardViewport(typing: boolean) {
  const [box, setBox] = useState<{ top: number; height: number } | null>(null);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!typing || !vv) { setBox(null); return; }
    // Keyed on focus, not on size: iOS may shrink the layout viewport with the
    // keyboard too, so comparing heights can miss it.
    const check = () => setBox({ top: vv.offsetTop, height: vv.height });
    check();
    vv.addEventListener('resize', check);
    vv.addEventListener('scroll', check);
    return () => { vv.removeEventListener('resize', check); vv.removeEventListener('scroll', check); };
  }, [typing]);
  return box;
}
