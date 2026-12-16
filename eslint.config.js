import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist', '.agents/artifacts/**']),
  {
    files: ['scripts/**/*.mjs', 'tools/**/*.mjs'],
    extends: [
      js.configs.recommended,
    ],
    languageOptions: {
      globals: globals.node,
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
    },
  },
  {
    files: [
      'scripts/dps/ingest.ts', 'scripts/dps/reconcile-archive.ts',
      'scripts/dps/rebuild-from-archives.ts', 'scripts/dps/sync-static.ts',
      'scripts/dps/ingestion/persist.ts', 'scripts/dps/ingestion/compact-projection.ts',
    ],
    rules: { '@typescript-eslint/no-explicit-any': 'off' },
  },
  {
    // Design-system guard: class strings must use the token scales from
    // src/styles/base.css through their Tailwind names (the @theme block in src/index.css).
    files: ['src/**/*.tsx', 'scripts/seo-prerender.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...designSystemClassRules()],
    },
  },
  {
    // Data order guard: published artifacts, state, and hashes must not depend
    // on ICU collation (localeCompare, Intl.Collator) or the process locale.
    // Views may sort for display.
    files: ['src/lib/**/*.{ts,mts,mjs,js}', 'src/domains/**/*.{ts,mts,mjs,js}', 'scripts/**/*.{ts,mts,mjs,js}', 'tools/**/*.{ts,mts,mjs,js}'],
    // Declaration files need the TypeScript parser, which this block does not set.
    ignores: ['**/*.d.mts'],
    rules: {
      'no-restricted-properties': ['error', {
        property: 'localeCompare',
        message: 'Use compareCodeUnits from src/shared/codeUnitOrder.mjs for locale-independent order.',
      }, {
        object: 'Intl',
        property: 'Collator',
        message: 'Use compareCodeUnits from src/shared/codeUnitOrder.mjs for locale-independent order.',
      }],
    },
  },
  {
    // tools/dev/run-tests.mjs runs these files with node:test, where vitest crashes on import.
    files: ['**/*.{ts,tsx,mjs}'],
    ignores: ['tests/dps/**', 'tools/dps/**'],
    rules: {
      'no-restricted-imports': ['error', {
        paths: [{ name: 'vitest', message: 'Use node:test and node:assert/strict. Only tests/dps/ and tools/dps/ run under vitest.' }],
        patterns: [{ group: ['vitest/*'], message: 'Only tests/dps/ and tools/dps/ run under vitest.' }],
      }],
    },
  },
  {
    files: ['src/components/ui/**/*.{ts,tsx}'],
    rules: {
      'react-refresh/only-export-components': 'off',
      'react-hooks/set-state-in-effect': 'off',
      'react-hooks/purity': 'off',
    },
  },
])

function designSystemClassRules() {
  const patterns = [
    [String.raw`\btext-\[[0-9.]+(px|rem|em)\]`, 'Use a type-scale class (text-2xs, text-caption, text-xs to text-3xl, text-display), not an arbitrary font size.'],
    [String.raw`\b(rounded(-[a-z]{1,2})?-\[var\(--r-[0-9]\)\]|text-\[length:var\(--t-[0-9]\)\]|(bg|text|border(-[a-z])?|fill|stroke|divide|ring|outline)-\[var\(--(bg|background|ground|raised|line|border|text|foreground|muted|surface)\)\])`, 'Use the mapped Tailwind name (rounded-md, text-sm, bg-ground for --bg or --ground, bg-surface for --surface, bg-raised for --raised, border-line for --line, text-text for --text, text-muted for --muted).'],
    [String.raw`\b(p[xytrbl]?|m[xytrbl]?|gap(-[xy])?)-\[[0-9.]+(px|rem|em)(_[0-9.]+(px|rem|em))*\]`, 'Use a spacing step on the 4px grid, not an arbitrary px, rem, or em value.'],
    [String.raw`\btracking-\[[0-9.]+em\]`, 'Use a Tailwind tracking step (tracking-tight, tracking-normal, tracking-wide, tracking-wider), not an arbitrary em value.'],
    [String.raw`oklch\(`, 'Use a colour token from base.css, not a raw oklch() value.'],
  ]
  return patterns.flatMap(([pattern, message]) => [
    { selector: `Literal[value=/${pattern}/]`, message },
    { selector: `TemplateElement[value.raw=/${pattern}/]`, message },
  ])
}
