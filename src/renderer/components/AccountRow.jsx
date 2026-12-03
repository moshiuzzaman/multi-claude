import React from 'react';
import { AccountCheckPill } from './AccountCheck.jsx';
import { bytes, relativeTime } from '../lib/format.js';
import { Avatar } from './Avatar.jsx';
import IconButton from './IconButton.jsx';

export default function AccountRow({ account, running, scanOk, size, lastUsed, actions, compactView, onOpen }) {
  const isDefault = account.kind === 'default';
  const missing = account.exists === false;

  // A failed scan reads as "unknown", never as "not running" — the latter would
  // imply it is safe to delete.
  const status = !scanOk ? 'unknown' : running ? 'running' : 'stopped';

  const meta = [];
  if (missing) meta.push('folder missing');
  else meta.push(account.dir);
  if (size) meta.push(bytes(size));
  if (lastUsed) meta.push(`last used ${relativeTime(lastUsed)}`);

  return (
    <div className={missing ? 'acct missing' : 'acct'}>
      <Avatar account={account} status={status} size={42} />

      <div
        className={onOpen ? 'info clickable' : 'info'}
        onClick={onOpen}
        role={onOpen ? 'button' : undefined}
        title={onOpen ? 'Open this account' : undefined}
      >
        <div className="name">
          <span>{account.label}</span>
          {isDefault && <span className="pill">Default</span>}
          {account.kind === 'imported' && <span className="pill">Imported</span>}
          {account.signedIn === false && (
            <span className="pill warn" title="This account's Claude window isn't signed in yet. Launch shows the one-time steps.">
              Not signed in
            </span>
          )}
          <AccountCheckPill account={account} />
          {/* No "Running" pill: the dot and the Close button already say so. */}
        </div>
        <div className="meta" title={account.dir}>{meta.join('  ·  ')}</div>
      </div>

      <div className="actions">
        {/* One button, two states. When the scan could not run we fall back to
            Launch: clicking it on an already-open profile just focuses the
            existing window, whereas offering Close for something that may not
            be running would be a lie. */}
        {running && scanOk ? (
          <>
            <IconButton icon="window" tone="primary" text="Show" label="Show"
              hint="Brings this account's Claude window to the front" onClick={() => actions.show(account)} />
            <IconButton icon="close" tone="strong" label="Close"
              hint="Closes this account's Claude window" onClick={() => actions.close(account)} />
          </>
        ) : (
          <>
            <IconButton icon="play" tone="primary" text="Launch" label="Launch"
              hint="Opens Claude as this account" onClick={() => actions.launch(account)} disabled={missing && !isDefault} />
            {/* Always there, so every row's buttons sit in the same places. */}
            <IconButton icon="close" tone="strong" label="Close" hint="Not running" disabled />
          </>
        )}
        {!compactView && (
          <>
            <span className="actions-gap" aria-hidden="true" />
            <IconButton icon="shortcut" label="Shortcut"
              hint="Puts a shortcut on your desktop that opens this account" onClick={() => actions.shortcut(account)} />
            <IconButton icon="code" label="Use in VS Code"
              hint="Makes VS Code's Claude Code use this account" onClick={() => actions.useVsCodeAccount(account)} />
            <IconButton icon="terminal" label="Terminal"
              hint="Opens a Claude Code terminal as this account" onClick={() => actions.openTerminal(account)} />
            <IconButton icon="rename" label="Rename"
              hint="Changes this account's name in Multi-Claude" onClick={() => actions.startRename(account)} />
            {missing && !isDefault ? (
              <IconButton icon="forget" label="Forget"
                hint="Removes it from this list only" onClick={() => actions.forget(account)} />
            ) : (
              <IconButton icon="trash" tone="danger" label="Delete"
                hint={isDefault ? 'The default account cannot be deleted' : 'Deletes this account and its profile folder for good'}
                onClick={() => actions.startDelete(account)} disabled={isDefault} />
            )}
          </>
        )}
      </div>
    </div>
  );
}
