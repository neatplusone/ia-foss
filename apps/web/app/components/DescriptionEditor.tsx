'use client';

/**
 * The description editor: what you see is what you get, with archive.org's toolbar (same buttons,
 * same order): bold, italic, underline, numbered list, bulleted list, add link, remove link, smaller
 * text, larger text, clear formatting, show the HTML code.
 *
 * `value` / `onChange` carry the description AS IT IS STORED: always the output of
 * `cleanDescriptionHtml` (or plain text, for a description that is only lines of text). Until the
 * person changes something, nothing is reported, so an untouched description is saved untouched.
 *
 * Nothing goes into the editing area except through `description-clean` (stored value, pasted and
 * dropped content, the HTML typed in the code view), so the area can never hold anything that runs.
 *
 * Formatting uses the browser's own editing commands. They are reached only through `editing` below;
 * whatever markup a browser writes for them is normalised by the cleaner.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  AArrowDown,
  AArrowUp,
  Bold,
  CodeXml,
  Italic,
  Link as LinkIcon,
  List,
  ListOrdered,
  RemoveFormatting,
  Underline,
  Unlink,
  type LucideIcon,
} from 'lucide-react';
import {
  MAX_SIZE_LEVEL,
  MIN_SIZE_LEVEL,
  cleanDescriptionHtml,
  cleanHtmlForEditor,
  descriptionEditorHtml,
  editorHtmlToStored,
} from '../lib/description-clean';
import { looksLikeHtml, safeHref } from '../lib/description-html';

/** The one place the browser's (old but universal) editing commands are called. */
const editing = {
  run(command: string, value?: string): boolean {
    try {
      return document.execCommand(command, false, value);
    } catch {
      return false;
    }
  },
  isOn(command: string): boolean {
    try {
      return document.queryCommandState(command);
    } catch {
      return false;
    }
  },
};

type Action =
  | 'bold'
  | 'italic'
  | 'underline'
  | 'ol'
  | 'ul'
  | 'link'
  | 'unlink'
  | 'smaller'
  | 'larger'
  | 'clear'
  | 'source';

interface Tool {
  action: Action;
  label: string;
  /** Letter of the Ctrl/Cmd shortcut, if it has one. */
  key?: string;
  icon: LucideIcon;
  /** Shows as pressed while the text at the cursor has it. */
  toggles?: boolean;
  /** Starts a new group (a thin divider before it). */
  gap?: boolean;
}

/** archive.org's order. */
const TOOLS: readonly Tool[] = [
  { action: 'bold', label: 'Bold', key: 'B', icon: Bold, toggles: true },
  { action: 'italic', label: 'Italic', key: 'I', icon: Italic, toggles: true },
  { action: 'underline', label: 'Underline', key: 'U', icon: Underline, toggles: true },
  { action: 'ol', label: 'Numbered list', icon: ListOrdered, toggles: true, gap: true },
  { action: 'ul', label: 'Bulleted list', icon: List, toggles: true },
  { action: 'link', label: 'Add a link', key: 'K', icon: LinkIcon, toggles: true, gap: true },
  { action: 'unlink', label: 'Remove link', icon: Unlink },
  { action: 'smaller', label: 'Smaller text', icon: AArrowDown, gap: true },
  { action: 'larger', label: 'Larger text', icon: AArrowUp },
  { action: 'clear', label: 'Clear formatting', icon: RemoveFormatting },
  { action: 'source', label: 'Show the HTML code', icon: CodeXml, toggles: true, gap: true },
];
const SOURCE_INDEX = TOOLS.findIndex((t) => t.action === 'source');

type Active = Partial<Record<Action, boolean>>;
const NO_ACTIVE: Active = {};

const escapeHtml = (s: string): string =>
  s.replace(/[&<>"]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));

/**
 * What the person typed into the link box → an address the item page will link to, or null.
 * "example.org/page" gets https:// and "someone@example.org" gets mailto:, as people expect.
 */
export function linkAddress(typed: string): string | null {
  let v = typed.trim();
  if (!v) return null;
  if (!/^(https?:\/\/|mailto:)/i.test(v)) {
    if (/^[^\s@/:]+@[^\s@/:]+\.[^\s@/:]+$/.test(v)) v = `mailto:${v}`;
    else if (/^[^\s/:@.]+(\.[^\s/:@.]+)+(:\d+)?([/?#]\S*)?$/.test(v)) v = `https://${v}`;
  }
  if (/\s/.test(v)) return null;
  const href = safeHref(v);
  if (!href) return null;
  if (/^https?:/i.test(href)) {
    try {
      if (!new URL(href).hostname) return null;
    } catch {
      return null;
    }
  } else if (!/^mailto:[^\s@]+@[^\s@]+$/i.test(href.split('?')[0]!)) {
    return null;
  }
  return href;
}

export function DescriptionEditor({
  value,
  onChange,
  label,
  labelledBy,
  placeholder,
  name,
}: {
  /** The description as stored. */
  value: string;
  onChange: (stored: string) => void;
  /** Accessible name, when there is no visible label to point at. */
  label?: string;
  labelledBy?: string;
  placeholder?: string;
  /** Also keep a hidden form field of this name holding the stored value. */
  name?: string;
}) {
  const id = useId();
  const area = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const linkInput = useRef<HTMLInputElement>(null);
  const sourceArea = useRef<HTMLTextAreaElement>(null);
  /** The last selection that was inside the editing area (a toolbar or the link box may take focus). */
  const savedRange = useRef<Range | null>(null);
  /** The value this editor last reported (or was given): anything else arriving is an outside change. */
  const reported = useRef(value);
  /** A description that is plain text stays plain text while it is only lines of text. */
  const preferPlain = useRef(!looksLikeHtml(value));
  /** Whether anything was typed in the code view since it was opened (just looking changes nothing). */
  const sourceEdited = useRef(false);

  // Fixed for the life of the component: React must never rewrite the editing area under the cursor.
  const [initialHtml] = useState(() => ({ __html: descriptionEditorHtml(value) }));
  const [mode, setMode] = useState<'visual' | 'source'>('visual');
  const [source, setSource] = useState('');
  const [active, setActive] = useState<Active>(NO_ACTIVE);
  const [focusIndex, setFocusIndex] = useState(0);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');
  const [linkError, setLinkError] = useState('');
  const [mac, setMac] = useState(false);

  useEffect(() => {
    setMac(/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent));
  }, []);

  const report = useCallback(
    (stored: string) => {
      if (stored === reported.current) return;
      reported.current = stored;
      onChange(stored);
    },
    [onChange],
  );
  /** Read the editing area and report what would be stored. */
  const reportArea = useCallback(() => {
    const el = area.current;
    if (el) report(editorHtmlToStored(el.innerHTML, preferPlain.current));
  }, [report]);

  // A value that did not come from this editor (a form reset, a preset): show it.
  useEffect(() => {
    if (value === reported.current) return;
    reported.current = value;
    preferPlain.current = !looksLikeHtml(value);
    setSource(value);
    if (area.current) area.current.innerHTML = descriptionEditorHtml(value);
  }, [value]);

  const selectionInside = useCallback((): Range | null => {
    const el = area.current;
    const sel = typeof window === 'undefined' ? null : window.getSelection();
    if (!el || !sel || sel.rangeCount === 0) return null;
    const range = sel.getRangeAt(0);
    return el.contains(range.commonAncestorContainer) ? range : null;
  }, []);

  /** The element of this tag that holds the start of the selection, if any. */
  const enclosing = useCallback((range: Range | null, tag: string): HTMLElement | null => {
    const el = area.current;
    let node: Node | null = range ? range.startContainer : null;
    while (node && node !== el) {
      if (node instanceof HTMLElement && node.tagName.toLowerCase() === tag) return node;
      node = node.parentNode;
    }
    return null;
  }, []);

  const refresh = useCallback(() => {
    const range = selectionInside();
    if (!range) return;
    savedRange.current = range.cloneRange();
    const link = enclosing(range, 'a') !== null;
    const next: Active = {
      bold: editing.isOn('bold'),
      italic: editing.isOn('italic'),
      // a link is drawn underlined; that is not the Underline button's doing
      underline: editing.isOn('underline') && (!link || enclosing(range, 'u') !== null),
      ol: editing.isOn('insertOrderedList'),
      ul: editing.isOn('insertUnorderedList'),
      link,
    };
    setActive((prev) =>
      (Object.keys(next) as Action[]).every((k) => Boolean(prev[k]) === Boolean(next[k])) ? prev : next,
    );
  }, [enclosing, selectionInside]);

  useEffect(() => {
    document.addEventListener('selectionchange', refresh);
    return () => document.removeEventListener('selectionchange', refresh);
  }, [refresh]);

  /** Put the cursor back where it was in the editing area (at the end, the first time). */
  const restoreSelection = useCallback((): Range | null => {
    const el = area.current;
    const sel = window.getSelection();
    if (!el || !sel) return null;
    // Read before focusing: giving the area the focus can itself move the cursor to its start.
    let range = selectionInside() ?? savedRange.current;
    if (!range || !el.contains(range.commonAncestorContainer)) {
      range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
    }
    range = range.cloneRange();
    el.focus({ preventScroll: true });
    sel.removeAllRanges();
    sel.addRange(range);
    savedRange.current = range.cloneRange();
    return range;
  }, [selectionInside]);

  /** Text size at the cursor, in steps from normal. */
  const sizeLevel = useCallback((range: Range | null): number => {
    const el = area.current;
    let level = 0;
    let node: Node | null = range ? range.startContainer : null;
    while (node && node !== el) {
      if (node instanceof HTMLElement) {
        const tag = node.tagName.toLowerCase();
        if (tag === 'font' && /^[1-7]$/.test(node.getAttribute('size') ?? '')) {
          return level + Number(node.getAttribute('size')) - 3; // a fixed size: nothing above it counts
        }
        if (tag === 'big') level += 1;
        if (tag === 'small') level -= 1;
      }
      node = node.parentNode;
    }
    return level;
  }, []);

  const openLink = useCallback(() => {
    const range = restoreSelection();
    const a = enclosing(range, 'a');
    if (a) {
      // Editing an existing link: the whole link, with its address filled in.
      const whole = document.createRange();
      whole.selectNodeContents(a);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(whole);
      savedRange.current = whole.cloneRange();
    } else if (range) {
      savedRange.current = range.cloneRange();
    }
    setLinkUrl(a?.getAttribute('href') ?? '');
    setLinkError('');
    setLinkOpen(true);
  }, [enclosing, restoreSelection]);

  useEffect(() => {
    if (linkOpen) linkInput.current?.focus();
  }, [linkOpen]);

  const closeLink = useCallback(() => {
    setLinkOpen(false);
    setLinkError('');
    restoreSelection();
  }, [restoreSelection]);

  const applyLink = useCallback(() => {
    const href = linkAddress(linkUrl);
    if (!href) {
      setLinkError('Enter a web address (https://…) or an email address.');
      return;
    }
    const sel = restoreSelection() && window.getSelection();
    if (!sel) return;
    if (sel.isCollapsed) {
      // Nothing selected: the address itself becomes the linked text.
      editing.run('insertHTML', `<a href="${escapeHtml(href)}">${escapeHtml(href.replace(/^mailto:/i, ''))}</a>`);
    } else {
      editing.run('createLink', href);
    }
    setLinkOpen(false);
    setLinkError('');
    reportArea();
    refresh();
  }, [linkUrl, refresh, reportArea, restoreSelection]);

  const toggleSource = useCallback(() => {
    setLinkOpen(false);
    if (mode === 'visual') {
      sourceEdited.current = false;
      setSource(cleanDescriptionHtml(reported.current));
      setMode('source');
      return;
    }
    if (!sourceEdited.current) {
      setMode('visual'); // only looked: the formatted text is still as it was
      return;
    }
    // Back from the code view: what was typed there goes through the cleaner like everything else.
    const cleaned = cleanDescriptionHtml(source).trim();
    preferPlain.current = !looksLikeHtml(cleaned);
    report(cleaned);
    if (area.current) area.current.innerHTML = descriptionEditorHtml(cleaned);
    savedRange.current = null;
    setMode('visual');
  }, [mode, report, source]);

  useEffect(() => {
    if (mode === 'source') sourceArea.current?.focus();
  }, [mode]);

  const act = useCallback(
    (action: Action) => {
      if (action === 'source') {
        toggleSource();
        return;
      }
      if (mode !== 'visual') return;
      if (action === 'link') {
        if (linkOpen) closeLink();
        else openLink();
        return;
      }
      // A button reached with the keyboard keeps the focus; the command still goes to the text.
      const from = document.activeElement;
      const range = restoreSelection();
      editing.run('styleWithCSS', 'false');
      switch (action) {
        case 'bold':
        case 'italic':
        case 'underline':
          editing.run(action);
          break;
        case 'ol':
          editing.run('insertOrderedList');
          break;
        case 'ul':
          editing.run('insertUnorderedList');
          break;
        case 'unlink': {
          const a = enclosing(range, 'a');
          if (a && range?.collapsed) {
            // The cursor is just standing in a link: remove that link, keep its text.
            const whole = document.createRange();
            whole.selectNodeContents(a);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(whole);
          }
          editing.run('unlink');
          break;
        }
        case 'smaller':
        case 'larger': {
          const level = sizeLevel(range) + (action === 'larger' ? 1 : -1);
          if (level >= MIN_SIZE_LEVEL && level <= MAX_SIZE_LEVEL) editing.run('fontSize', String(level + 3));
          break;
        }
        case 'clear':
          editing.run('removeFormat');
          break;
      }
      reportArea();
      refresh();
      if (from instanceof HTMLElement && toolbar.current?.contains(from)) from.focus();
    },
    [closeLink, enclosing, linkOpen, mode, openLink, refresh, reportArea, restoreSelection, sizeLevel, toggleSource],
  );

  function onAreaKeyDown(e: React.KeyboardEvent) {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    const key = e.key.toLowerCase();
    const action: Action | null =
      key === 'b' ? 'bold' : key === 'i' ? 'italic' : key === 'u' ? 'underline' : key === 'k' ? 'link' : null;
    if (!action) return;
    e.preventDefault();
    act(action);
  }

  /** Pasted and dropped content goes in cleaned (or as plain text), never as it came. */
  function insertClipboard(data: DataTransfer | null) {
    if (!data) return;
    const html = data.getData('text/html');
    const cleaned = html ? cleanHtmlForEditor(html) : '';
    if (cleaned) editing.run('insertHTML', cleaned);
    else {
      const text = data.getData('text/plain');
      if (text) editing.run('insertText', text);
    }
    reportArea();
  }
  function onPaste(e: React.ClipboardEvent) {
    e.preventDefault();
    insertClipboard(e.clipboardData);
  }
  /** True while text picked up inside this area is being dragged: dropping it moves it. */
  const draggingOwn = useRef(false);
  function onDrop(e: React.DragEvent) {
    // Never let the browser place dropped content itself: for a moment it would put the page's
    // own markup (a picture from another site, say) into the area. We place a cleaned copy.
    e.preventDefault();
    const own = draggingOwn.current;
    draggingOwn.current = false;
    const types = Array.from(e.dataTransfer.types);
    if (types.includes('Files')) return; // a dropped picture or file has no place in a description
    const el = area.current;
    if (!el) return;
    const doc = el.ownerDocument as Document & {
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    };
    let at: Range | null = null;
    const pos = doc.caretPositionFromPoint?.(e.clientX, e.clientY);
    if (pos) {
      at = doc.createRange();
      at.setStart(pos.offsetNode, pos.offset);
    } else if (doc.caretRangeFromPoint) {
      at = doc.caretRangeFromPoint(e.clientX, e.clientY);
    }
    if (!at || !el.contains(at.startContainer)) return;
    at.collapse(true);
    const sel = doc.getSelection();
    if (!sel) return;
    if (own && sel.rangeCount > 0 && !sel.isCollapsed) {
      if (sel.getRangeAt(0).isPointInRange(at.startContainer, at.startOffset)) return; // dropped on itself
      editing.run('delete'); // moved, not copied; `at` follows the change
    }
    sel.removeAllRanges();
    sel.addRange(at);
    insertClipboard(e.dataTransfer);
  }

  /** Arrow keys move along the toolbar; Tab leaves it (one stop in the page's tab order). */
  function onToolbarKeyDown(e: React.KeyboardEvent) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const buttons = Array.from(toolbar.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
    if (buttons.length === 0) return;
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const to =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? buttons.length - 1
          : (at + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    e.preventDefault();
    buttons[to]!.focus();
  }

  const inSource = mode === 'source';
  const tabStop = inSource ? SOURCE_INDEX : focusIndex;
  const mod = mac ? '⌘' : 'Ctrl+';

  return (
    <div className="desc-editor" data-mode={mode}>
      <div
        className="desc-toolbar"
        role="toolbar"
        aria-label="Text formatting"
        aria-controls={`${id}-area`}
        ref={toolbar}
        onKeyDown={onToolbarKeyDown}
      >
        {TOOLS.map((tool, i) => {
          const Icon = tool.icon;
          const isSource = tool.action === 'source';
          const pressed = isSource ? inSource : tool.action === 'link' ? linkOpen || Boolean(active.link) : Boolean(active[tool.action]);
          const text = isSource && inSource ? 'Back to the formatted text' : tool.label;
          return (
            <button
              key={tool.action}
              type="button"
              className="desc-tool"
              data-gap={tool.gap ? '' : undefined}
              title={tool.key ? `${text} (${mod}${tool.key})` : text}
              aria-label={text}
              aria-pressed={tool.toggles ? pressed && (isSource || !inSource) : undefined}
              aria-keyshortcuts={tool.key ? `Control+${tool.key} Meta+${tool.key}` : undefined}
              aria-expanded={tool.action === 'link' ? linkOpen : undefined}
              disabled={inSource && !isSource}
              tabIndex={i === tabStop ? 0 : -1}
              onFocus={() => setFocusIndex(i)}
              // Keep the cursor (and the selection) in the text when a button is clicked.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => act(tool.action)}
            >
              <Icon size={16} aria-hidden />
            </button>
          );
        })}
      </div>

      {linkOpen && !inSource && (
        <div className="desc-link" role="group" aria-label="Link">
          <label className="desc-link-label" htmlFor={`${id}-link`}>
            Link to
          </label>
          <input
            id={`${id}-link`}
            ref={linkInput}
            className="desc-link-input"
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://example.org/page"
            value={linkUrl}
            aria-invalid={linkError ? true : undefined}
            aria-describedby={linkError ? `${id}-link-error` : undefined}
            onChange={(e) => {
              setLinkUrl(e.target.value);
              setLinkError('');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault(); // never submit the form around the editor
                applyLink();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                closeLink();
              }
            }}
          />
          <button type="button" className="desc-link-btn" data-primary onClick={applyLink}>
            Add link
          </button>
          <button type="button" className="desc-link-btn" onClick={closeLink}>
            Cancel
          </button>
          {linkError && (
            <span className="desc-link-error" id={`${id}-link-error`} role="alert">
              {linkError}
            </span>
          )}
        </div>
      )}

      <div
        id={`${id}-area`}
        ref={area}
        className="desc-area item-description-html"
        hidden={inSource}
        contentEditable={!inSource}
        suppressContentEditableWarning
        // typed into before the page finished loading, or touched by a browser extension: leave it be
        suppressHydrationWarning
        role="textbox"
        aria-multiline="true"
        aria-label={labelledBy ? undefined : (label ?? 'Description')}
        aria-labelledby={labelledBy}
        data-placeholder={placeholder}
        data-empty={value.trim() === '' ? '' : undefined}
        spellCheck
        dangerouslySetInnerHTML={initialHtml}
        onInput={reportArea}
        onKeyDown={onAreaKeyDown}
        onKeyUp={refresh}
        onMouseUp={refresh}
        onFocus={refresh}
        onPaste={onPaste}
        onDrop={onDrop}
        onDragStart={() => {
          draggingOwn.current = true;
        }}
        onDragEnd={() => {
          draggingOwn.current = false;
        }}
      />
      {inSource && (
        <textarea
          ref={sourceArea}
          className="desc-source"
          rows={8}
          spellCheck={false}
          aria-label={`${label ?? 'Description'} as HTML code`}
          value={source}
          onChange={(e) => {
            sourceEdited.current = true;
            setSource(e.target.value);
            // What would be stored is always the cleaned form, also while the code is being typed.
            report(cleanDescriptionHtml(e.target.value).trim());
          }}
          // Leaving the box shows the code as it will be stored.
          onBlur={() => setSource(cleanDescriptionHtml(reported.current))}
        />
      )}
      {name && <input type="hidden" name={name} value={value} />}
    </div>
  );
}
