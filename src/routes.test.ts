import {
  describe,
  expect,
  it
} from 'vitest';

import {
  buildRouteAppend,
  matchPrefix,
  renderNoteTemplate
} from './routes.ts';

const NOW = new Date(2026, 10, 2, 14, 56, 20);

describe('matchPrefix', () => {
  it('matches a whole first word in any case and takes the white space after it', () => {
    expect(matchPrefix('дн слово', ['дн', 'd'])).toBe(3);
    expect(matchPrefix('Дн\n\nслово', ['дн', 'd'])).toBe(4);
    expect(matchPrefix('D word', ['дн', 'd'])).toBe(2);
    expect(matchPrefix('d', ['d'])).toBe(1);
  });

  it('does not match a longer word, a later word or an empty text', () => {
    expect(matchPrefix('днём', ['дн'])).toBe(0);
    expect(matchPrefix('do it', ['d'])).toBe(0);
    expect(matchPrefix('d: x', ['d'])).toBe(0);
    expect(matchPrefix(' d x', ['d'])).toBe(0);
    expect(matchPrefix('', ['d'])).toBe(0);
  });
});

describe('buildRouteAppend', () => {
  it('starts a missing or blank note with the header and the heading', () => {
    expect(buildRouteAppend(null, '# T\n', '## Log', 'S\n')).toBe('# T\n\n## Log\n\nS\n');
    expect(buildRouteAppend('\n', '# T\n', null, 'S\n')).toBe('# T\n\nS\n');
  });

  it('adds the heading to a note without it, and only once', () => {
    expect(buildRouteAppend('# T\n\nmine', 'H', '## Log', 'S\n')).toBe('\n\n## Log\n\nS\n');
    expect(buildRouteAppend('# T\n\n## Log\n\nS\n', 'H', '## Log', 'S2\n')).toBe('\nS2\n');
    expect(buildRouteAppend('# T\n\n## Log\n\n### Deeper\n\n', 'H', '## Log', 'S2\n')).toBe('S2\n');
    expect(buildRouteAppend('# T\r\n\r\n## Log\r\n\r\n', 'H', '## Log', 'S2\n')).toBe('S2\n');
  });

  it('repeats the heading after another section, and ignores a # line in a code block', () => {
    expect(buildRouteAppend('## Log\n\nS\n\n## Other\n\nmine\n', 'H', '## Log', 'S2\n')).toBe('\n## Log\n\nS2\n');
    expect(buildRouteAppend('## Log\n\n```\n# comment\n```\n', 'H', '## Log', 'S2\n')).toBe('\nS2\n');
  });
});

describe('renderNoteTemplate', () => {
  it('replaces the placeholders', () => {
    expect(renderNoteTemplate('# {{title}}\n\nmade {{date:YYYY}}\n\n\n', 'a $& b', NOW)).toBe('# a $& b\n\nmade 2026\n');
  });

  it('resolves the Templater tags and stops at the cursor', () => {
    const frontmatter = '---\ntitle: "<% tp.file.title %>"\nctime: <% tp.date.now(\'YYYY-MM-DD\') %>\nday: <% tp.date.now() %>\n---\n';
    const template = `${frontmatter}<%*\n// a script\n-%>\n# <%- tp.file.title -%>\n\n\n<% tp.file.cursor() %>\n\n## A prompt`;
    expect(renderNoteTemplate(template, '2026-11-02', NOW)).toBe('---\ntitle: "2026-11-02"\nctime: 2026-11-02\nday: 2026-11-02\n---\n# 2026-11-02\n');
  });

  it('keeps the line break after a script block with no trim mark, and a tag it does not know', () => {
    expect(renderNoteTemplate('a<%* x() %>\nb\n<% tp.system.prompt("q") %>\nc', 'T', NOW)).toBe('a\nb\n<% tp.system.prompt("q") %>\nc\n');
  });
});
