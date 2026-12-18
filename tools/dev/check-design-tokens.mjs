#!/usr/bin/env node
// Rejects raw design values that bypass the tokens in src/styles/base.css:
// px font sizes (they ignore the reader's browser font size), weights outside
// 400/600/700/800, px radii, spacing off the 4px scale, raw colours outside
// base.css, `font:` shorthands with px, @media widths off the breakpoint scale,
// rem or em spacing, raw heights on controls, letter-spacing, font-stretch and
// clamp() font sizes off their tokens, and Tailwind classes that do the same in
// TSX and TS class strings.
//
// Control heights: a `height`, `min-height` or `block-size` of 28-44px
// (1.75-2.75rem) on a rule whose selector ends at a control (button, select,
// input, textarea, summary, a, label, a control role or data-slot, or a class
// named like a control: -btn, -button, -toggle, -tab, -chip, -pager, -select,
// -input, -trigger, -plate, -check, -link, segmented-item, each with an
// optional --modifier) must use --control-h, --control-h-sm or --touch-target.
// The properties are height, min-height, block-size and min-block-size.
// Pseudo-elements on a control (::before, ::after) are not the control.
// In TSX, a control opened on the line (<Button, <button, <Select,
// <SelectTrigger, <select, <Input, <input, <summary, <a, <Link) and every line
// of the shared control components must use h-control, h-control-sm or h-touch
// (min-h-*, size-control, size-control-sm) rather than h-7 … h-11 or an
// arbitrary px, rem or em height in that range. A height that is not a
// control's (a cell in a heat grid, a chart hit area) says so on its line with
// `height-ok: <reason>` in a comment.
//
// Known limits: the TSX check reads one line, so a className on a later line
// than its tag, or in a constant, is not checked; the CSS check does not see
// nested rules, calc() heights or values on a line after their property.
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
const REM_SPACING_CLASS = /(?<![\w-])-?(?:p[xytblrse]?|m[xytblrse]?|gap(?:-[xy])?|space-[xy])-\[[^\]]*?[0-9.](?:rem|em)\b/

// Control heights. See the header comment.
const CONTROL_MIN_PX = 28
const CONTROL_MAX_PX = 44
const HEIGHT_PROPS = new Set(['height', 'min-height', 'block-size', 'min-block-size'])
const CONTROL_TYPE = new Set(['button', 'select', 'input', 'textarea', 'summary', 'a', 'label'])
const CONTROL_CLASS = /(?:(?:^|[-_])(?:btn|button|toggle|tab|chip|pager|select|input|trigger|plate|check|link)|^segmented-item)(?:--[\w-]+)?$/
const CONTROL_ATTR = /^\[(?:role=["']?(?:button|tab|switch|checkbox|radio)["']?|data-slot=["']?(?:button|select|input|toggle|toggle-group-item|compare-toggle|tab)["']?)\]$/
const CONTROL_FILES = new Set(['src/components/ui/button.tsx', 'src/components/ui/select.tsx', 'src/components/ui/input.tsx', 'src/components/ui/pager.tsx'])
const CONTROL_OPENER = /<(?:Button|button|Select|SelectTrigger|select|Input|input|summary|a|Link)\b/
const HEIGHT_CLASS = /(?<![\w-])(?:min-h|h|size)-(?:7|8|9|10|11)(?![\w.-])/
const ARBITRARY_HEIGHT_CLASS = /(?<![\w-])(?:min-h|h|size)-\[([0-9.]+)(px|rem|em)\]/g

/** Splits where `test(ch)` holds, at the top level, outside brackets and parentheses. */
function splitTop(text, test) {
  const parts = []
  let depth = 0
  let part = ''
  for (const ch of text) {
    if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    if (depth === 0 && test(ch)) { parts.push(part); part = '' } else part += ch
  }
  parts.push(part)
  return parts.map((p) => p.trim()).filter(Boolean)
}

/** Whether one compound selector (no combinators) names a control. */
function compoundIsControl(compound) {
  if (/::(?!-webkit-details-marker)[a-z-]/.test(compound)) return false
  // :is()/:where() list alternatives of the same element; :not(), :has() and
  // structural pseudo-classes describe other elements or positions.
  for (const [, inner] of compound.matchAll(/:(?:is|where)\(([^()]*)\)/g)) {
    if (splitTop(inner, (ch) => ch === ',').some((alt) => compoundIsControl(alt))) return true
  }
  const own = compound.replace(/::?[a-z-]+(?:\([^()]*(?:\([^()]*\)[^()]*)*\))?/g, '')
  const type = own.match(/^[a-z][a-z0-9-]*/)?.[0]
  if (type && CONTROL_TYPE.has(type)) return true
  for (const [, name] of own.matchAll(/\.([\w-]+)/g)) if (CONTROL_CLASS.test(name)) return true
  for (const [attr] of own.matchAll(/\[[^\]]+\]/g)) if (CONTROL_ATTR.test(attr.replace(/\s+/g, ''))) return true
  return false
}

/** Whether a selector list has a selector whose last compound is a control. */
function selectorIsControl(selector) {
  return splitTop(selector, (ch) => ch === ',').some((one) => {
    const compounds = splitTop(one, (ch) => /[\s>+~]/.test(ch))
    return compounds.length > 0 && compoundIsControl(compounds[compounds.length - 1])
  })
}

/** Raw lengths in a height value that fall in the control range, in px (1rem = 1em = 16px). */
function controlRangeLengths(value) {
  const hits = []
  for (const [match, n, unit] of value.matchAll(/(?<![\w.-])([0-9]*\.?[0-9]+)(px|rem|em)\b/g)) {
    const px = unit === 'px' ? +n : +n * 16
    if (px >= CONTROL_MIN_PX && px <= CONTROL_MAX_PX) hits.push(match)
  }
  return hits
}

/** Raw heights on controls in one stylesheet. Declarations are read with their selector. */
function checkControlHeights(rel, text, problems) {
  const allowed = new Set()
  text.split('\n').forEach((line, index) => { if (/height-ok:/.test(line)) allowed.add(index + 1) })
  const stack = []
  let buffer = ''
  let bufferLine = 1
  let line = 1
  const flush = () => {
    const selector = stack[stack.length - 1]
    const decl = buffer.match(/^\s*([a-z-]+)\s*:\s*([^]*)$/)
    if (selector && !selector.startsWith('@') && decl && HEIGHT_PROPS.has(decl[1]) && !allowed.has(bufferLine) && selectorIsControl(selector)) {
      for (const length of controlRangeLengths(decl[2])) problems.push(`${rel}:${bufferLine} raw control height ${decl[1]}: ${length}; use --control-h, --control-h-sm or --touch-target`)
    }
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2)
      const stop = end === -1 ? text.length : end + 2
      line += (text.slice(i, stop).match(/\n/g) ?? []).length
      i = stop - 1
      continue
    }
    if (ch === '{') { stack.push(buffer.trim()); buffer = '' }
    else if (ch === '}') { flush(); stack.pop(); buffer = '' }
    else if (ch === ';') { flush(); buffer = '' }
    else {
      if (!buffer.trim() && !/\s/.test(ch)) bufferLine = line
      buffer += ch
    }
    if (ch === '\n') line++
  }
}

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
  const text = readFileSync(file, 'utf8')
  const lines = text.split('\n')
  const rel = relative(root, file)
  if (file.endsWith('.css')) checkControlHeights(rel, text, problems)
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
        // rem and em spacing skips the scale. A calc() that clears a rem-sized
        // column or icon names that width in a custom property instead.
        for (const [length] of value.matchAll(/(?<![\w.-])-?[0-9]*\.?[0-9]+(?:rem|em)\b/g)) problems.push(`${at} spacing ${length} in rem/em; use px on the 4px scale, or a named width (var(--…)) for the column it aligns to`)
      }
      if (/font-size:\s*-?[0-9.]+rem/.test(line)) problems.push(`${at} raw rem font size; use a --type-* token`)
      if (rel !== TOKENS) {
        // Letter spacing, the width axis and fluid sizes have tokens too, so
        // titles and labels do not drift a step apart page by page.
        for (const [, v] of line.matchAll(/letter-spacing:\s*([^;}]+)/g)) if (!/^(?:0|normal|inherit|var\(--tracking-[a-z]+\))\s*$/.test(v)) problems.push(`${at} letter-spacing ${v.trim()}; use a --tracking-* token, 0 or normal`)
        for (const [, v] of line.matchAll(/font-stretch:\s*([^;}]+)/g)) if (!/^(?:normal|inherit|var\(--[a-z]+-stretch\))\s*$/.test(v)) problems.push(`${at} font-stretch ${v.trim()}; use a --*-stretch token or normal`)
        if (/font-size:\s*clamp\(/.test(line)) problems.push(`${at} clamp() font size; use --type-hero-sm, --type-hero or --type-hero-lg`)
      }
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
      if (/(?<![\w-])tracking-(?:tighter|tight|wide|wider|widest|\[)/.test(line)) problems.push(`${at} tracking class; use a --tracking-* token in CSS or a title class`)
      if (/\brounded(?:-[a-z]{1,2})?-\[[0-9.]+px\]/.test(line)) problems.push(`${at} arbitrary px radius; use rounded-xs/sm/md/lg/xl/pill`)
      if (/style=\{\{[^}]*\b(?:fontSize|padding|margin|gap|borderRadius):\s*['"]?\d/.test(line)) problems.push(`${at} inline style bypasses the tokens`)
      if (/\bfont-medium\b/.test(line)) problems.push(`${at} font-medium does not exist in the theme`)
      if (/(?<![\w-])-?(?:p|px|py|pt|pb|pl|pr|ps|pe|m|mx|my|mt|mb|ml|mr|gap|gap-x|gap-y|space-[xy])-(?:[2-9]|\d\d)\.5\b/.test(line)) problems.push(`${at} spacing class off the 4px scale`)
      if (ARBITRARY_COLOUR.test(line) || ARBITRARY_COLOUR_PROPERTY.test(line)) problems.push(`${at} arbitrary colour class; use a theme colour, an opacity modifier (bg-raised/40) or a named token`)
      if (ARBITRARY_BREAKPOINT.test(line)) problems.push(`${at} arbitrary breakpoint variant; use xs/sm/md/lg/xl/2xl`)
      if (REM_SPACING_CLASS.test(line)) problems.push(`${at} arbitrary rem/em spacing class; use the 4px scale, or a named width (var(--…)) for the column it aligns to`)
      if ((CONTROL_FILES.has(rel) || CONTROL_OPENER.test(line)) && !/height-ok:/.test(line)) {
        const fixed = line.match(HEIGHT_CLASS)?.[0]
        if (fixed) problems.push(`${at} raw control height ${fixed}; use h-control, h-control-sm or h-touch (min-h-*, size-control, size-control-sm)`)
        for (const [match, n, unit] of line.matchAll(ARBITRARY_HEIGHT_CLASS)) {
          const px = unit === 'px' ? +n : +n * 16
          if (px >= CONTROL_MIN_PX && px <= CONTROL_MAX_PX) problems.push(`${at} raw control height ${match}; use h-control, h-control-sm or h-touch (min-h-*, size-control, size-control-sm)`)
        }
      }
      for (const [, query] of line.matchAll(/matchMedia\(\s*['"`]([^'"`]*width[^'"`]*)['"`]/g)) problems.push(`${at} inline media query "${query}"; use src/shared/breakpoints.ts`)
    }
  })
}

if (problems.length) {
  console.error(`Design tokens: ${problems.length} raw value(s)\n${problems.slice(0, 200).join('\n')}`)
  process.exit(1)
}
console.log('Design tokens passed')
