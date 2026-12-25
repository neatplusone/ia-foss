/**
 * Put text on the clipboard. BROWSER ONLY.
 *
 * `navigator.clipboard` exists only on https (and localhost). An archive reached over plain http,
 * as many home installs are, has no such thing, and a Copy button built on it alone does nothing.
 * So when it is missing or refuses, the text is copied the old way: selected in an off-screen box
 * and copied with the browser's own copy command. Returns whether the text was copied.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (window.isSecureContext && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the other way */
  }
  const box = document.createElement('textarea');
  box.value = text;
  box.setAttribute('readonly', '');
  box.style.position = 'fixed';
  box.style.top = '0';
  box.style.left = '-9999px';
  box.style.opacity = '0';
  const active = document.activeElement as HTMLElement | null;
  document.body.appendChild(box);
  try {
    box.select();
    box.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    box.remove();
    active?.focus?.();
  }
}
