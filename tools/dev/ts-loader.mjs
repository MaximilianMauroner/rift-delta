import { readFileSync, statSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const srcRoot = resolve(root, 'src')
const probeExts = ['.ts', '.tsx', '.mts', '.mjs', '.js', '.jsx']
const fileCache = new Map()
let tsModule

function loadTs() {
  if (!tsModule) {
    const require = createRequire(import.meta.url)
    tsModule = require('typescript')
  }
  return tsModule
}

function isFile(p) {
  let cached = fileCache.get(p)
  if (cached === undefined) {
    try { cached = statSync(p).isFile() } catch { cached = false }
    fileCache.set(p, cached)
  }
  return cached
}

function probeLocal(base) {
  if (isFile(base)) return base
  for (const ext of probeExts) if (isFile(base + ext)) return base + ext
  for (const ext of probeExts) if (isFile(`${base}/index${ext}`)) return `${base}/index${ext}`
  return null
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) {
      const target = probeLocal(resolve(srcRoot, specifier.slice(2)))
      if (target) return { url: pathToFileURL(target).href, shortCircuit: true }
    }
    if (specifier.startsWith('/src/')) {
      const target = probeLocal(resolve(root, specifier.slice(1)))
      if (target) return { url: pathToFileURL(target).href, shortCircuit: true }
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
      const base = resolve(dirname(fileURLToPath(context.parentURL)), specifier)
      if (!isFile(base)) {
        const target = probeLocal(base)
        if (target) return { url: pathToFileURL(target).href, shortCircuit: true }
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && url.endsWith('.tsx')) {
      const ts = loadTs()
      const filename = fileURLToPath(url)
      const source = readFileSync(filename, 'utf8')
      const { outputText } = ts.transpileModule(source, {
        fileName: filename,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2023,
          jsx: ts.JsxEmit.ReactJSX,
        },
      })
      return { format: 'module', source: outputText, shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})
