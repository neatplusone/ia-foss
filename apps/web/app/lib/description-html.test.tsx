import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ItemDescription, descriptionNodes, safeHref } from './description-html';

const html = (s: string) => renderToStaticMarkup(<>{descriptionNodes(s)}</>);

describe('an item’s description', () => {
  it('shows archive.org’s line breaks as line breaks, not as text', () => {
    expect(html('XYZ 500 dienų<br />https://youtu.be/aB3dE5fG7hJ<br />')).toBe('XYZ 500 dienų<br/>https://youtu.be/aB3dE5fG7hJ<br/>');
  });
  it('keeps simple formatting, lists and links', () => {
    expect(html('<p>One <b>bold</b> &amp; <i>two</i></p><ul><li>a</li><li>b</ul>')).toBe('<p>One <b>bold</b> &amp; <i>two</i></p><ul><li>a</li><li>b</li></ul>');
    expect(html('<a href="https://example.org/x?a=1&amp;b=2" onclick="evil()" style="x">site</a>')).toBe(
      '<a href="https://example.org/x?a=1&amp;b=2" rel="nofollow noopener noreferrer ugc" target="_blank">site</a>',
    );
    expect(html('<h1>Big</h1>')).toBe('<h3>Big</h3>');
  });
  it('shows larger and smaller text', () => {
    expect(html('<big>large <big>larger</big></big> and <small>small</small>')).toBe('<big>large <big>larger</big></big> and <small>small</small>');
    expect(html('<big onclick="x()" style="font-size:900px">x</big>')).toBe('<big>x</big>');
  });
  it('never lets anything run or load', () => {
    const out = html(
      '<script>alert(1)</script><img src=x onerror=alert(2)><iframe src="https://evil.invalid"></iframe>' +
        '<a href="javascript:alert(3)">click</a><a href=" JaVa\nScript:alert(4)">c2</a><a href="data:text/html,x">c3</a>' +
        '<style>p{}</style><svg><script>x</script></svg><form action="/x"><input name=a></form><b onmouseover="x()">ok</b>' +
        '<div style="position:fixed">d</div>',
    );
    expect(out).toBe('clickc2c3<b>ok</b><div>d</div>');
    expect(out).not.toMatch(/script|onerror|javascript|iframe|style|<img|<form|<input|onmouseover/i);
  });
  it('treats text that only looks like markup as text', () => {
    expect(html('1 < 2 and a<b, &lt;script&gt;alert(1)&lt;/script&gt;')).toBe('1 &lt; 2 and a&lt;b, &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html('&#60;img src=x&#62; &#x3c;b&#x3e; &#0; &bogus;')).toBe('&lt;img src=x&gt; &lt;b&gt;  &amp;bogus;');
  });
  it('copes with broken and enormous input', () => {
    expect(html('<b><i>x</b>y</i></p></div>')).toBe('<b><i>x</i></b>y');
    expect(html('<p>'.repeat(500) + 'deep').includes('deep')).toBe(true);
    expect(html('<br>'.repeat(10_000)).length).toBeLessThan(5 * 4_100);
    expect(() => html('<' + 'a'.repeat(200_000))).not.toThrow();
  });
  it('stays fast on input built to make it slow', () => {
    const t = Date.now();
    html('<!--'.repeat(25_000));
    html('<a '.repeat(33_000));
    html('<a href="'.repeat(11_000));
    renderToStaticMarkup(<ItemDescription text={'<a '.repeat(400_000)} />);
    expect(Date.now() - t).toBeLessThan(1500);
    expect(html('a<!-- hidden -->b<!-- never closed <b>x</b>')).toBe('ab');
  });
  it('only links to web and mail addresses', () => {
    expect(safeHref('https://example.org/')).toBe('https://example.org/');
    expect(safeHref('mailto:someone@example.org')).toBe('mailto:someone@example.org');
    for (const bad of ['javascript:alert(1)', 'java&#x73;cript:alert(1)', '//example.org', '/details/x', 'vbscript:x', 'data:x', '', ' ']) {
      expect(safeHref(bad), bad).toBeNull();
    }
  });
  it('shows a plain description as typed, with its line breaks', () => {
    expect(renderToStaticMarkup(<ItemDescription text={'one\ntwo & three'} />)).toBe(
      '<p class="item-description" style="white-space:pre-line">one\ntwo &amp; three</p>',
    );
    expect(renderToStaticMarkup(<ItemDescription text="a<br>b" />)).toBe('<div class="item-description item-description-html">a<br/>b</div>');
  });
  describe('tables', () => {
    it('shows a table as a table', () => {
      expect(html('<table><tr><td>Programming</td><td>Brett Innes</td></tr><tr><td>Cat Models</td><td>Psionic</td></tr></table>')).toBe(
        '<table><tbody><tr><td>Programming</td><td>Brett Innes</td></tr><tr><td>Cat Models</td><td>Psionic</td></tr></tbody></table>',
      );
      expect(html('<table>\n<caption>Credits</caption>\n<thead>\n<tr><th>Job</th><th>Who</th></tr>\n</thead>\n<tbody>\n<tr><td>a</td><td></td></tr>\n</tbody>\n</table>')).toBe(
        '<table><caption>Credits</caption><thead><tr><th>Job</th><th>Who</th></tr></thead><tbody><tr><td>a</td><td></td></tr></tbody></table>',
      );
      expect(renderToStaticMarkup(<ItemDescription text="<table><tr><td>a</td></tr></table>" />)).toBe(
        '<div class="item-description item-description-html"><table><tbody><tr><td>a</td></tr></tbody></table></div>',
      );
    });
    it('keeps how far a cell spans and no other attribute', () => {
      const out = html(
        '<table class="x" style="position:fixed" border="1" onclick="x()" background="https://evil.invalid/x.png"><tr style="x">' +
          '<td colspan="2" rowspan=\'3\' style="color:red" class="c" onmouseover="x()" width="9999" id="i">a</td>' +
          '<th COLSPAN=4 scope="col">b</th><td colspan="0">c</td><td colspan="-2">d</td><td colspan="99999">e</td>' +
          '<td colspan="2&quot; onclick=&quot;x()">f</td><td rowspan="1">g</td><td colspan="javascript:x">h</td></tr></table>',
      );
      expect(out).toBe(
        '<table><tbody><tr><td colSpan="2" rowSpan="3">a</td><th colSpan="4">b</th><td>c</td><td>d</td><td>e</td><td>f</td><td>g</td><td>h</td></tr></tbody></table>',
      );
    });
    it('lets nothing in a cell run or load', () => {
      const out = html(
        '<table><tr><td><script>alert(1)</script>safe<img src=x onerror=alert(2)></td>' +
          '<td onclick="alert(3)"><a href="javascript:alert(4)">link</a><a href="https://example.org/" onclick="x()">ok</a></td>' +
          '<td><iframe src="https://evil.invalid"></iframe><style>td{}</style><form><input name=a></form><svg><script>x</script></svg></td></tr>' +
          '<script>alert(5)</script></table>',
      );
      expect(out).toBe(
        '<table><tbody><tr><td>safe</td><td>link<a href="https://example.org/" rel="nofollow noopener noreferrer ugc" target="_blank">ok</a></td><td></td></tr></tbody></table>',
      );
      expect(out).not.toMatch(/script|onerror|onclick|javascript|iframe|style|<img|<form|<input|alert/i);
    });
    it('puts rows, cells and loose text where a table can hold them', () => {
      expect(html('<table><td>a<td>b<tr><th>c</table>after')).toBe('<table><tbody><tr><td>a</td><td>b</td></tr><tr><th>c</th></tr></tbody></table>after');
      expect(html('<table>loose<tr>text<td>a</td></tr><br><b>x</b></table>')).toBe(
        '<table><tbody><tr><td>loose</td></tr><tr><td>text</td><td>a</td></tr><tr><td><b>x</b></td></tr></tbody></table>',
      );
      // never closed: everything after it stays in its last cell, and the table is still whole
      expect(html('<p>before<table><tr><td>a<b>b')).toBe('<p>before</p><table><tbody><tr><td>a<b>b</b></td></tr></tbody></table>');
      // a closing tag does not reach out of its cell
      expect(html('<div>x<table><tr><td>a</div></p>b</td><td>c</td></tr></table>y</div>')).toBe(
        '<div>x<table><tbody><tr><td>ab</td><td>c</td></tr></tbody></table>y</div>',
      );
      // table tags with no table around them are dropped like any unknown tag
      expect(html('<td>a</td><tr><th>b</th></tr><caption>c</caption><tbody>d</tbody>')).toBe('abcd');
    });
    it('only ever builds table > section > row > cell', () => {
      const allowed: Record<string, string[]> = { table: ['caption', 'thead', 'tbody'], thead: ['tr'], tbody: ['tr'], tr: ['td', 'th'] };
      const check = (nodes: unknown, parent: string): void => {
        for (const n of Array.isArray(nodes) ? nodes : [nodes]) {
          if (n === null || n === undefined) continue;
          const el = typeof n === 'object' ? (n as { type?: unknown; props?: { children?: unknown } }) : null;
          const type = el && typeof el.type === 'string' ? el.type : null;
          if (parent in allowed) expect(allowed[parent], `${String(type ?? 'text')} in ${parent}`).toContain(type);
          else if (type) expect(['caption', 'thead', 'tbody', 'tr', 'td', 'th'], `${type} in ${parent || 'root'}`).not.toContain(type);
          if (el && type) check(el.props?.children, type);
        }
      };
      for (const x of [
        '<table><td>a<td>b<tr><th>c</table>after',
        '<table>loose<tr>text<td>a</td></tr><br><b>x</b></table>',
        '<table><tbody>x<thead><td>y</thead>z<caption>c<tr>r</caption>q</table>',
        '<table><tr><td><table><td>in</table>out<tr>next',
        '<b><table><i><tr><u><td>x</u></i></b>y</table>',
        '<ul><li><table><li>a<tr><li>b</ul></table>',
        '<table><tr><td>'.repeat(200) + 'bottom',
        '</td></tr></table><table></tr></td><td></table></table><tr><table><caption><td><caption>',
        '<table><div><p><tr><h1><td><table><p><td><p><div><th><blockquote><thead><pre><tbody>'.repeat(40),
      ]) {
        check(descriptionNodes(x), '');
      }
    });
    it('stops opening tables inside tables before they get too deep, and keeps the text', () => {
      const deep = html('<table><tr><td>'.repeat(200) + 'bottom' + '</td></tr></table>'.repeat(200) + 'after');
      expect(deep).toContain('bottom');
      expect(deep.endsWith('after')).toBe(true);
      const tables = deep.match(/<table>/g)?.length ?? 0;
      expect(tables).toBeGreaterThan(0);
      expect(tables).toBeLessThanOrEqual(8);
      expect(deep.match(/<\/table>/g)?.length).toBe(tables);
      const t = Date.now();
      html('<table><tr><td>'.repeat(30_000));
      html('<table>'.repeat(20_000) + '<td>x'.repeat(10_000));
      html('<table>' + 'x<tr>'.repeat(20_000));
      expect(Date.now() - t).toBeLessThan(1500);
    });
  });
});
