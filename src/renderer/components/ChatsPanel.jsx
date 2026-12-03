import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../lib/api.js';
import { bytes, relativeTime } from '../lib/format.js';
import CopyChatDialog from './CopyChatDialog.jsx';
import { filterChats } from '../lib/chatSearch.js';
import Icon from './Icon.jsx';
import IconButton, { Tip } from './IconButton.jsx';

const SHOWN = 6;

const isShared = (c) => Array.isArray(c.sharedWith) && c.sharedWith.length > 0;
/** The other accounts a chat is shared with, as "Anika" or "Anika, Work". */
const sharedNames = (c) => (isShared(c) ? c.sharedWith.map((a) => a.label).join(', ') : '');

// Where a chat is kept, as a short word at the start of its details line.
const SOURCE_LABEL = { desktop: 'Code tab', home: '~/.claude' };
const SOURCE_TIP = {
  desktop: "From this account's Claude Desktop Code tab. Kept in ~/.claude, which every account's Code tab shares",
  home: "In ~/.claude: plain claude and Claude Desktop's Code tab keep chats here"
};

/** Last part of a folder path, for a short label. */
function folderName(p) {
  if (!p) return 'unknown folder';
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || p;
}

/**
 * One account's Claude Code chats (Terminal, VS Code and its Claude Desktop
 * Code tab), with Continue and
 * "Copy to…" for a chat that was started in the wrong account.
 */
export default function ChatsPanel({ account, accounts, actions, running = [], scanOk = false }) {
  const [chats, setChats] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [all, setAll] = useState(false);
  const [copying, setCopying] = useState(null);
  const [closing, setClosing] = useState(null); // chat awaiting the Close confirmation
  const [closeBusy, setCloseBusy] = useState(false);
  const [restart, setRestart] = useState(true); // Use here: also restart this account's Claude window
  const [stopping, setStopping] = useState(null); // shared chat awaiting the Stop sharing confirmation
  const [stopBusy, setStopBusy] = useState(false);
  const [query, setQuery] = useState('');

  const load = useCallback(async () => {
    try {
      setChats(await api.listChats(account.id));
      setLoadError(null);
    } catch (e) {
      setChats([]);
      setLoadError(e.message);
    }
  }, [account.id]);

  useEffect(() => { setChats(null); setAll(false); setQuery(''); load(); }, [load]);

  const others = accounts.filter((a) => a.id !== account.id && a.exists !== false);
  const searching = query.trim() !== '';
  const matches = chats ? filterChats(chats, query) : [];
  // While searching, every match shows; otherwise the newest few.
  const shown = searching || all ? matches : matches.slice(0, SHOWN);

  const resume = async (c) => {
    try {
      await api.resumeChat(account.id, c.id, c.source);
      // A Code-tab chat lives in ~/.claude, so the terminal uses plain claude's sign-in.
      actions.notify(c.source === 'account'
        ? `Continuing "${c.title || 'Untitled chat'}" in a terminal for ${account.label}.`
        : `Continuing "${c.title || 'Untitled chat'}" in a terminal, as the account plain claude is signed in to.`);
    } catch (e) { actions.notify(e.message, true); }
  };

  // This account's Claude window is open: it may be showing an old copy of a
  // shared chat, which Claude Desktop only re-reads when the window starts.
  const windowOpen = scanOk && running.includes(account.id);

  /**
   * Use a shared chat here: end it wherever it is loaded, then (when asked)
   * restart this account's Claude window so the chat shows the latest.
   */
  const useHere = async (c) => {
    const name = c.title || 'Untitled chat';
    if (c.running) {
      const r = await api.closeChat(account.id, c.id, c.source);
      if (r.stillRunning) {
        actions.notify(`"${name}" is still running. Try again in a moment.`, true);
        return;
      }
    }
    if (!(restart && windowOpen)) {
      actions.notify(windowOpen
        ? `"${name}" is free. ${account.label}'s window may still show old messages until it is restarted.`
        : `"${name}" is free. Launch ${account.label} and open it in the Code tab: it shows the latest.`);
      return;
    }
    const closed = await api.closeAccount(account.id);
    if (closed.stillRunning) {
      actions.notify(`${account.label}'s Claude window is still closing. Launch it again in a moment.`, true);
      return;
    }
    await api.launch(account.id);
    await api.usedChatHere(account.id, c.id);
    actions.notify(`Restarted ${account.label}. Open "${name}" in its Code tab: it shows the latest.`);
  };

  const closeChat = async () => {
    const c = closing;
    setCloseBusy(true);
    try {
      if (c.useHere) {
        await useHere(c);
      } else {
        const r = await api.closeChat(account.id, c.id, c.source);
        if (r.stillRunning) actions.notify(`"${c.title || 'Untitled chat'}" is still running. Try again in a moment.`, true);
        else actions.notify(`Closed "${c.title || 'Untitled chat'}". You can continue or copy it now.`);
      }
    } catch (e) { actions.notify(e.message, true); }
    setCloseBusy(false);
    setClosing(null);
    load();
  };

  const stopSharing = async () => {
    const c = stopping;
    setStopBusy(true);
    try {
      await api.unshareChat(account.id, c.id);
      actions.notify(`"${c.title || 'Untitled chat'}" is no longer in ${account.label}'s Code tab. It stays in ${sharedNames(c)}.`);
    } catch (e) { actions.notify(e.message, true); }
    setStopBusy(false);
    setStopping(null);
    load();
  };

  const done = ({ to, title, places, shared }) => {
    setCopying(null);
    load();
    if (shared) {
      actions.notify(`Shared "${title}" with ${to.label}. Launch ${to.label} to see it in its Code tab.`);
      return;
    }
    const desktop = places.some((p) => p.startsWith('Claude Desktop'));
    actions.notify(`Copied "${title}" to ${to.label}: ${places.join(' and ')}.` +
      (desktop ? ` Launch ${to.label} to see it in its Code tab.` : ''));
  };

  return (
    <div className="panel">
      <div className="panel-title" style={{ justifyContent: 'space-between' }}>
        <span>Claude Code chats{chats && chats.length ? ` · ${chats.length}` : ''}</span>
        <IconButton icon="refresh" label="Refresh" hint="Reads this account's chats again" onClick={load} />
      </div>

      <div className="panel-body">
        {!chats && <div className="skeleton" style={{ height: 48 }} />}
        {loadError && <div className="note">{loadError}</div>}

        {chats && chats.length > 0 && (
          <div className="chat-search">
            <svg className="chat-search-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
              <path d="M10.5 10.5 14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
            <input
              type="search"
              placeholder="Search chats by title or folder"
              aria-label="Search chats"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape') setQuery(''); }}
            />
            {searching && (
              <>
                <span className="chat-search-count">{matches.length} of {chats.length}</span>
                <button className="chat-search-clear" onClick={() => setQuery('')} title="Clear search" aria-label="Clear search">×</button>
              </>
            )}
          </div>
        )}

        {searching && matches.length === 0 && (
          <div className="note">No chats match &quot;{query.trim()}&quot;.</div>
        )}
        {chats && chats.length === 0 && !loadError && (
          <div className="note">
            No Claude Code chats yet. Chats from this account&apos;s Terminal, VS Code and Claude
            Desktop Code tab show here.
          </div>
        )}

        {shown.length > 0 && (
          <div className="chat-list">
            {shown.map((c) => {
              const blocked = c.running ? 'Close this chat first.'
                : !c.folderExists ? 'Its project folder is not on this PC.'
                : null;
              return (
                <div className="chat-row" key={`${c.source}:${c.id}`}>
                  <div className="chat-info">
                    <div className="chat-title">
                      {c.running && <Tip label="Open now" hint="This chat is loaded in Claude right now"><span className="dot running" /></Tip>}
                      <span>{c.title || 'Untitled chat'}</span>
                      {isShared(c) && (
                        <Tip label={`Shared with ${sharedNames(c)}`} hint="The same chat is in both Code tabs. Use it from one account at a time">
                          <span className="pill accent">Shared · {sharedNames(c)}</span>
                        </Tip>
                      )}
                    </div>
                    <div className="chat-meta" title={c.cwd || ''}>
                      {SOURCE_LABEL[c.source] && <span title={SOURCE_TIP[c.source]}>{SOURCE_LABEL[c.source]}  ·  </span>}
                      {folderName(c.cwd)}{!c.folderExists ? ' (missing)' : ''}  ·  {relativeTime(c.lastUsed)}  ·  {bytes(c.size)}
                      {c.behind && <span className="chat-behind">  ·  new messages from {sharedNames(c)}</span>}
                    </div>
                  </div>
                  {typeof c.remoteControl === 'boolean' && (
                    <Tip
                      label={c.remoteControl ? 'Remote Control is on' : 'Remote Control is off'}
                      hint={c.remoteControl
                        ? 'You can reach this chat from your phone or claude.ai. Change it in Claude Desktop'
                        : 'Turn it on in Claude Desktop to reach this chat from your phone or claude.ai'}
                    >
                      <span className={c.remoteControl ? 'chat-remote on' : 'chat-remote'} role="img"
                            aria-label={c.remoteControl ? 'Remote Control on' : 'Remote Control off'}>
                        <Icon name="remote" size={16} className="btn-icon" />
                      </span>
                    </Tip>
                  )}
                  <div className="chat-actions">
                    {c.behind && windowOpen ? (
                      <IconButton
                        icon="refresh" tone="accent" label="Use here"
                        hint={`${sharedNames(c)} sent new messages. Restarts ${account.label}'s Claude window so the chat shows them`}
                        onClick={() => { setRestart(true); setClosing({ ...c, useHere: true }); }}
                      />
                    ) : c.running ? (
                      <IconButton
                        icon="close" tone="strong" label="Close chat"
                        hint="Ends this chat's Claude Code, so it can be continued or copied. The conversation is kept"
                        onClick={() => setClosing(c)}
                      />
                    ) : (
                      <IconButton
                        icon="play" tone="strong" label="Continue"
                        hint={blocked || (c.source === 'account'
                          ? 'Carries on this chat in a terminal'
                          : 'Carries on this chat in a terminal, as the account plain claude is signed in to')}
                        onClick={() => resume(c)} disabled={!!blocked}
                      />
                    )}
                    <IconButton
                      icon="copy" label="Copy or share"
                      hint={blocked || (others.length === 0
                        ? 'Add another account first'
                        : 'Give this chat to another account: a separate copy, or one shared chat')}
                      onClick={() => setCopying(c)} disabled={!!blocked || others.length === 0}
                    />
                    {isShared(c) && (
                      <IconButton
                        icon="unlink" label="Stop sharing"
                        hint={`Takes this chat out of ${account.label}'s Code tab. It stays in ${sharedNames(c)}`}
                        onClick={() => setStopping(c)}
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {account.kind === 'default' && chats && chats.length > 0 && (
          <div className="panel-foot">
            Also shows chats in <code>~/.claude</code>, where plain <code>claude</code> and Claude
            Desktop&apos;s Code tab keep them, whichever account was signed in there.
          </div>
        )}

        {!searching && chats && chats.length > SHOWN && (
          <button className="link" style={{ marginTop: 8 }} onClick={() => setAll(!all)}>
            {all ? 'Show fewer' : `Show all ${chats.length}`}
          </button>
        )}
      </div>

      {closing && createPortal(
        <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && !closeBusy && setClosing(null)}>
          <div className="modal" role="dialog" aria-modal="true"
               onKeyDown={(e) => { if (e.key === 'Escape' && !closeBusy) setClosing(null); }}>
            <h2>{closing.useHere ? 'Use' : 'Close'} &quot;{closing.title || 'Untitled chat'}&quot;{closing.useHere ? ` in ${account.label}?` : '?'}</h2>
            {closing.useHere ? (
              <>
                <p>
                  This chat is shared with {sharedNames(closing)}. This ends it wherever it is loaded, so no
                  account is left holding an old copy; anything Claude is doing in it right now stops.
                </p>
                {windowOpen ? (
                  <label className="copy-chat-mode">
                    <input type="checkbox" checked={restart} onChange={(e) => setRestart(e.target.checked)} disabled={closeBusy} />
                    <span>
                      <strong>Restart {account.label}&apos;s Claude window</strong>
                      <span className="copy-chat-hint">
                        Needed to see the other account&apos;s new messages. Anything running in {account.label}&apos;s
                        other chats stops too
                      </span>
                    </span>
                  </label>
                ) : (
                  <p>Then launch {account.label} and open the chat in its Code tab to carry on from the latest message.</p>
                )}
              </>
            ) : (
              <p>
                This ends the Claude Code process running this chat. Anything Claude is doing in it
                right now stops; the conversation so far is kept and can be continued or copied.
              </p>
            )}
            {closing.source !== 'account' && !closing.useHere && (
              <p>If it is open in Claude Desktop&apos;s Code tab, that tab shows it as stopped.</p>
            )}
            <div className="buttons">
              <button autoFocus onClick={() => setClosing(null)} disabled={closeBusy}>Cancel</button>
              <button className="danger" onClick={closeChat} disabled={closeBusy}>
                {closeBusy ? (closing.useHere ? 'Working…' : 'Closing…') : closing.useHere ? 'Use here' : 'Close chat'}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {stopping && createPortal(
        <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && !stopBusy && setStopping(null)}>
          <div className="modal" role="dialog" aria-modal="true"
               onKeyDown={(e) => { if (e.key === 'Escape' && !stopBusy) setStopping(null); }}>
            <h2>Stop sharing &quot;{stopping.title || 'Untitled chat'}&quot;?</h2>
            <p>
              This takes the chat out of {account.label}&apos;s Code tab. The conversation is kept and stays
              in {sharedNames(stopping)}. {account.label}&apos;s Claude window must be closed.
            </p>
            <div className="buttons">
              <button autoFocus onClick={() => setStopping(null)} disabled={stopBusy}>Cancel</button>
              <button className="danger" onClick={stopSharing} disabled={stopBusy}>
                {stopBusy ? 'Stopping…' : 'Stop sharing'}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* Rendered at page level: the panel's backdrop blur would otherwise
          trap the fixed overlay inside it, under the panels below. */}
      {copying && createPortal(
        <CopyChatDialog
          chat={copying}
          from={account}
          accounts={others}
          running={running}
          scanOk={scanOk}
          onDone={done}
          onCancel={() => setCopying(null)}
        />,
        document.body
      )}
    </div>
  );
}
