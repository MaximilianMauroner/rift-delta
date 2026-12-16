#!/usr/bin/env node
// Rejects raw design values that bypass the tokens in src/styles/base.css:
// px font sizes (they ignore the reader's browser font size), weights outside
// 400/600/700/800, px radii, spacing off the 4px scale, raw colours outside
// base.css, `font:` shorthands with px, @media widths off the breakpoint scale,
// and Tailwind classes that do the same in TSX and TS class strings.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const root = new URL('../..', import.meta.url).pathname
const TOKENS = 'src/styles/base.css'
const SPACING = new Set([0, 1, 2, 4, 6, 8, 12, 16, 20, 24, 28, 32, 36, 40, 48, 56, 64, 72, 80, 96])
const WEIGHTS = new Set([400, 600, 700, 800])
// The breakpoint scale (base.css, and --breakpoint-* in index.css), in em:
// `min-width: N` for N and up, `max-width: N - 0.0625` for below N.
const BREAKPOINTS = [24, 40, 48, 64, 80, 100]
const MEDIA_MIN = new Set(BREAKPOINTS.map(String))
const MEDIA_MAX = new Set(BREAKPOINTS.map((n) => String(n - 0.0625)))

const RAW_COLOUR = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/
const NAMED_COLOUR = /(?<![\w-])(?:white|black|red|green|blue|gr[ae]y|silver|yellow|orange|purple|pink)(?![\w-])/
const COLOUR_UTILITY = '(?:bg|text|border(?:-[trblxyse])?|fill|stroke|from|via|to|ring|ring-offset|outline|shadow|decoration|divide|accent|caret|placeholder)'
const ARBITRARY_COLOUR = new RegExp(`(?<![\\w-])${COLOUR_UTILITY}-\\[(?:#|(?:rgba?|hsla?|color-mix)\\()`)
const ARBITRARY_COLOUR_PROPERTY = /\[(?:color|background(?:-color)?|border(?:-[a-z]+)?-color|fill|stroke):(?:#|rgba?\(|hsla?\()/
const ARBITRARY_BREAKPOINT = /(?<![\w@-])(?:min|max)-\[[^\]\s]+\]:/

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else if (/\.(css|tsx|ts)$/.test(name) && !/\.d\.ts$/.test(name)) out.push(path)
  }
  return out
}

/** Declarations on a CSS line, as [property, value] pairs. */
function declarations(line) {
  return [...line.matchAll(/(?:^|[\s;{])(-?-?[a-z][a-z-]*)\s*:\s*([^;{}]+)/g)].map(([, prop, value]) => [prop, value])
}

const problems = []
for (const file of walk(join(root, 'src'))) {
  const lines = readFileSync(file, 'utf8').split('\n')
  const rel = relative(root, file)
  let comment = false
  lines.forEach((raw, index) => {
    const at = `${rel}:${index + 1}`
    if (file.endsWith('.css')) {
      // Drop comments so prose about colours or widths is not checked.
      let line = ''
      for (let i = 0; i < raw.length; i++) {
        if (comment) { if (raw.startsWith('*/', i)) { comment = false; i++ } continue }
        if (raw.startsWith('/*', i)) { comment = true; i++; continue }
        line += raw[i]
      }
      if (/font-size:\s*-?[0-9.]+px/.test(line)) problems.push(`${at} px font size; use a --type-* token`)
      for (const [, w] of line.matchAll(/font-weight:\s*([0-9]+)\b(?!\s+[0-9])/g)) if (!WEIGHTS.has(+w)) problems.push(`${at} font-weight ${w}; use 400, 600, 700 or 800`)
      if (/border(?:-[a-z]+)*-radius:[^;]*[0-9]px/.test(line)) problems.push(`${at} px radius; use a --r-* token`)
      for (const [, , value] of line.matchAll(/(?:^|[\s;{])((?:padding|margin)(?:-[a-z-]+)?|(?:row-|column-)?gap):\s*([^;}]+)/g)) {
        for (const [, n] of value.matchAll(/(-?[0-9.]+)px/g)) if (Math.abs(+n) <= 96 && !SPACING.has(Math.abs(+n))) problems.push(`${at} spacing ${n}px is off the 4px scale`)
      }
      if (/font-size:\s*-?[0-9.]+rem/.test(line)) problems.push(`${at} raw rem font size; use a --type-* token`)
      if (/(?:^|[\s;{])font:[^;]*[0-9]px/.test(line)) problems.push(`${at} font shorthand with px; use a --type-* token`)
      if (rel !== TOKENS) {
        for (const [prop, value] of declarations(line)) {
          if (RAW_COLOUR.test(value)) problems.push(`${at} raw colour in ${prop}; add a named token to ${TOKENS}`)
          else if (NAMED_COLOUR.test(value) && !/^(?:-webkit-)?mask(?:-image)?$/.test(prop)) problems.push(`${at} ${value.match(NAMED_COLOUR)[0]} in ${prop}; use a token (black only in mask-image)`)
        }
      }
      if (/@media/.test(line)) {
        for (const [, kind, n, unit] of line.matchAll(/\((min|max)-width:\s*([0-9.]+)([a-z]+)\)/g)) {
          const ok = unit === 'em' && (kind === 'min' ? MEDIA_MIN : MEDIA_MAX).has(n)
          if (!ok) problems.push(`${at} @media ${kind}-width ${n}${unit} is off the breakpoint scale (${BREAKPOINTS.join(', ')}em)`)
        }
        if (/width\s*[<>]=?\s*[0-9]/.test(line)) problems.push(`${at} @media range syntax; use (min-width) / (max-width) on the breakpoint scale`)
      }
    } else {
      const line = raw
      if (/\btext-\[[0-9.]+px\]/.test(line)) problems.push(`${at} arbitrary px text size`)
      if (/\brounded(?:-[a-z]{1,2})?-\[[0-9.]+px\]/.test(line)) problems.push(`${at} arbitrary px radius; use rounded-xs/sm/md/lg/xl/pill`)
      if (/style=\{\{[^}]*\b(?:fontSize|padding|margin|gap|borderRadius):\s*['"]?\d/.test(line)) problems.push(`${at} inline style bypasses the tokens`)
      if (/\bfont-medium\b/.test(line)) problems.push(`${at} font-medium does not exist in the theme`)
      if (/(?<![\w-])-?(?:p|px|py|pt|pb|pl|pr|ps|pe|m|mx|my|mt|mb|ml|mr|gap|gap-x|gap-y|space-[xy])-(?:[2-9]|\d\d)\.5\b/.test(line)) problems.push(`${at} spacing class off the 4px scale`)
      if (ARBITRARY_COLOUR.test(line) || ARBITRARY_COLOUR_PROPERTY.test(line)) problems.push(`${at} arbitrary colour class; use a theme colour, an opacity modifier (bg-raised/40) or a named token`)
      if (ARBITRARY_BREAKPOINT.test(line)) problems.push(`${at} arbitrary breakpoint variant; use xs/sm/md/lg/xl/2xl`)
      for (const [, query] of line.matchAll(/matchMedia\(\s*['"`]([^'"`]*width[^'"`]*)['"`]/g)) problems.push(`${at} inline media query "${query}"; use src/shared/breakpoints.ts`)
    }
  })
}

if (problems.length) {
  console.error(`Design tokens: ${problems.length} raw value(s)\n${problems.slice(0, 60).join('\n')}`)
  process.exit(1)
}
console.log('Design tokens passed')
