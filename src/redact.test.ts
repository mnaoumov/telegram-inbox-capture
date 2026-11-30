import {
  describe,
  expect,
  it
} from 'vitest';

import { redact } from './redact.ts';

describe('redact', () => {
  it('replaces every occurrence of the secret', () => {
    expect(redact('bot123:abc/getMe and 123:abc again', '123:abc')).toBe('bot<token>/getMe and <token> again');
  });

  it('changes nothing for an empty secret', () => {
    expect(redact('text', '')).toBe('text');
  });
});
