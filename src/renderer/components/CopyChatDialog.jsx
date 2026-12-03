import React, { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { colorOf } from '../lib/colors.js';
import { bytes } from '../lib/format.js';

/**
 * Copy one Claude Code chat to another account (docs/FEATURES.md).
 *
 * For a chat started in the wrong account. The account list deliberately
 * shows no usage figures and is not sorted by usage: this is about putting
 * work in the right account, never about working past a limit.
 *
 * Two ways, picked first:
 * - Copy (the default): the other account gets its own separate copy.
 * - Share (Code-tab chats only): the other account's Code tab lists the same
 *   conversation, so both continue one chat, taking turns.
 *
 * Nothing opens afterwards, and the original always stays.
 * 1. Pick the account (never pre-selected).
 * 2. Tick where it should show:
 *    - Claude Desktop's Code tab (ticked by default): needs that account's
 *      Claude window closed while copying, so the dialog offers to close it.
 *    - Terminal & VS Code: the account's own Claude Code folder.
 */
export default function CopyChatDialog({ chat, from, accounts, running = [], scanOk = false, onDone, onCancel }) {
  const [toId, setToId] = useState(null);
  const [mode, setMode] = useState('copy'); // 'copy' | 'share'
  const [toDesktop, setToDesktop] = useState(true);
  const [toCode, setToCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [closingWindow, setClosingWindow] = useState(null); // id of the account being closed
  const [closedHere, setClosedHere] = useState([]); // windows closed from this dialog
  const [foundOpen, setFoundOpen] = useState([]); // windows a copy found open after all
  const [ready, setReady] = useState({}); // account id -> can its Code tab take a chat
  const [error, setError] = useState(null);
  const cancelRef = useRef(null);

  useEffect(() => { cancelRef.current?.focus(); }, []);

  // Asked as soon as an account is picked, so nobody closes a window for a
  // copy that could never have worked.
  useEffect(() => {
    if (!toId || ready[toId] !== undefined) return;
    let live = true;
    api.codeTabReady(toId)
      .then((r) => { if (live) setReady((m) => ({ ...m, [toId]: !!r.ready })); })
      .catch(() => { /* the copy itself will say what is wrong */ });
    return () => { live = false; };
  }, [toId, ready]);

  const to = accounts.find((a) => a.id === toId) || null;
  const title = chat.title || 'Untitled chat';
  const isOpen = (a) => scanOk && (running.includes(a.id) || foundOpen.includes(a.id)) && !closedHere.includes(a.id);
  // Only chats kept in ~/.claude (Code-tab chats) can be shared.
  const canShare = chat.source !== 'account';
  const sharing = canShare && mode === 'share';
  const toCodeTab = sharing || toDesktop;
  // The account has no Code-tab chat yet, so nothing can be added to its list.
  const notReady = !!(to && toCodeTab && ready[to.id] === false);
  const windowBlocks = !!(to && toCodeTab && !notReady && isOpen(to));
  // Sharing: the first account's window may stay open, closing it is offered.
  const fromOpen = sharing && !!to && !notReady && isOpen(from);
  const nothingTicked = !sharing && !toDesktop && !toCode;
  const canCopy = !!to && !nothingTicked && !notReady && !windowBlocks && !busy && !closingWindow;

  const run = async () => {
    if (!canCopy) return;
    setBusy(true);
    setError(null);
    const done = [];
    try {
      if (sharing) {
        await api.shareChat(from.id, to.id, chat.id, chat.source);
        onDone({ to, title, places: ['Claude Desktop\'s Code tab'], shared: true });
        return;
      }
      if (toDesktop) {
        await api.copyChatToDesktop(from.id, to.id, chat.id, chat.source);
        done.push('Claude Desktop\'s Code tab');
      }
      if (toCode) {
        try {
          await api.copyChat(from.id, to.id, chat.id, 'copy', chat.source, false);
          done.push('Terminal & VS Code');
        } catch (e) {
          // Already copied there before: that part is done, carry on.
          if (e.code !== 'exists') throw e;
          done.push('Terminal & VS Code (already there)');
        }
      }
      onDone({ to, title, places: done });
    } catch (e) {
      const partly = done.length ? ` Already copied to: ${done.join(', ')}.` : '';
      if (e.code === 'window_open') {
        // Its window is open after all: bring back the Close button.
        setClosedHere((c) => c.filter((id) => id !== to.id));
        setFoundOpen((c) => (c.includes(to.id) ? c : [...c, to.id]));
        setError(partly ? partly.trim() : null);
      } else if (e.code === 'no_desktop_list') {
        setReady((m) => ({ ...m, [to.id]: false }));
        setError(partly ? partly.trim() : null);
      } else {
        setError(`${e.message}${partly}`);
      }
      setBusy(false);
    }
  };

  const closeWindow = async (a) => {
    if (!a || closingWindow) return;
    setClosingWindow(a.id);
    setError(null);
    try {
      const r = await api.closeAccount(a.id);
      if (r.stillRunning) setError(`${a.label}'s Claude window is still closing. Try again in a moment.`);
      else {
        setFoundOpen((c) => c.filter((id) => id !== a.id));
        setClosedHere((c) => [...c, a.id]);
      }
    } catch (e) {
      setError(e.message);
    }
    setClosingWindow(null);
  };

  const tick = (set) => (e) => { set(e.target.checked); setError(null); };

  let buttonLabel = 'Copy';
  if (busy) buttonLabel = sharing ? 'Sharing…' : 'Copying…';
  else if (!to) buttonLabel = 'Choose an account';
  else if (nothingTicked) buttonLabel = 'Tick where it should show';
  else buttonLabel = sharing ? `Share with ${to.label}` : `Copy to ${to.label}`;

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <div className="modal copy-chat" role="dialog" aria-modal="true"
           onKeyDown={(e) => { if (e.key === 'Escape' && !busy) onCancel(); }}>
        <h2>{sharing ? 'Share' : 'Copy'} &quot;{title}&quot;</h2>
        <p>
          {sharing
            ? 'For one chat you continue from two of your accounts, taking turns. Only share chats between accounts you own.'
            : 'For a chat that was started in the wrong account. Only copy chats between accounts you own.'}
        </p>

        {canShare && (
          <div className="copy-step">
            <div className="copy-chat-modes" role="radiogroup" aria-label="Copy or share">
              <label className="copy-chat-mode">
                <input type="radio" name="copy-mode" checked={!sharing} onChange={() => { setMode('copy'); setError(null); }} disabled={busy} />
                <span>
                  <strong>Copy</strong>
                  <span className="copy-chat-hint">A separate copy. The two chats go their own ways from now on</span>
                </span>
              </label>
              <label className="copy-chat-mode">
                <input type="radio" name="copy-mode" checked={sharing} onChange={() => { setMode('share'); setError(null); }} disabled={busy} />
                <span>
                  <strong>Share</strong>
                  <span className="copy-chat-hint">The same chat in both accounts&apos; Code tabs. Each sees the other&apos;s messages</span>
                </span>
              </label>
            </div>
          </div>
        )}

        <div className="copy-step">
          <div className="copy-step-head"><span className="copy-step-num">1</span>Which account should get it?</div>
          <div className="copy-chat-accounts" role="radiogroup" aria-label="Account to copy to">
            {accounts.map((a) => {
              const selected = toId === a.id;
              return (
                <button
                  key={a.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={selected ? 'copy-chat-account selected' : 'copy-chat-account'}
                  onClick={() => { setToId(a.id); setError(null); }}
                  disabled={busy}
                >
                  <span className="copy-radio" aria-hidden="true" />
                  <span className="copy-dot" style={{ background: colorOf(a) }} aria-hidden="true" />
                  <span className="copy-chat-account-name">{a.label}</span>
                  <span className={`copy-state ${!scanOk ? 'unknown' : isOpen(a) ? 'open' : 'closed'}`}>
                    {!scanOk ? 'Window unknown' : isOpen(a) ? 'Window open' : 'Window closed'}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {!sharing && (
        <div className="copy-step">
          <div className="copy-step-head"><span className="copy-step-num">2</span>Where should it show?</div>
          <div className="copy-chat-modes">
            <label className="copy-chat-mode">
              <input type="checkbox" checked={toDesktop} onChange={tick(setToDesktop)} disabled={busy} />
              <span>
                <strong>Claude Desktop&apos;s Code tab</strong>
                <span className="copy-chat-hint">In the Code tab sidebar next time its Claude window opens</span>
              </span>
            </label>
            <label className="copy-chat-mode">
              <input type="checkbox" checked={toCode} onChange={tick(setToCode)} disabled={busy} />
              <span>
                <strong>Terminal &amp; VS Code</strong>
                <span className="copy-chat-hint">For <code>claude --resume</code> in its terminal, and VS Code</span>
              </span>
            </label>
          </div>
        </div>
        )}

        {notReady && (
          <div className="copy-window-warn">
            <span>
              <strong>{to.label} has no Code-tab chats yet.</strong> Start one chat in the Code tab of its
              Claude window, then come back. Multi-Claude needs one chat there to find that account&apos;s list.
              {!sharing && ' Or untick the Code tab and copy to Terminal & VS Code only.'}
            </span>
          </div>
        )}

        {windowBlocks && (
          <div className="copy-window-warn">
            <span>
              <strong>{to.label}&apos;s Claude window is open.</strong> It has to be closed while the chat is
              added to its Code tab. Anything running in it stops.
            </span>
            <button onClick={() => closeWindow(to)} disabled={!!closingWindow || busy}>
              {closingWindow === to.id ? 'Closing…' : `Close ${to.label}'s window`}
            </button>
          </div>
        )}

        {fromOpen && (
          <div className="copy-window-warn optional">
            <span>
              <strong>{from.label}&apos;s Claude window is open too.</strong> It can stay open. Close it if you
              are moving to {to.label} now, so only one account uses the chat. Anything running in it stops.
            </span>
            <button onClick={() => closeWindow(from)} disabled={!!closingWindow || busy}>
              {closingWindow === from.id ? 'Closing…' : `Close ${from.label}'s window`}
            </button>
          </div>
        )}

        {sharing ? (
          <div className="note copy-chat-note">
            Use it from one account at a time. Before switching accounts, click <strong>Use here</strong> on
            the chat in the account you are moving to: it restarts that account&apos;s Claude window, because
            a window that is already open does not show the other account&apos;s new messages. After each
            switch the first message reads the whole chat again ({bytes(chat.size)}).
          </div>
        ) : (
          <div className="note copy-chat-note">
            The chat stays in {from.label} too. The first message in {to ? to.label : 'the other account'} reads
            the whole chat again ({bytes(chat.size)}); earlier reasoning steps don&apos;t carry over, the
            conversation does.
          </div>
        )}

        {error && <div className="error">{error}</div>}

        <div className="buttons">
          <button ref={cancelRef} onClick={onCancel} disabled={busy}>Cancel</button>
          <button className="primary" onClick={run} disabled={!canCopy}>{buttonLabel}</button>
        </div>
      </div>
    </div>
  );
}
