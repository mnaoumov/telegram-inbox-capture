import { ESLint } from 'eslint';
import { join } from 'node:path';
import {
  describe,
  expect,
  it
} from 'vitest';

import { configs } from './eslint-config.ts';

/*
 * `perfectionist/sort-classes` and `unicorn/consistent-class-member-order` want different member orders, so a class
 * with public and private methods could pass at most one of them, and `lint:fix` undid any hand order the other wanted.
 * The configuration keeps the perfectionist order and turns the unicorn rule off; this pins both halves.
 */
const REPOSITORY_ROOT = join(import.meta.dirname, '..');

const CLASS_WITH_PUBLIC_AND_PRIVATE_METHODS = `export class Counter {
  private count = 0;

  private bump(): void {
    this.count++;
  }

  public increment(): number {
    this.bump();
    return this.count;
  }
}
`;

// Loading the whole ESLint configuration takes seconds on a machine busy with bulk work.
describe('ESLint configuration on class member order', { timeout: 60_000 }, () => {
  it('should leave nothing to report after lint:fix on a class with public and private methods', async () => {
    const result = await lintClass(configs);
    expect(result.messages).toEqual([]);
    // The fix moves the public method above the private one, which is the order unicorn rejects.
    const output = result.output ?? CLASS_WITH_PUBLIC_AND_PRIVATE_METHODS;
    expect(output.indexOf('public increment')).toBeLessThan(output.indexOf('private bump'));
  });

  it('should need unicorn/consistent-class-member-order off, because the perfectionist order breaks it', async () => {
    const result = await lintClass([...configs, { files: ['**/*.ts'], rules: { 'unicorn/consistent-class-member-order': 'error' } }]);
    expect(result.messages.map((message) => message.ruleId)).toContain('unicorn/consistent-class-member-order');
  });
});

async function lintClass(overrideConfig: typeof configs): Promise<ESLint.LintResult> {
  const eslint = new ESLint({
    cwd: REPOSITORY_ROOT,
    fix: true,
    overrideConfig,
    overrideConfigFile: true,
    ruleFilter: ({ ruleId }): boolean => ruleId.startsWith('perfectionist/') || ruleId.startsWith('unicorn/')
  });
  // A path the project service knows, so the type-aware parser accepts the text; the file itself is never read.
  const [result] = await eslint.lintText(CLASS_WITH_PUBLIC_AND_PRIVATE_METHODS, { filePath: join(REPOSITORY_ROOT, 'scripts/lint.ts') });
  if (!result) {
    throw new Error('ESLint returned no result.');
  }
  return result;
}
