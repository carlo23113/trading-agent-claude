import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import vue from 'eslint-plugin-vue';
import globals from 'globals';
import ts from 'typescript-eslint';

export default ts.config(
  {
    ignores: [
      '**/dist/**',
      '**/.nuxt/**',
      '**/.output/**',
      '**/.venv/**',
      '**/generated/**',
      'playwright-report/**',
      'test-results/**',
    ],
  },
  js.configs.recommended,
  ...ts.configs.strict,
  ...vue.configs['flat/recommended'],
  { languageOptions: { globals: globals.node } },
  {
    files: ['**/*.vue'],
    languageOptions: { parserOptions: { parser: ts.parser } },
  },
  {
    rules: {
      // Contract rules guarantee these are present for the operation being handled.
      '@typescript-eslint/no-non-null-assertion': 'off',
      // Nest modules are classes with only static or decorator content.
      '@typescript-eslint/no-extraneous-class': 'off',
    },
  },
  {
    // TypeScript resolves these, including Nuxt auto-imports.
    files: ['**/*.ts', '**/*.vue'],
    rules: { 'no-undef': 'off' },
  },
  {
    files: ['apps/web/app/{pages,layouts}/**'],
    rules: { 'vue/multi-word-component-names': 'off' },
  },
  {
    // The domain stays pure: no framework, storage or network imports.
    files: ['packages/trading-domain/src/**', 'packages/contracts/src/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: ['@nestjs/*', '@prisma/*', 'ioredis', 'pg', 'node:*', '@xau/config'] },
      ],
      'no-restricted-globals': ['error', 'fetch', 'process'],
    },
  },
  prettier,
);
