import { describe, expect, it } from 'vitest';
import {
  DESCRIPTION_SUMMARY_LENGTH,
  descriptionSummary,
  htmlToPlainText,
  truncateAtWord,
} from './plain-text.js';

describe('htmlToPlainText', () => {
  it('removes tags and keeps the words apart', () => {
    expect(htmlToPlainText('<p>First line</p><p>Second <b>bold</b> line<br/>third</p>')).toBe(
      'First line Second bold line third',
    );
  });

  it('removes tags with attributes, including links', () => {
    expect(htmlToPlainText('See <a href="https://example.org/?a=1&amp;b=2" onclick="x()">this page</a>.')).toBe(
      'See this page .',
    );
  });

  it('decodes entities once', () => {
    expect(htmlToPlainText('Tom &amp; Jerry &quot;live&quot; &#39;92 &#x2014; caf&#233;&nbsp;bar')).toBe(
      'Tom & Jerry "live" \'92 \u2014 caf\u00e9 bar',
    );
    // Written-out markup stays as the characters the author typed; it is not decoded twice.
    expect(htmlToPlainText('use &lt;b&gt; for bold, &amp;amp; for an ampersand')).toBe(
      'use <b> for bold, &amp; for an ampersand',
    );
  });

  it('leaves unknown entities and bare ampersands alone', () => {
    expect(htmlToPlainText('R&D &bogus; &#0; done')).toBe('R&D &bogus; done');
  });

  it('drops script and style blocks with their content, and comments', () => {
    expect(
      htmlToPlainText(
        'Before<script type="text/javascript">alert("x"); var a = "<b>";</script> middle' +
          '<STYLE>p { color: red }</STYLE><!-- hidden --> after',
      ),
    ).toBe('Before middle after');
  });

  it('drops everything after a script block that never closes', () => {
    expect(htmlToPlainText('Shown <script>alert(1)')).toBe('Shown');
  });

  it('drops a tag that never closes', () => {
    expect(htmlToPlainText('Shown <img src="x" onerror="alert(1)"')).toBe('Shown');
  });

  it('keeps a less-than sign that is not a tag', () => {
    expect(htmlToPlainText('3 < 4 and 5 > 2')).toBe('3 < 4 and 5 > 2');
  });

  it('collapses line breaks, tabs and runs of spaces', () => {
    expect(htmlToPlainText('  one\r\n\r\n two\t\tthree \u00a0 four  ')).toBe('one two three four');
  });

  it('gives an empty string for markup with no words', () => {
    expect(htmlToPlainText('<div><br></div> &nbsp; ')).toBe('');
  });
});

describe('truncateAtWord', () => {
  it('leaves short text as it is', () => {
    expect(truncateAtWord('short text')).toBe('short text');
  });

  it('cuts very long text at a word boundary and adds an ellipsis', () => {
    const long = Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ');
    const out = truncateAtWord(long);
    expect(out.endsWith('\u2026')).toBe(true);
    expect(Array.from(out).length).toBeLessThanOrEqual(DESCRIPTION_SUMMARY_LENGTH + 1);
    expect(Array.from(out).length).toBeGreaterThan(DESCRIPTION_SUMMARY_LENGTH - 20);
    // The kept part is whole words from the start.
    const kept = out.slice(0, -1);
    expect(long.startsWith(`${kept} `)).toBe(true);
  });

  it('does not leave punctuation before the ellipsis', () => {
    expect(truncateAtWord('alpha beta, gamma delta', 12)).toBe('alpha beta\u2026');
  });

  it('cuts one very long word where it stands', () => {
    const out = truncateAtWord('x'.repeat(1000));
    expect(out).toBe(`${'x'.repeat(DESCRIPTION_SUMMARY_LENGTH)}\u2026`);
  });

  it('does not split a character made of two code units', () => {
    const out = truncateAtWord('\u{1F600}'.repeat(400), 10);
    expect(out).toBe(`${'\u{1F600}'.repeat(10)}\u2026`);
  });
});

describe('descriptionSummary', () => {
  it('uses the first description value that has words', () => {
    expect(descriptionSummary(['<p> </p>', '<p>The <i>second</i> one</p>', 'third'])).toBe('The second one');
  });

  it('is undefined when there is no description', () => {
    expect(descriptionSummary(undefined)).toBeUndefined();
    expect(descriptionSummary([])).toBeUndefined();
    expect(descriptionSummary(['<br>'])).toBeUndefined();
  });

  it('never returns markup, even for a very long description', () => {
    const html = `<div class="d">${'<p>Some <b>words</b> &amp; more.</p>\n'.repeat(5000)}</div><script>x()</script>`;
    const out = descriptionSummary([html])!;
    expect(out).not.toMatch(/<\/?[a-z]/i);
    expect(out.startsWith('Some words & more. Some words')).toBe(true);
    expect(Array.from(out).length).toBeLessThanOrEqual(DESCRIPTION_SUMMARY_LENGTH + 1);
  });
});
