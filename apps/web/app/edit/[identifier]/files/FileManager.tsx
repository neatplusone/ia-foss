'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ChevronDown, ChevronRight, File as FileIcon, FilePlus, Folder, FolderPlus, FolderUp, Lock, LockOpen, Pencil, Trash2 } from 'lucide-react';
import { baseName, clash, folderOf, join, movable, moveFolder, moveIntoFolder, partProblem, treeRows, type Move } from './file-tree';
import { useAddFiles } from './AddFiles';

export interface ManagedFile {
  name: string;
  size: string;
  format: string;
  source: string;
  /** System sidecars: listed, never deletable. */
  locked: boolean;
  /** Per-file download lock: listed for everyone, downloadable by the owner only. */
  downloadLocked: boolean;
}

type Editing =
  | { kind: 'file'; name: string; value: string }
  | { kind: 'folder'; path: string; value: string }
  | { kind: 'new'; parent: string; value: string };
/** A move or rename made on the page, kept until the person saves or discards the changes. */
interface Change {
  moves: Move[];
  /** "Moved the folder a into b" */
  said: string;
  /** Also on the page: its own folders follow, the name box closes. */
  after?: () => void;
}

/** As many renames as the server takes in one request. */
const MAX_RENAMES = 500;

type Menu = { x: number; y: number; target: { kind: 'file'; name: string } | { kind: 'folder'; path: string } | { kind: 'top' } };

/**
 * The item's files as a tree, as in archive.org's file editor: add files from the computer (with
 * the buttons, or by dragging them onto the list or onto a folder), rename a file or a folder, make
 * a folder, drag a file into one, delete a file — from the buttons on each row, from the right-click
 * menu, or with F2 and Delete. A folder is only the part of a file's name before a `/`, so every
 * one of these is a rename; a new folder exists once a file is put in it.
 *
 * Nothing here decides what is allowed. The server checks who is asking and every name again, and
 * a change either happens whole or not at all.
 */
export function FileManager({ identifier, files }: { identifier: string; files: ManagedFile[] }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState<string | null>(null);
  /**
   * Moves and renames made on the page and not saved yet: each file's name as stored → its new
   * name. Nothing is sent until "Done editing", all of it in one go; "Discard changes" puts the list back
   * as it was (a slip of the mouse, a cat on the keyboard, a layout tried and not liked).
   */
  const [pending, setPending] = useState<Map<string, string>>(new Map());
  /** What was done, in words, for the list under the Save bar. */
  const [log, setLog] = useState<string[]>([]);
  /** The page's own empty folders as they were before the first change, for Discard. */
  const extraBefore = useRef<string[] | null>(null);
  /** Saved: the new names stay shown until the list comes back with them (or a little while). */
  const [landed, setLanded] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [closed, setClosed] = useState<Set<string>>(new Set());
  /** Folders made on this page that have no file in them yet. */
  const [extra, setExtra] = useState<string[]>([]);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  /** A folder of the item being dragged onto another folder. */
  const [draggingFolder, setDraggingFolder] = useState<string | null>(null);
  // The same, at once: a drop can come before the page has redrawn after the drag started.
  const dragRef = useRef<{ file: string | null; folder: string | null }>({ file: null, folder: null });
  const [over, setOver] = useState<string | null>(null);
  /** Files are being dragged in from the computer (not a file of the item being moved). */
  const [outside, setOutside] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  // The list as it is on the page: every unsaved move and rename already applied to it.
  const tree = useMemo(
    () => files.map((f) => ({ ...f, name: pending.get(f.name) ?? f.name, stored: f.name, system: f.locked, derived: f.source === 'derivative' })),
    [files, pending],
  );
  // After a save: once the list from the server has every new name, it is shown as it is; if it
  // has not come back in a few seconds, it is fetched again and shown as the server has it.
  useEffect(() => {
    if (!landed) return;
    const names = new Set(files.map((f) => f.name));
    const done = () => {
      setPending(new Map());
      setLanded(false);
    };
    if ([...pending.values()].every((n) => names.has(n))) return done();
    // Saved, but the list has not come back: load the page again rather than show the old names.
    const t = window.setTimeout(() => window.location.reload(), 8000);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files, landed]);
  const staged = !landed && (pending.size > 0 || log.length > 0);
  // Unsaved changes: leaving the page asks first, by a page load (the browser asks), a link inside
  // the site or the browser's Back button (asked here).
  useEffect(() => {
    if (!staged) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    const onLink = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download')) return;
      const to = new URL(a.href, window.location.href);
      if (to.origin !== window.location.origin) return;
      if (to.pathname === window.location.pathname && to.search === window.location.search) return;
      if (window.confirm('The changes to the file list are not saved. Leave this page and lose them?')) {
        window.removeEventListener('beforeunload', warn);
        return;
      }
      e.preventDefault();
      e.stopPropagation();
    };
    // Back first lands on a copy of this page put in front of it, so it can be asked about. Each
    // round of changes has its own copy; a Back that already left for another page is let go.
    const here = window.location.href;
    const mark = Math.random().toString(36).slice(2);
    const guard = () => window.history.pushState({ ...(window.history.state ?? {}), iaUnsaved: mark }, '', here);
    guard();
    const onBack = () => {
      if (window.history.state?.iaUnsaved === mark || window.location.href !== here) return;
      if (window.confirm('The changes to the file list are not saved. Leave this page and lose them?')) {
        window.removeEventListener('beforeunload', warn);
        window.removeEventListener('popstate', onBack);
        window.history.back();
        return;
      }
      guard();
    };
    window.addEventListener('beforeunload', warn);
    window.addEventListener('popstate', onBack);
    document.addEventListener('click', onLink, true);
    return () => {
      window.removeEventListener('beforeunload', warn);
      window.removeEventListener('popstate', onBack);
      document.removeEventListener('click', onLink, true);
    };
  }, [staged]);
  const rows = useMemo(() => treeRows(tree, extra, closed), [tree, extra, closed]);
  const byName = useMemo(() => new Map(tree.map((f) => [f.name, f])), [tree]);

  useEffect(() => {
    if (editing) input.current?.select();
    // only when a different thing starts being edited
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing?.kind, editing && ('name' in editing ? editing.name : 'path' in editing ? editing.path : editing.parent)]);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(null);
    window.addEventListener('click', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', key);
    };
  }, [menu]);

  const loginAgain = () => window.location.assign(`/login?next=${encodeURIComponent(`/edit/${identifier}/files`)}`);
  const adder = useAddFiles({ identifier, files: tree, extraFolders: extra, loginAgain, paused: pending.size > 0 || log.length > 0 });
  /** Nothing in the tree changes while something else is being done, files being added included. */
  const blocked = busy !== null || adder.running || landed;
  /** Deleting, locking and adding go by the names as stored: not while there are unsaved changes. */
  const held = blocked || staged;
  const heldWhy = staged ? 'Choose Done editing or Discard changes first.' : undefined;
  const clear = () => {
    setError('');
    setMessage('');
  };

  const post = useCallback(
    async (url: string, body: Record<string, unknown>, fallback: string): Promise<Record<string, unknown> | null> => {
      try {
        const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        if (res.status === 401) {
          loginAgain();
          return null;
        }
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!res.ok || data.ok !== true) {
          setError(typeof data.error === 'string' && data.error ? data.error : `${fallback} (HTTP ${res.status}).`);
          return null;
        }
        return data;
      } catch {
        setError('Could not reach the server. Please try again.');
        return null;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [identifier],
  );

  async function remove(name: string) {
    if (held) return;
    setBusy(name);
    clear();
    const done = await post('/api/items/files/delete', { identifier, filename: name }, `Could not delete ${name}`);
    setBusy(null);
    if (!done) return;
    setMessage(`Deleted ${name}.`);
    setConfirming(null);
    router.refresh();
  }

  async function setLock(name: string, locked: boolean) {
    if (held) return;
    setBusy(name);
    clear();
    const done = await post('/api/items/files/lock', { identifier, filename: name, locked }, `Could not ${locked ? 'lock' : 'unlock'} ${name}`);
    setBusy(null);
    if (!done) return;
    setMessage(locked ? `Locked ${name} — only you can download it now.` : `Unlocked ${name} — it can be downloaded again.`);
    router.refresh();
  }

  /** Every rename, move and folder change starts here: checked, then kept on the page unsaved. */
  function stage(change: Change): void {
    if (blocked) return;
    const taken = clash(tree, change.moves);
    if (taken) {
      setMessage('');
      setError(`There is already a file called “${taken}” in this item.`);
      return;
    }
    // Only folders that exist on this page: nothing in the item changes, nothing to save.
    if (change.moves.length === 0) {
      clear();
      setMenu(null);
      change.after?.();
      return;
    }
    const storedOf = new Map(tree.map((f) => [f.name, f.stored]));
    const next = new Map(pending);
    for (const m of change.moves) {
      const stored = storedOf.get(m.from) ?? m.from;
      if (m.to === stored) next.delete(stored);
      else next.set(stored, m.to);
    }
    // The item changes all at once, so no file may take a name another file has now and is
    // leaving: the server refuses that whole save (and the person would only find out then).
    for (const to of next.values()) {
      if (next.has(to)) {
        setMessage('');
        setError(`“${to}” is still the name of another file until the changes are saved. Choose Done editing first, then make this change.`);
        return;
      }
    }
    if (next.size > MAX_RENAMES) {
      setMessage('');
      setError(`At most ${MAX_RENAMES} files can get new names in one go. Choose Done editing first, then carry on.`);
      return;
    }
    if (extraBefore.current === null) extraBefore.current = extra;
    clear();
    setMenu(null);
    setPending(next);
    setLog((old) => [...old, change.said]);
    change.after?.();
  }

  /** Put the list back as it was before the first unsaved change (empty folders made since too). */
  function discard(): void {
    setPending(new Map());
    setLog([]);
    if (extraBefore.current !== null) setExtra(extraBefore.current);
    extraBefore.current = null;
    setEditing(null);
    clear();
    setMessage('The changes were discarded; nothing was saved.');
  }

  /** All the unsaved changes, in one request: they happen together or not at all. */
  async function saveChanges(): Promise<void> {
    if (blocked || !staged) return;
    const moves = [...pending].map(([from, to]) => ({ from, to }));
    const n = log.length;
    const ok = await send(moves, `Saved ${n === 1 ? 'the change' : `all ${n} changes`}.`);
    if (!ok) return; // nothing changed in the item; the changes stay here to fix or discard
    setLog([]);
    extraBefore.current = null;
    if (moves.length > 0) setLanded(true);
  }

  async function send(moves: Move[], said: string): Promise<boolean> {
    if (moves.length === 0) {
      setMessage(said);
      return true;
    }
    setBusy(moves[0]!.from);
    clear();
    const done = await post('/api/items/files/rename', { identifier, moves }, 'Could not rename');
    setBusy(null);
    if (!done) return false;
    const n = Array.isArray(done.renamed) ? done.renamed.length : moves.length;
    const also = n - moves.length;
    setMessage(also > 0 ? `${said} ${also === 1 ? 'One file made from it' : `${also} files made from them`} went along.` : said);
    router.refresh();
    return true;
  }

  async function commit() {
    if (!editing) return;
    const value = editing.value;
    const problem = partProblem(value);
    if (problem) {
      setMessage('');
      setError(problem);
      return;
    }
    if (editing.kind === 'new') {
      const path = join(editing.parent, value);
      if (rows.some((r) => r.kind === 'folder' && r.path === path) || byName.has(path)) {
        setMessage('');
        setError(`“${value}” is already there.`);
        return;
      }
      setExtra((old) => [...old, path]);
      setClosed((old) => new Set([...old].filter((c) => c !== editing.parent)));
      setEditing(null);
      setError('');
      setMessage(`Made the folder “${value}”. Drag files into it; it is kept once it has a file in it.`);
      return;
    }
    if (editing.kind === 'file') {
      const to = join(folderOf(editing.name), value);
      if (to === editing.name) return setEditing(null);
      stage({
        moves: [{ from: editing.name, to }],
        said: `Renamed ${baseName(editing.name)} to ${value}`,
        after: () => setEditing(null),
      });
      return;
    }
    const from = editing.path;
    const to = join(folderOf(from), value);
    if (to === from) return setEditing(null);
    const moves = moveFolder(tree, from, to);
    stage({
      moves,
      said: `Renamed the folder ${baseName(from)} to ${value}`,
      after: () => {
        // Folders that only exist on this page follow, too.
        setExtra((old) => old.map((e) => (e === from || e.startsWith(`${from}/`) ? `${to}${e.slice(from.length)}` : e)));
        setEditing(null);
      },
    });
  }

  /** Where a dragged folder may go: not where it already is, and not into itself. */
  const folderMayGo = (from: string, into: string) =>
    into !== folderOf(from) && into !== from && !into.startsWith(`${from}/`);

  function dropFolder(from: string, into: string) {
    if (!folderMayGo(from, into)) return;
    const to = join(into, baseName(from));
    // Against every file and folder, not only the rows on show: a closed folder still has its own.
    const taken =
      byName.has(to) ||
      tree.some((f) => f.name.startsWith(`${to}/`)) ||
      extra.some((e) => e === to || e.startsWith(`${to}/`));
    if (taken) {
      setMessage('');
      setError(`There is already a folder or file called “${baseName(from)}” ${into ? `in ${into}` : 'at the top of the item'}.`);
      return;
    }
    const where = into ? `into ${into}` : 'to the top of the item';
    stage({
      moves: moveFolder(tree, from, to),
      said: `Moved the folder ${baseName(from)} ${where}`,
      // Folders that only exist on this page follow, too.
      after: () => setExtra((old) => old.map((e) => (e === from || e.startsWith(`${from}/`) ? `${to}${e.slice(from.length)}` : e))),
    });
  }

  function drop(folder: string) {
    const name = dragRef.current.file ?? dragging;
    const movingFolder = dragRef.current.folder ?? draggingFolder;
    dragRef.current = { file: null, folder: null };
    setDragging(null);
    setDraggingFolder(null);
    setOver(null);
    if (movingFolder !== null) return dropFolder(movingFolder, folder);
    const file = name ? byName.get(name) : undefined;
    if (!file) return;
    const moves = moveIntoFolder(file, folder);
    if (moves.length === 0) return;
    const where = folder ? `into ${folder}` : 'to the top of the item';
    stage({ moves, said: `Moved ${baseName(file.name)} ${where}` });
  }

  const startRename = (name: string) => {
    clear();
    setConfirming(null);
    setEditing({ kind: 'file', name, value: baseName(name) });
  };
  const startFolderRename = (path: string) => {
    clear();
    setEditing({ kind: 'folder', path, value: baseName(path) });
  };
  const startNewFolder = (parent: string) => {
    clear();
    setEditing({ kind: 'new', parent, value: '' });
  };
  const askDelete = (name: string) => {
    clear();
    setEditing(null);
    setConfirming(name);
  };

  const dl = (name: string) =>
    `/download/${encodeURIComponent(identifier)}/${name.split('/').map(encodeURIComponent).join('/')}`;
  /** Files from the computer while there are unsaved changes: not taken (and not opened by the browser). */
  const heldDrop = (e: React.DragEvent): boolean => {
    if (!staged || dragging || draggingFolder !== null || !Array.from(e.dataTransfer.types).includes('Files')) return false;
    e.preventDefault();
    e.stopPropagation();
    if (e.type === 'drop') {
      setMessage('');
      setError('Choose Done editing or Discard changes first, then add files.');
    } else e.dataTransfer.dropEffect = 'none';
    return true;
  };
  const fromComputer = (e: React.DragEvent) => !held && !dragging && draggingFolder === null && Array.from(e.dataTransfer.types).includes('Files');
  const dropProps = (folder: string) => ({
    onDragOver: (e: React.DragEvent) => {
      if (heldDrop(e)) return;
      if (fromComputer(e)) {
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';
        setOutside(true);
        setOver(folder);
        return;
      }
      const movingFolder = dragRef.current.folder ?? draggingFolder;
      if (movingFolder !== null) {
        if (!folderMayGo(movingFolder, folder)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'move';
        setOver(folder);
        return;
      }
      if (!(dragRef.current.file ?? dragging)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      setOver(folder);
    },
    onDragLeave: () => setOver((o) => (o === folder ? null : o)),
    onDrop: (e: React.DragEvent) => {
      if (heldDrop(e)) return;
      e.preventDefault();
      if (fromComputer(e)) {
        e.stopPropagation();
        setOutside(false);
        setOver(null);
        adder.addDrop(e.dataTransfer, folder);
        return;
      }
      drop(folder);
    },
    'data-drop':
      over === folder &&
      (outside
        ? !dragging && draggingFolder === null
        : draggingFolder !== null
          ? folderMayGo(draggingFolder, folder)
          : dragging !== null && folderOf(dragging) !== folder)
        ? ''
        : undefined,
  });
  /** Anywhere else on the editor: files from the computer go to the top of the item. */
  const pageDrop = {
    onDragOver: (e: React.DragEvent) => {
      if (heldDrop(e)) return;
      if (!fromComputer(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setOutside(true);
      setOver('');
    },
    onDragLeave: (e: React.DragEvent) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      setOutside(false);
      setOver(null);
    },
    onDrop: (e: React.DragEvent) => {
      if (heldDrop(e)) return;
      if (!fromComputer(e)) return;
      e.preventDefault();
      setOutside(false);
      setOver(null);
      adder.addDrop(e.dataTransfer, '');
    },
  };
  const openMenu = (e: React.MouseEvent, target: Menu['target']) => {
    e.preventDefault();
    // Kept inside the window: the menu is about 230 by 170.
    setMenu({
      x: Math.max(4, Math.min(e.clientX, window.innerWidth - 236)),
      y: Math.max(4, Math.min(e.clientY, window.innerHeight - 176)),
      target,
    });
  };
  const editor = (label: string) => (
    <span className="fm-edit">
      <input
        ref={input}
        aria-label={label}
        value={editing?.value ?? ''}
        maxLength={255}
        disabled={blocked}
        onChange={(e) => setEditing((old) => (old ? { ...old, value: e.target.value } : old))}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') void commit();
          if (e.key === 'Escape') setEditing(null);
        }}
      />
      <button type="button" className="fm-btn" disabled={blocked} onClick={() => void commit()}>
        {busy ? 'Saving…' : 'Save'}
      </button>
      <button type="button" className="fm-btn" disabled={blocked} onClick={() => setEditing(null)}>
        Cancel
      </button>
    </span>
  );
  const indent = (depth: number) => ({ paddingLeft: 8 + depth * 20 });

  return (
    <div className="fm-wrap" {...pageDrop}>
      <p className="fm-toolbar">
        <button type="button" className="fm-btn" data-tone="go" disabled={held} title={heldWhy} onClick={() => adder.choose('')}>
          <FilePlus size={13} aria-hidden /> Add files
        </button>
        <button type="button" className="fm-btn" disabled={held} title={heldWhy} onClick={() => adder.chooseFolder('')}>
          <FolderUp size={13} aria-hidden /> Add a folder
        </button>
        <button type="button" className="fm-btn" disabled={blocked} onClick={() => startNewFolder('')}>
          <FolderPlus size={13} aria-hidden /> New folder
        </button>
        <span className="owner-muted">
          Drag files or folders from your computer onto the list, or onto a folder to put them in it. Drag a file or a folder onto another folder to
          move it. Right-click a file or folder, or press F2 to rename and Delete to delete. Moves and renames are only shown here until you choose Done editing, which saves them all in one go; Discard changes puts the list back. A new folder stays on this page until a file is put in it. Deleting asks first.
        </span>
      </p>
      {adder.ui}
      {error && (
        <p className="me-problem" role="alert">
          {error}
        </p>
      )}
      {message && (
        <p className="me-saved" role="status">
          {message}
        </p>
      )}
      {staged && (
        <div className="fm-asking" role="region" aria-label="Changes not saved yet">
          <p className="fm-asking-q">
            {log.length === 1 ? '1 change' : `${log.length} changes`} not saved yet — nothing has changed in the item.
          </p>
          <details className="owner-muted">
            <summary style={{ cursor: 'pointer' }}>What will change</summary>
            <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
              {log.slice(-20).map((l, i) => (
                <li key={i} style={{ overflowWrap: 'anywhere' }}>
                  {l}
                </li>
              ))}
              {log.length > 20 && <li>and {log.length - 20} before those</li>}
            </ul>
            <p style={{ margin: '4px 0 0' }}>
              {pending.size === 1 ? '1 file gets a new name' : `${pending.size} files get new names`}; their content and earlier
              versions stay, and files the archive made from them go along.
            </p>
          </details>
          <div className="fm-asking-actions">
            <button type="button" className="fm-btn" data-tone="go" disabled={blocked} onClick={() => void saveChanges()}>
              {busy !== null ? 'Saving…' : 'Done editing'}
            </button>
            <button type="button" className="fm-btn" disabled={busy !== null} onClick={discard}>
              Discard changes
            </button>
          </div>
        </div>
      )}
      {files.length === 0 && extra.length === 0 && !editing ? (
        <p className="owner-muted fm-empty" data-drop={over === '' && outside ? '' : undefined}>
          This item has no files yet. Drop files here, or choose <strong>Add files</strong>.
        </p>
      ) : (
        <table className="meta-table owner-history file-manager" aria-label="Files">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Format</th>
              <th scope="col">Size</th>
              <th scope="col">Kind</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr className="fm-folder fm-top" {...dropProps('')} onContextMenu={(e) => openMenu(e, { kind: 'top' })}>
              <td className="fm-name" colSpan={5}>
                <Folder size={14} aria-hidden /> Top of the item
              </td>
            </tr>
            {editing?.kind === 'new' && editing.parent === '' && (
              <tr className="fm-folder">
                <td className="fm-name" colSpan={5} style={indent(1)}>
                  <Folder size={14} aria-hidden /> {editor('Name of the new folder')}
                </td>
              </tr>
            )}
            {rows.map((r) =>
              r.kind === 'folder' ? (
                <FolderRows key={`d:${r.path}`}>
                  <tr
                    className="fm-folder"
                    tabIndex={0}
                    {...dropProps(r.path)}
                    data-dragging={draggingFolder === r.path ? '' : undefined}
                    draggable={editing === null && !blocked}
                    onDragStart={(e) => {
                      if (e.target !== e.currentTarget) return;
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', r.path);
                      dragRef.current = { file: null, folder: r.path };
                      setDraggingFolder(r.path);
                    }}
                    onDragEnd={() => {
                      dragRef.current = { file: null, folder: null };
                      setDraggingFolder(null);
                      setOver(null);
                    }}
                    onContextMenu={(e) => openMenu(e, { kind: 'folder', path: r.path })}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget || blocked) return;
                      if (e.key === 'F2') startFolderRename(r.path);
                    }}
                  >
                    <td className="fm-name" colSpan={4} style={indent(r.depth + 1)}>
                      {editing?.kind === 'folder' && editing.path === r.path ? (
                        <>
                          <Folder size={14} aria-hidden /> {editor(`New name for the folder ${r.name}`)}
                        </>
                      ) : (
                        <button
                          type="button"
                          className="fm-toggle"
                          aria-expanded={r.open}
                          onClick={() =>
                            setClosed((old) => {
                              const next = new Set(old);
                              if (next.has(r.path)) next.delete(r.path);
                              else next.add(r.path);
                              return next;
                            })
                          }
                        >
                          {r.open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
                          <Folder size={14} aria-hidden /> {r.name}{' '}
                          <span className="owner-muted">
                            {r.files === 0 ? '(empty, not kept yet)' : `(${r.files} ${r.files === 1 ? 'file' : 'files'})`}
                          </span>
                        </button>
                      )}
                    </td>
                    <td className="fm-actions">
                      <button type="button" className="fm-btn" disabled={held} title={heldWhy} onClick={() => adder.choose(r.path)} aria-label={`Add files to ${r.path}`}>
                        <FilePlus size={13} aria-hidden /> Add files
                      </button>
                      <button type="button" className="fm-btn" disabled={blocked} onClick={() => startNewFolder(r.path)} aria-label={`New folder in ${r.path}`}>
                        <FolderPlus size={13} aria-hidden /> New folder
                      </button>
                      <button type="button" className="fm-btn" disabled={blocked} onClick={() => startFolderRename(r.path)} aria-label={`Rename the folder ${r.path}`}>
                        <Pencil size={13} aria-hidden /> Rename
                      </button>
                    </td>
                  </tr>
                  {editing?.kind === 'new' && editing.parent === r.path && (
                    <tr className="fm-folder">
                      <td className="fm-name" colSpan={5} style={indent(r.depth + 2)}>
                        <Folder size={14} aria-hidden /> {editor(`Name of the new folder in ${r.path}`)}
                      </td>
                    </tr>
                  )}
                </FolderRows>
              ) : (
                <tr
                  key={`f:${r.file.name}`}
                  tabIndex={0}
                  data-dragging={dragging === r.file.name ? '' : undefined}
                  data-changed={r.file.stored !== r.file.name ? '' : undefined}
                  title={r.file.stored !== r.file.name ? `Not saved yet: in the item it is still ${r.file.stored}` : undefined}
                  data-fixed={movable(r.file) ? undefined : ''}
                  draggable={movable(r.file) && editing === null && !blocked}
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', r.file.name);
                    dragRef.current = { file: r.file.name, folder: null };
                    setDragging(r.file.name);
                  }}
                  onDragEnd={() => {
                    dragRef.current = { file: null, folder: null };
                    setDragging(null);
                    setOver(null);
                  }}
                  onContextMenu={(e) => openMenu(e, { kind: 'file', name: r.file.name })}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget || r.file.locked || blocked) return;
                    if (e.key === 'F2' && movable(r.file)) startRename(r.file.name);
                    if (e.key === 'Delete' && !held) askDelete(r.file.name);
                  }}
                >
                  <td className="fm-name" style={indent(r.depth + 1)}>
                    {editing?.kind === 'file' && editing.name === r.file.name ? (
                      editor(`New name for ${r.name}`)
                    ) : (
                      <>
                        {r.file.downloadLocked ? <Lock size={13} className="fm-lock" aria-label="Locked" /> : <FileIcon size={13} aria-hidden />}{' '}
                        <a href={dl(r.file.stored)} draggable={false}>
                          {r.name}
                        </a>
                      </>
                    )}
                  </td>
                  <td>{r.file.format}</td>
                  <td className="oh-when">{r.file.size}</td>
                  <td>{r.file.locked ? 'system' : r.file.source}</td>
                  <td className="fm-actions">
                    {r.file.locked ? null : confirming === r.file.name ? (
                      <>
                        <span className="fm-ask">Delete this file?</span>
                        <button type="button" className="fm-btn" data-tone="danger" disabled={held} onClick={() => remove(r.file.name)}>
                          {busy === r.file.name ? 'Deleting…' : 'Confirm'}
                        </button>
                        <button type="button" className="fm-btn" disabled={blocked} onClick={() => setConfirming(null)}>
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        {movable(r.file) && (
                          <button type="button" className="fm-btn" aria-label={`Rename ${r.file.name}`} disabled={blocked} onClick={() => startRename(r.file.name)}>
                            <Pencil size={13} aria-hidden /> Rename
                          </button>
                        )}
                        <button
                          type="button"
                          className="fm-btn"
                          aria-pressed={r.file.downloadLocked}
                          aria-label={`${r.file.downloadLocked ? 'Unlock' : 'Lock'} ${r.file.name}`}
                          disabled={held}
                          title={heldWhy}
                          onClick={() => setLock(r.file.name, !r.file.downloadLocked)}
                        >
                          {r.file.downloadLocked ? (
                            <>
                              <LockOpen size={13} aria-hidden /> Unlock
                            </>
                          ) : (
                            <>
                              <Lock size={13} aria-hidden /> Lock
                            </>
                          )}
                        </button>
                        <button type="button" className="fm-btn" aria-label={`Delete ${r.file.name}`} disabled={held} title={heldWhy} onClick={() => askDelete(r.file.name)}>
                          <Trash2 size={13} aria-hidden /> Delete
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      )}

      {menu && (
        <ul className="fm-menu" role="menu" style={{ left: menu.x, top: menu.y }} onClick={(e) => e.stopPropagation()}>
          {menu.target.kind === 'file' &&
            (() => {
              const file = byName.get(menu.target.name);
              const name = menu.target.name;
              return (
                <>
                  <li className="fm-menu-title">{baseName(name)}</li>
                  <li>
                    <button type="button" role="menuitem" disabled={!file || !movable(file) || blocked} onClick={() => (setMenu(null), startRename(name))}>
                      <Pencil size={13} aria-hidden /> Rename <kbd>F2</kbd>
                    </button>
                  </li>
                  <li>
                    <button type="button" role="menuitem" disabled={!file || file.locked || held} onClick={() => (setMenu(null), askDelete(name))}>
                      <Trash2 size={13} aria-hidden /> Delete <kbd>Delete</kbd>
                    </button>
                  </li>
                  <li>
                    <button type="button" role="menuitem" disabled={blocked} onClick={() => (setMenu(null), startNewFolder(folderOf(name)))}>
                      <FolderPlus size={13} aria-hidden /> New folder…
                    </button>
                  </li>
                </>
              );
            })()}
          {menu.target.kind === 'folder' &&
            (() => {
              const path = menu.target.path;
              return (
                <>
                  <li className="fm-menu-title">{baseName(path)}</li>
                  <li>
                    <button type="button" role="menuitem" disabled={held} onClick={() => (setMenu(null), adder.choose(path))}>
                      <FilePlus size={13} aria-hidden /> Add files here…
                    </button>
                  </li>
                  <li>
                    <button type="button" role="menuitem" disabled={blocked} onClick={() => (setMenu(null), startFolderRename(path))}>
                      <Pencil size={13} aria-hidden /> Rename <kbd>F2</kbd>
                    </button>
                  </li>
                  <li>
                    <button type="button" role="menuitem" disabled={blocked} onClick={() => (setMenu(null), startNewFolder(path))}>
                      <FolderPlus size={13} aria-hidden /> New folder…
                    </button>
                  </li>
                </>
              );
            })()}
          {menu.target.kind === 'top' && (
            <>
              <li>
                <button type="button" role="menuitem" disabled={held} onClick={() => (setMenu(null), adder.choose(''))}>
                  <FilePlus size={13} aria-hidden /> Add files…
                </button>
              </li>
              <li>
                <button type="button" role="menuitem" disabled={blocked} onClick={() => (setMenu(null), startNewFolder(''))}>
                  <FolderPlus size={13} aria-hidden /> New folder…
                </button>
              </li>
            </>
          )}
        </ul>
      )}
    </div>
  );
}

/** A folder's own row and the row for a new folder inside it, kept together under one key. */
function FolderRows({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
