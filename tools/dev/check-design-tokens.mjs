#!/usr/bin/env node
// Rejects raw design values that bypass the tokens in src/styles/base.css:
// px font sizes (they ignore the reader's browser font size), weights outside
// 400/600/700/800, px radii, spacing off the 4px scale, and Tailwind classes
// that do the same in TSX.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const root = new URL('../..', import.meta.url).pathname
const SPACING = new Set([0, 1, 2, 4, 6, 8, 12, 16, 20, 24, 28, 32, 36, 40, 48, 56, 64, 72, 80, 96])
const WEIGHTS = new Set([400, 600, 700, 800])

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else if (/\.(css|tsx)$/.test(name)) out.push(path)
  }
  return out
}

const problems = []
for (const file of walk(join(root, 'src'))) {
  const lines = readFileSync(file, 'utf8').split('\n')
  const rel = relative(root, file)
  lines.forEach((line, index) => {
    const at = `${rel}:${index + 1}`
    if (file.endsWith('.css')) {
      if (/font-size:\s*-?[0-9.]+px/.test(line)) problems.push(`${at} px font size; use a --type-* token`)
      for (const [, w] of line.matchAll(/font-weight:\s*([0-9]+)\b(?!\s+[0-9])/g)) if (!WEIGHTS.has(+w)) problems.push(`${at} font-weight ${w}; use 400, 600, 700 or 800`)
      if (/border(?:-[a-z]+)*-radius:[^;]*[0-9]px/.test(line)) problems.push(`${at} px radius; use a --r-* token`)
      for (const [, , value] of line.matchAll(/(?:^|[\s;{])((?:padding|margin)(?:-[a-z-]+)?|(?:row-|column-)?gap):\s*([^;}]+)/g)) {
        for (const [, n] of value.matchAll(/(-?[0-9.]+)px/g)) if (Math.abs(+n) <= 96 && !SPACING.has(Math.abs(+n))) problems.push(`${at} spacing ${n}px is off the 4px scale`)
      }
      if (/font-size:\s*-?[0-9.]+rem/.test(line)) problems.push(`${at} raw rem font size; use a --type-* token`)
    } else {
      if (/\btext-\[[0-9.]+px\]/.test(line)) problems.push(`${at} arbitrary px text size`)
      if (/\brounded(?:-[a-z]{1,2})?-\[[0-9.]+px\]/.test(line)) problems.push(`${at} arbitrary px radius; use rounded-xs/sm/md/lg/xl/pill`)
      if (/style=\{\{[^}]*\b(?:fontSize|padding|margin|gap|borderRadius):\s*['"]?\d/.test(line)) problems.push(`${at} inline style bypasses the tokens`)
      if (/\bfont-medium\b/.test(line)) problems.push(`${at} font-medium does not exist in the theme`)
      if (/(?<![\w-])-?(?:p|px|py|pt|pb|pl|pr|ps|pe|m|mx|my|mt|mb|ml|mr|gap|gap-x|gap-y|space-[xy])-(?:[2-9]|\d\d)\.5\b/.test(line)) problems.push(`${at} spacing class off the 4px scale`)
    }
  })
}

if (problems.length) {
  console.error(`Design tokens: ${problems.length} raw value(s)\n${problems.slice(0, 60).join('\n')}`)
  process.exit(1)
}
console.log('Design tokens passed')
