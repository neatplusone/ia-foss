import { describe, expect, it } from 'vitest';
import {
  cleanDescriptionHtml as clean,
  cleanHtmlForEditor,
  descriptionEditorHtml,
  editorHtmlToStored,
  plainTextOf,
} from './description-clean';
import { BLOCK, INLINE, TABLE, VOID } from './description-html';

/** Every tag in a piece of cleaned HTML, without its attributes. */
const tagsIn = (html: string) => [...html.matchAll(/<\/?([a-z0-9]+)/g)].map((m) => m[1]!);

describe('what the description editor stores', () => {
  it('keeps the formatting the item page shows, and only that', () => {
    const ok =
      '<b>b</b><strong>s</strong><i>i</i><em>e</em><u>u</u><s>s</s><sub>1</sub><sup>2</sup><code>c</code>' +
      '<big>B</big><small>s</small><a href="https://example.org/?a=1&amp;b=2">link</a>' +
      '<p>p</p><div>d</div><ul><li>a</li><li>b</li></ul><ol><li>1</li></ol><blockquote>q</blockquote><pre>x\n y</pre>' +
      '<h2>h</h2><dl><dt>t</dt><dd>d</dd></dl>one<br />two<hr />';
    expect(clean(ok)).toBe(ok);
  });

  it('never writes a tag that the item page would not show', () => {
    const everything =
      '<table><tr><td>cell</td></tr></table><font size="7" color="red">f</font><span style="font-weight:bold">x</span>' +
      '<center>c</center><section><h1>t</h1></section><video src="x"></video><button>go</button><marquee>m</marquee>';
    for (const tag of tagsIn(clean(everything))) {
      expect(INLINE.has(tag) || BLOCK.has(tag) || VOID.has(tag) || TABLE.has(tag), tag).toBe(true);
    }
    expect(clean(everything)).not.toMatch(/font|span|style|color|button/);
    expect(clean('<span class="x" id="y" data-z="1">plain</span> <b class="q" onclick="x()">bold</b>')).toBe('plain <b>bold</b>');
  });

  describe('turns what browsers write for each toolbar button into the stored form', () => {
    it('bold, italic, underline', () => {
      expect(clean('a <b>bold</b> <i>it</i> <u>un</u>')).toBe('a <b>bold</b> <i>it</i> <u>un</u>');
      expect(clean('<span style="font-weight: bold;">x</span>')).toBe('<b>x</b>');
      expect(clean('<span style="font-weight:700">x</span>')).toBe('<b>x</b>');
      expect(clean('<span style="font-style: italic;">x</span>')).toBe('<i>x</i>');
      expect(clean('<span style="text-decoration-line: underline;">x</span>')).toBe('<u>x</u>');
      expect(clean('<span style="text-decoration: underline line-through">x</span>')).toBe('<u><s>x</s></u>');
      expect(clean("<span style='font-weight:bold;font-style:italic'>x</span>")).toBe('<b><i>x</i></b>');
      expect(clean('<strike>x</strike>')).toBe('<s>x</s>');
      // some editors wrap a whole paste in a "bold" that is not bold
      expect(clean('<b style="font-weight:normal;" id="docs-internal-guid-1"><span>x</span></b>')).toBe('x');
    });
    it('numbered and bulleted lists', () => {
      expect(clean('<ol><li>one</li><li>two</li></ol>')).toBe('<ol><li>one</li><li>two</li></ol>');
      expect(clean('<ul><li>one<br></li><li><span style="font-weight:bold">two</span></li></ul>')).toBe('<ul><li>one</li><li><b>two</b></li></ul>');
      expect(clean('<ul><li>one<li>two</ul>')).toBe('<ul><li>one</li><li>two</li></ul>');
      expect(clean('<ul><li>a<ul><li>inner</li></ul></li><li>b</li></ul>')).toBe('<ul><li>a<ul><li>inner</li></ul></li><li>b</li></ul>');
    });
    it('links: only web and mail addresses, no other attribute', () => {
      expect(clean('<a href="https://example.org/a b" target="_blank" rel="x" onclick="evil()" style="color:red">site</a>')).toBe(
        '<a href="https://example.org/ab">site</a>',
      );
      expect(clean('<a href=mailto:someone@example.org>mail</a>')).toBe('<a href="mailto:someone@example.org">mail</a>');
      expect(clean('<a href="/details/x">relative</a> <a>none</a> <a href="ftp://x/">ftp</a>')).toBe('relative none ftp');
      expect(clean('<a href="https://example.org/?q=&quot;&lt;b&gt;">q</a>')).toBe('<a href="https://example.org/?q=&quot;&lt;b&gt;">q</a>');
      // an address that is cut short by a `>` is no address
      expect(clean('<a href=\'https://example.org/"><script>x</script>\'>q</a>')).toBe("'&gt;q");
      // "remove link" leaves the text
      expect(clean('before link after')).toBe('before link after');
    });
    it('smaller and larger text', () => {
      expect(clean('<font size="4">x</font>')).toBe('<big>x</big>');
      expect(clean('<font size="6">x</font>')).toBe('<big><big><big>x</big></big></big>');
      expect(clean('<font size="2">x</font>')).toBe('<small>x</small>');
      expect(clean('<font size="1">x</font>')).toBe('<small><small>x</small></small>');
      expect(clean('<font size="3" color="#ff0000" face="Arial">x</font>')).toBe('x');
      expect(clean('<font size="+1">x</font> <font size=-1>y</font>')).toBe('<big>x</big> <small>y</small>');
      expect(clean('<span style="font-size: x-large;">x</span>')).toBe('<big><big>x</big></big>');
      expect(clean('<span style="font-size: smaller;">x</span><span style="font-size:13px">y</span>')).toBe('<small>x</small>y');
      // a fixed size inside another size is written as the steps between them
      expect(clean('<font size="5">a<font size="4">b</font></font>')).toBe('<big><big>a<small>b</small></big></big>');
      expect(clean('<big><font size="4">same</font></big>')).toBe('<big>same</big>');
    });
    it('caps how deep text sizes go', () => {
      expect(clean('<big>'.repeat(9) + 'x' + '</big>'.repeat(9))).toBe('<big><big><big><big>x</big></big></big></big>');
      expect(clean('<small>'.repeat(9) + 'x' + '</small>'.repeat(9))).toBe('<small><small>x</small></small>');
      expect(clean('<font size="9">x</font>')).toBe('<big><big><big><big>x</big></big></big></big>');
    });
    it('clear formatting leaves text; the noise browsers leave behind is dropped', () => {
      expect(clean('<b></b><i></i><span></span>text<u></u>')).toBe('text');
      expect(clean('<div>one</div><div></div><div>  </div><div>two</div>')).toBe('<div>one</div><div>two</div>');
      expect(clean('<div><div>one</div></div>')).toBe('<div>one</div>');
      expect(clean('<div>one<br></div>')).toBe('<div>one</div>');
      expect(clean('<b><br></b>')).toBe('');
    });
    it('keeps the empty lines a person typed, except at either end', () => {
      expect(clean('one<div><br></div><div>two</div>')).toBe('one<div><br /></div><div>two</div>');
      expect(clean('<div><br></div><div>one</div><div><br></div><div><br></div>')).toBe('<div>one</div>');
      expect(clean('<div>one<br><br></div>')).toBe('<div>one<br /><br /></div>');
    });
    it('an emptied editor stores nothing', () => {
      for (const empty of ['', '<br>', '<div><br></div>', '<p></p>', '<div> </div>\n', '<b></b>', '<br><br>']) {
        expect(clean(empty), empty).toBe('');
      }
      expect(clean('<hr>')).toBe('<hr />');
    });
  });

  it('never lets anything run or load', () => {
    const out = clean(
      '<script>alert(1)</script><img src=x onerror=alert(2)><iframe src="https://evil.invalid"></iframe>' +
        '<a href="javascript:alert(3)">c1</a><a href=" JaVa\nScript:alert(4)">c2</a><a href="data:text/html,x">c3</a>' +
        '<a href="java&#x73;cript:alert(5)">c4</a><a href="vbscript:x">c5</a>' +
        '<style>p{color:red}</style><svg><script>x</script><a xlink:href="javascript:1">s</a></svg><math><mi>m</mi></math>' +
        '<form action="/x"><input name=a value=b><button>go</button></form><b onmouseover="x()" style="position:fixed">ok</b>' +
        '<div style="background:url(javascript:1)" class="c" id="i">d</div><object data="x"></object><embed src="x">' +
        '<link rel="stylesheet" href="x"><meta http-equiv="refresh" content="0;url=x"><base href="https://evil.invalid/">' +
        '<video src=x onloadstart=alert(6)></video><textarea><b>raw</b></textarea>',
    );
    expect(out).toBe('c1c2c3c4c5go<b>ok</b><div>d</div>');
    expect(out).not.toMatch(/script|onerror|javascript|iframe|style|<img|<form|<input|onmouseover|svg|alert|evil/i);
  });

  it('leaves no way to smuggle a tag past it', () => {
    // every one of these is markup to a browser but not to a simple tag pattern
    for (const sly of [
      '<img src="<" onerror=alert(1)>',
      '<img src=x onerror=alert(1)//',
      '<scr<script>ipt>alert(1)</scr</script>ipt>',
      '<<b>script>alert(1)<</b>/script>',
      '<a href="https://example.org/" onclick="a>b" onmouseover=alert(1)>x</a>',
      '<b title="><img src=x onerror=alert(1)>">x</b>',
      '<!--><img src=x onerror=alert(1)>-->',
      '<![CDATA[<img src=x onerror=alert(1)>]]>',
      '<?xml version="1.0"?><img src=x onerror=alert(1)>',
      '<svg/onload=alert(1)>',
      '<p <img src=x onerror=alert(1)>>',
      '</p ><img\nsrc=x\nonerror=alert(1)\n>',
      '<a href="https://example.org/"<img src=x onerror=alert(1)>>x</a>',
    ]) {
      for (const out of [clean(sly), cleanHtmlForEditor(sly), descriptionEditorHtml(sly)]) {
        // Only rebuilt tags may be left: a known name, and no attribute but a quoted link address.
        const tags = out.match(/<[^>]*>?/g) ?? [];
        for (const t of tags) {
          expect(t, `${sly} → ${out}`).toMatch(/^<\/?(?:[a-z][a-z0-9]*)(?: \/)?>$|^<a href="https?:[^"<>]*">$|^<font size="[1-7]">$/);
        }
        expect(tagsIn(out).filter((t) => !INLINE.has(t) && !BLOCK.has(t) && !VOID.has(t) && t !== 'font'), out).toEqual([]);
      }
    }
    expect(clean('<img src="<" onerror=alert(1)>')).toBe('&lt;img src="&lt;" onerror=alert(1)&gt;');
  });

  it('copes with nested and broken markup', () => {
    expect(clean('<b><i>x</b>y</i></p></div>')).toBe('<b><i>x</i></b>y');
    expect(clean('<p>one<p>two<div>three</div>')).toBe('<p>one</p><p>two</p><div>three</div>');
    expect(clean('<ul><li>a<b>bold<li>next</ul>after')).toBe('<ul><li>a<b>bold</b></li><li>next</li></ul>after');
    expect(clean('<div>'.repeat(500) + 'deep' + '</div>'.repeat(500))).toContain('deep');
    expect(clean('<b>'.repeat(500) + 'deep').includes('deep')).toBe(true);
    expect(clean('text with <unknown-tag attr=1>inside</unknown-tag> kept')).toBe('text with inside kept');
    expect(clean('a<!-- hidden -->b<!-- never closed <b>x</b>')).toBe('ab');
    expect(clean('1 < 2 <b>and</b> 3 > 2 &amp; R&D &copy; &#169; &bogus;')).toBe('1 &lt; 2 <b>and</b> 3 &gt; 2 &amp; R&amp;D &copy; &#169; &bogus;');
    expect(() => clean('<' + 'a'.repeat(200_000))).not.toThrow();
  });

  it('stays fast on input built to make it slow', () => {
    const t = Date.now();
    for (const hostile of [
      '<!--'.repeat(25_000),
      '<a '.repeat(33_000),
      '<a href="'.repeat(11_000),
      '<span style="text-decoration:'.repeat(4_000),
      '<span style="' + 'text-decoration:'.repeat(6_000) + '">x</span>',
      '<font size=' + ' '.repeat(90_000) + '>',
      '<b>'.repeat(30_000),
      '</b>'.repeat(25_000),
      '<div><br></div>'.repeat(6_000),
      '<li>'.repeat(25_000),
      '<p>'.repeat(30_000),
      '&'.repeat(100_000) + '<b>',
      '<'.repeat(100_000),
      '<a href="https://example.org/">x</a>'.repeat(3_000),
      '<x '.repeat(400_000),
    ]) {
      clean(hostile);
      cleanHtmlForEditor(hostile);
      descriptionEditorHtml(hostile);
    }
    expect(Date.now() - t).toBeLessThan(3000);
  });

  it('is capped in size and in the amount of markup', () => {
    expect(clean('<b>x</b>' + 'y'.repeat(300_000)).length).toBeLessThanOrEqual(100_000);
    expect(clean('z'.repeat(300_000)).length).toBe(100_000);
    // far more tags than a description needs: the rest keeps its text, not its tags
    const many = clean('<b>w</b> '.repeat(6_000));
    expect((many.match(/<b>/g) ?? []).length).toBe(4_000);
    expect((many.match(/w/g) ?? []).length).toBe(6_000);
    expect(clean('<br>'.repeat(10_000) + 'end').length).toBeLessThan(4_100 * 6);
  });

  it('leaves a plain description exactly as it was typed', () => {
    for (const plain of ['one\ntwo\n\nthree', 'Tom & Jerry, 1 < 2 > 0', '  spaced  out  ', 'a "quoted" line\r\nwindows', 'ąčęėįšųūž — „quotes“', '']) {
      expect(clean(plain), plain).toBe(plain);
    }
  });

  it('leaves archive.org’s own descriptions as they are', () => {
    for (const stored of [
      'XYZ 500 dienų<br />https://youtu.be/aB3dE5fG7hJ<br />',
      'text<br />text<br />',
      '<div>First line</div><div><br /></div><div>Second <b>line</b></div>',
      '<div>A <a href="https://archive.org/details/x">link</a> and a list:</div><ul><li>one</li><li>two</li></ul>',
      '<p>Paragraph one.</p><p>Paragraph <i>two</i>.</p>',
      'line one\n<br />\nline two',
    ]) {
      expect(clean(stored), stored).toBe(stored);
    }
    expect(clean('a<br>b<BR/>c<br >d')).toBe('a<br />b<br />c<br />d');
  });

  it('gives the same result when cleaned twice', () => {
    for (const x of [
      'plain\ntext & more',
      'text<br />text<br />',
      '<div>one</div><div><br></div><div><div>two<br></div></div>',
      '<span style="font-weight:bold;font-size:x-large">x</span><font size="1">y</font>',
      '<big>'.repeat(9) + 'x',
      '<p>one<p>two<ul><li>a<li>b',
      '<a href="https://example.org/?a=1&b=2&amp;c=3&amp;amp;d">x</a>',
      '<img src="<" onerror=alert(1)>',
      '1 < 2 <b>&</b> &lt;script&gt;alert(1)&lt;/script&gt; &amp;lt;',
      '<unknown>only text\nleft</unknown>',
      '<b>w</b> '.repeat(6_000),
      '<script>x</script><b onclick=1>ok</b><!-- c --><?php x ?><!DOCTYPE html>',
      '  <div> <br> </div> text <div><br></div>  ',
      '<b><i>x</b>y</i>',
      '<table><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table>',
    ]) {
      const once = clean(x);
      expect(clean(once), x).toBe(once);
    }
  });
});

describe('a table in a description', () => {
  const credits = '<table><tbody><tr><td>Programming</td><td>Brett Innes</td></tr><tr><td>Cat Models</td><td>Psionic</td></tr></tbody></table>';
  it('is stored as a table, written out in full', () => {
    expect(clean(credits)).toBe(credits);
    expect(clean('<table>\n <tr>\n  <td>Programming</td>\n  <td>Brett Innes</td>\n </tr>\n <tr><td>Cat Models<td>Psionic\n</table>')).toBe(
      credits.replace('Psionic', 'Psionic\n'),
    );
    expect(clean('<table><caption>Credits</caption><thead><tr><th>Job</th><th>Who</th></tr></thead><tbody><tr><td>a</td><td></td></tr></tbody></table>')).toBe(
      '<table><caption>Credits</caption><thead><tr><th>Job</th><th>Who</th></tr></thead><tbody><tr><td>a</td><td></td></tr></tbody></table>',
    );
    expect(cleanHtmlForEditor(credits)).toBe(credits);
  });
  it('keeps how far a cell spans and no other attribute', () => {
    expect(
      clean(
        '<table class="x" style="position:fixed" border="1" onclick="x()" background="https://evil.invalid/x.png"><tr style="x">' +
          '<td colspan="2" rowspan=\'3\' style="color:red" class="c" onmouseover="x()" width="9999" id="i">a</td>' +
          '<th COLSPAN=4 scope="col">b</th><td colspan="0">c</td><td colspan="-2">d</td><td colspan="99999">e</td>' +
          '<td colspan="2&quot; onclick=&quot;x()">f</td><td rowspan="1">g</td></tr></table>',
      ),
    ).toBe(
      '<table><tbody><tr><td colspan="2" rowspan="3">a</td><th colspan="4">b</th><td>c</td><td>d</td><td>e</td><td>f</td><td>g</td></tr></tbody></table>',
    );
  });
  it('lets nothing in a cell run or load', () => {
    const out = clean(
      '<table><tr><td><script>alert(1)</script>safe<img src=x onerror=alert(2)></td>' +
        '<td onclick="alert(3)"><a href="javascript:alert(4)">link</a><a href="https://example.org/">ok</a></td>' +
        '<td><iframe src="https://evil.invalid"></iframe><style>td{}</style><form><input name=a></form></td></tr></table>',
    );
    expect(out).toBe('<table><tbody><tr><td>safe</td><td>link<a href="https://example.org/">ok</a></td><td></td></tr></tbody></table>');
    expect(out).not.toMatch(/script|onerror|onclick|javascript|iframe|style|<img|<form|<input/i);
  });
  it('puts rows, cells and loose text where a table can hold them', () => {
    expect(clean('<table><td>a<td>b<tr><th>c</table>after')).toBe('<table><tbody><tr><td>a</td><td>b</td></tr><tr><th>c</th></tr></tbody></table>after');
    expect(clean('<table>loose<tr>text<td>a</td></tr><br><b>x</b></table>')).toBe(
      '<table><tbody><tr><td>loose</td></tr><tr><td>text</td><td>a</td></tr><tr><td><b>x</b></td></tr></tbody></table>',
    );
    // never closed: everything after it stays in its last cell, and the table is still whole
    expect(clean('<p>before<table><tr><td>a<b>b')).toBe('<p>before</p><table><tbody><tr><td>a<b>b</b></td></tr></tbody></table>');
    // a closing tag does not reach out of its cell
    expect(clean('<div>x<table><tr><td>a</div></p>b</td><td>c</td></tr></table>y</div>')).toBe(
      '<div>x<table><tbody><tr><td>ab</td><td>c</td></tr></tbody></table>y</div>',
    );
    expect(clean('<td>a</td><caption>c</caption><tbody><th>b</th></tbody>')).toBe('acb');
    expect(clean('<tr><td>one</td></tr><tr><td>two</td></tr>')).toBe('<div>one</div><div>two</div>');
    expect(clean('<table></table><table><tr></tr></table>x')).toBe('x');
  });
  it('stops opening tables inside tables before they get too deep, and keeps the text', () => {
    const deep = clean('<table><tr><td>'.repeat(200) + 'bottom' + '</td></tr></table>'.repeat(200) + 'after');
    expect(deep).toContain('bottom');
    expect(deep.endsWith('after')).toBe(true);
    const tables = deep.match(/<table>/g)?.length ?? 0;
    expect(tables).toBeGreaterThan(0);
    expect(tables).toBeLessThanOrEqual(8);
    expect(deep.match(/<\/table>/g)?.length).toBe(tables);
    const t = Date.now();
    clean('<table><tr><td>'.repeat(30_000));
    clean('<table>'.repeat(20_000) + '<td>x'.repeat(10_000));
    expect(Date.now() - t).toBeLessThan(1500);
  });
  it('gives the same result when cleaned twice', () => {
    for (const x of [
      credits,
      '<table><td>a<td>b<tr><th colspan=2>c</table>after',
      '<table>loose<tr>text<td>a</td></tr><br><b>x</b></table>',
      '<table><tr><td>'.repeat(200) + 'bottom',
      '<table><tr><td>a</td><td>b</td></tr>'.repeat(3_000),
      '<table>' + '<tr><td><b>w</b></td><td></td></tr>'.repeat(2_000) + '</table>',
      '<table>' + 'x<tr>'.repeat(3_000),
      '<p>p<table><caption>c<p>q</caption><tr><td><ul><li>a<table><tr><td><li>b</table><li>c</ul>',
      '<big><table><tr><td><small>s</small><td>t</table></big>',
    ]) {
      const once = clean(x);
      expect(clean(once), x.slice(0, 60)).toBe(once);
      expect(cleanHtmlForEditor(cleanHtmlForEditor(x)), x.slice(0, 60)).toBe(cleanHtmlForEditor(x));
    }
  });
});

describe('the editing area', () => {
  it('shows a plain description line by line, and nothing in it as markup', () => {
    expect(descriptionEditorHtml('one\ntwo & <3 >\r\nfour')).toBe('one<br>two &amp; &lt;3 &gt;<br>four');
    expect(descriptionEditorHtml('x &amp; y &lt;b&gt;')).toBe('x &amp; y &lt;b&gt;');
    expect(descriptionEditorHtml('<img src="<" onerror=alert(1)>')).toBe('&lt;img src=&quot;&lt;&quot; onerror=alert(1)&gt;');
    expect(descriptionEditorHtml('')).toBe('');
  });
  it('shows stored HTML formatted, with text sizes the way the browser writes them', () => {
    expect(descriptionEditorHtml('text<br />text<br />')).toBe('text<br>text<br>');
    expect(descriptionEditorHtml('<big><big>x</big></big> <small>y</small> <b>z</b>')).toBe('<font size="4"><font size="5">x</font></font> <font size="2">y</font> <b>z</b>');
    expect(descriptionEditorHtml('<script>x</script><div onclick="x()">d</div>')).toBe('<div>d</div>');
  });
  it('gives back what was stored when the area is read without a change', () => {
    for (const stored of [
      'text<br />text<br />',
      '<div>First</div><div><br /></div><div>Second <b>line</b></div>',
      '<big><big>x</big></big> <small><small>y</small></small>',
      '<ul><li>one</li><li><a href="https://example.org/?a=1&amp;b=2">two</a></li></ul>',
    ]) {
      expect(editorHtmlToStored(descriptionEditorHtml(stored), false), stored).toBe(stored);
    }
    for (const plain of ['one\ntwo\n\nthree', 'Tom & Jerry, 1 < 2 > 0', 'a "quoted" line']) {
      expect(editorHtmlToStored(descriptionEditorHtml(plain), true), plain).toBe(plain);
    }
  });
  it('cleans what is pasted', () => {
    expect(
      cleanHtmlForEditor(
        '<html><head><meta charset="utf-8"><style>p{}</style></head><body><!--StartFragment--><p class="MsoNormal" style="margin:0">Hello <span style="font-weight:700">world</span><o:p></o:p></p><img src="https://example.org/x.png"><!--EndFragment--></body></html>',
      ),
    ).toBe('<p>Hello <b>world</b></p>');
    expect(cleanHtmlForEditor('1 < 2 & <unknown>more</unknown>')).toBe('1 &lt; 2 &amp; more');
  });
});

describe('a description that is only lines of text', () => {
  it('stays plain text', () => {
    expect(editorHtmlToStored('one<div>two</div><div><br></div><div>three</div>', true)).toBe('one\ntwo\n\nthree');
    expect(editorHtmlToStored('one<br>two<br>', true)).toBe('one\ntwo');
    expect(editorHtmlToStored('Tom &amp; Jerry, 1 &lt; 2&nbsp; x', true)).toBe('Tom & Jerry, 1 < 2  x');
    expect(editorHtmlToStored('<div>one</div><br><div>two</div>', true)).toBe('one\n\ntwo');
    expect(editorHtmlToStored('', true)).toBe('');
  });
  it('becomes HTML as soon as it needs to be', () => {
    expect(editorHtmlToStored('one <b>two</b>', true)).toBe('one <b>two</b>');
    expect(editorHtmlToStored('<ul><li>a</li></ul>', true)).toBe('<ul><li>a</li></ul>');
    // typed text that would read as markup or as an entity is kept escaped
    expect(editorHtmlToStored('use &lt;b&gt; for bold', true)).toBe('use &lt;b&gt; for bold');
    expect(editorHtmlToStored('write &amp;amp; for &amp;', true)).toBe('write &amp;amp; for &amp;');
    expect(plainTextOf('<div><div>x</div></div>')).toBeNull();
  });
  it('is not forced on a description that was HTML', () => {
    expect(editorHtmlToStored('one<br>two', false)).toBe('one<br />two');
  });
});

describe('a description that grows when cleaned', () => {
  it('is the same after a second cleaning, however many signs had to be written out', () => {
    for (const text of ['&'.repeat(30_000), 'a & b '.repeat(15_000), '&amp;&'.repeat(12_000)]) {
      for (const html of [`<table><td>${text}</td></table>`, `<p>${text}</p>`, `<b>x</b>${text}`]) {
        const once = clean(html);
        expect(once.length).toBeLessThanOrEqual(100_000);
        expect(once.length).toBeGreaterThan(50_000);
        expect(clean(once)).toBe(once);
        const edited = cleanHtmlForEditor(html);
        expect(cleanHtmlForEditor(edited)).toBe(edited);
      }
    }
  });
});
