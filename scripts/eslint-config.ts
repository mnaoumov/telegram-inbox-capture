/**
 * @file
 *
 * The ESLint configuration of this repository: the shared one from `@mnaoumov/typescript-dev-toolkit`, plus the
 * JSDoc / TSDoc rules for the sources and the few settings this Node.js service holds on its own.
 */

import type { Linter } from 'eslint';

import {
  defineEslintConfigs,
  EslintConfigContext
} from '@mnaoumov/typescript-dev-toolkit/linters/eslint-config';
// eslint-disable-next-line import-x/no-rename-default, import-x/no-named-as-default -- The default export name `index` is too confusing.
import jsdoc from 'eslint-plugin-jsdoc';
import eslintPluginTsdoc from 'eslint-plugin-tsdoc';
import { defineConfig } from 'eslint/config';

function getJsdocsConfigs(context: EslintConfigContext): Linter.Config[] {
  return defineConfig([
    {
      ...jsdoc.configs['flat/recommended-typescript-error'],
      files: context.sourceFiles,
      ignores: context.testFiles
    },
    {
      files: context.sourceFiles,
      ignores: context.testFiles,
      plugins: {
        jsdoc
      },
      rules: {
        'jsdoc/check-tag-names': [
          'error',
          {
            definedTags: [
              'remarks',
              'typeParam'
            ]
          }
        ],
        /*
         * Empty JSDoc blocks are never a valid substitute for real documentation, regardless of how they appear
         * (hand-written or inserted by `jsdoc/require-jsdoc`'s autofix as a placeholder). `enableFixer: false` keeps
         * the empty block in place and reports it, forcing a real description to be written instead of silently
         * deleting the placeholder and re-triggering `require-jsdoc`.
         */
        'jsdoc/no-blank-blocks': ['error', { enableFixer: false }],
        'jsdoc/require-description': 'error',
        'jsdoc/require-file-overview': 'error',
        'jsdoc/require-jsdoc': [
          'error',
          {
            contexts: [
              {
                context: 'ExportNamedDeclaration > FunctionDeclaration'
              },
              {
                context: 'ExportDefaultDeclaration > FunctionDeclaration'
              },
              {
                context: 'ExportNamedDeclaration > VariableDeclaration > VariableDeclarator > ArrowFunctionExpression'
              },
              {
                context: 'ExportDefaultDeclaration > ArrowFunctionExpression'
              },
              {
                context: 'ExportNamedDeclaration MethodDefinition:not([accessibility="private"])'
              },
              {
                context: 'ExportDefaultDeclaration MethodDefinition:not([accessibility="private"])'
              },
              {
                context: 'ExportNamedDeclaration > ClassDeclaration > ClassBody > PropertyDefinition:not([accessibility=\'private\'])'
              },
              {
                context: 'ExportDefaultDeclaration > ClassDeclaration > ClassBody > PropertyDefinition:not([accessibility=\'private\'])'
              },
              {
                context: 'ExportNamedDeclaration > ClassDeclaration > ClassBody > TSAbstractPropertyDefinition:not([accessibility=\'private\'])'
              },
              {
                context: 'ExportDefaultDeclaration > ClassDeclaration > ClassBody > TSAbstractPropertyDefinition:not([accessibility=\'private\'])'
              },
              {
                context: 'ExportNamedDeclaration > TSInterfaceDeclaration'
              },
              {
                context: 'ExportNamedDeclaration > TSTypeAliasDeclaration'
              },
              {
                context: 'ExportNamedDeclaration > TSEnumDeclaration'
              },
              {
                context: 'ExportNamedDeclaration > ClassDeclaration'
              },
              {
                context: 'ExportDefaultDeclaration > ClassDeclaration'
              }
            ],
            publicOnly: false,
            require: {
              ArrowFunctionExpression: false,
              ClassDeclaration: false,
              ClassExpression: false,
              FunctionDeclaration: false,
              MethodDefinition: false
            }
          }
        ],
        'jsdoc/require-throws-type': 'off',
        'jsdoc/tag-lines': [
          'error',
          'any',
          {
            startLines: 1
          }
        ]
      },
      settings: {
        jsdoc: {
          tagNamePreference: {
            template: 'typeParam'
          }
        }
      }
    }
  ]);
}

/*
 * The shared configuration turns these off because its own floor is ES2022, where the built-ins they ask for do not
 * exist. This project compiles on `lib: ["ES2025"]` and runs on Node.js 23.6 or newer (`engines`), so every one of them
 * can be satisfied here, the ES2025 iterator and `Set` ones included.
 */
function getLanguageLevelConfigs(context: EslintConfigContext): Linter.Config[] {
  return defineConfig([
    {
      files: context.allFiles(),
      rules: {
        // `Array#toReversed` is ES2023.
        'unicorn/no-array-reverse': 'error',
        // `Array#toSorted` is ES2023.
        'unicorn/no-array-sort': 'error',
        // `Array.fromAsync` is ES2024.
        'unicorn/prefer-array-from-async': 'error',
        // The iterator helpers are ES2025.
        'unicorn/prefer-iterator-helpers': 'error',
        // `Iterator#toArray` is ES2025.
        'unicorn/prefer-iterator-to-array': 'error',
        // `Promise.withResolvers` is ES2024.
        'unicorn/prefer-promise-with-resolvers': 'error',
        // `Set#union` and its siblings are ES2025.
        'unicorn/prefer-set-methods': 'error',
        // `URL.canParse` needs Node.js 18.17, below the Node.js 23.6 floor.
        'unicorn/prefer-url-can-parse': 'error'
      }
    }
  ]);
}

/*
 * This project is a Node.js service, so the browser-safe defaults of the shared configuration do not fit it. These come
 * last, so they win over the shared blocks.
 */
function getProjectConfigs(context: EslintConfigContext): Linter.Config[] {
  return defineConfig([
    {
      files: context.allFiles(),
      rules: {
        // The Bot API speaks snake_case (`message_id`, `file_path`); its field names are not ours to rename.
        'camelcase': ['error', { properties: 'never' }],
        // A Node.js service reads files, resolves paths and talks HTTP through the Node.js built-ins.
        'import-x/no-nodejs-modules': 'off'
      }
    },
    {
      // The CLI entry point: printing and exiting with a status code are its interface.
      files: ['src/cli.ts'],
      rules: {
        'no-console': 'off',
        'unicorn/no-process-exit': 'off'
      }
    }
  ]);
}

function getTsdocsConfigs(context: EslintConfigContext): Linter.Config[] {
  return defineConfig([
    {
      files: context.sourceFiles,
      ignores: context.testFiles,
      plugins: {
        tsdoc: eslintPluginTsdoc
      }
    }
  ]);
}

/**
 * The ESLint configurations of this repository.
 */
export const configs: Linter.Config[] = defineEslintConfigs({
  customConfigs(context) {
    return defineConfig([
      ...getLanguageLevelConfigs(context),
      ...getTsdocsConfigs(context),
      ...getJsdocsConfigs(context),
      ...getProjectConfigs(context)
    ]);
  }
});
