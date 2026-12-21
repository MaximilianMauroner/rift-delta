import { readdirSync, readFileSync, existsSync, realpathSync, statSync } from 'node:fs'
import { dirname, resolve, relative } from 'node:path'
import { builtinModules } from 'node:module'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { defaultPolicy, browserGlobals } from './ownership-policy.mjs'

const sourceExtension = /\.(?:[cm]?[jt]sx?)$/
const builtins = new Set(builtinModules.flatMap(name => [name, `node:${name}`]))
const globalIdentifierPattern = new RegExp(`\\b(?:globalThis|${[...browserGlobals].join('|')})\\b`)
const probeExtensions = ['.ts', '.tsx', '.d.ts', '.mts', '.d.mts', '.cts', '.d.cts', '.mjs', '.cjs', '.js', '.jsx']
const jsToTsMap = [
  [/\.js$/, ['.ts', '.tsx', '.d.ts', '.js', '.jsx']],
  [/\.jsx$/, ['.tsx', '.ts', '.d.ts', '.jsx', '.js']],
  [/\.mjs$/, ['.mts', '.d.mts', '.mjs']],
  [/\.cjs$/, ['.cts', '.d.cts', '.cjs']],
]

function sourceFiles(root, directory) {
  const base = resolve(root, directory)
  if (!existsSync(base)) return []
  return readdirSync(base, { withFileTypes: true }).flatMap(entry => {
    const path = `${directory}/${entry.name}`
    return entry.isDirectory() ? sourceFiles(root, path) : sourceExtension.test(path) ? [resolve(root, path)] : []
  })
}

function createResolver(root, pathMappings) {
  const fileExistsCache = new Map()
  const realpathCache = new Map()
  const isFile = p => {
    let cached = fileExistsCache.get(p)
    if (cached === undefined) {
      try { cached = statSync(p).isFile() } catch { cached = false }
      fileExistsCache.set(p, cached)
    }
    return cached
  }
  const real = p => {
    let cached = realpathCache.get(p)
    if (cached === undefined) {
      cached = realpathSync(p)
      realpathCache.set(p, cached)
    }
    return cached
  }
  const probe = base => {
    for (const [pattern, replacements] of jsToTsMap) {
      if (pattern.test(base)) {
        for (const ext of replacements) {
          const candidate = base.replace(pattern, ext)
          if (isFile(candidate)) return candidate
        }
        return undefined
      }
    }
    if (isFile(base)) return base
    for (const ext of probeExtensions) {
      if (isFile(base + ext)) return base + ext
    }
    for (const ext of probeExtensions) {
      const idx = `${base}/index${ext}`
      if (isFile(idx)) return idx
    }
    return undefined
  }
  return (specifier, fromFile, typeOnlyImport) => {
    let base
    if (specifier.startsWith('.')) base = resolve(dirname(fromFile), specifier)
    else if (specifier.startsWith('/src/')) base = resolve(root, specifier.slice(1))
    else {
      for (const { prefix, suffix, targets } of pathMappings) {
        if (specifier.startsWith(prefix) && specifier.endsWith(suffix) && specifier.length >= prefix.length + suffix.length) {
          const matched = specifier.slice(prefix.length, specifier.length - suffix.length)
          for (const target of targets) {
            const candidate = probe(resolve(root, target.replace('*', matched)))
            if (candidate) {
              let resolvedPath = candidate
              if (!typeOnlyImport && /\.d\.[cm]?ts$/.test(resolvedPath)) {
                const impl = resolvedPath.replace(/\.d\.mts$/, '.mjs').replace(/\.d\.cts$/, '.cjs').replace(/\.d\.ts$/, '.js')
                if (isFile(impl)) resolvedPath = impl
              }
              return { resolvedPath: real(resolvedPath), isExternal: false }
            }
          }
          return { resolvedPath: undefined, isExternal: false }
        }
      }
      return { resolvedPath: undefined, isExternal: true }
    }
    let resolvedPath = probe(base)
    if (!resolvedPath) return { resolvedPath: undefined, isExternal: false }
    if (!typeOnlyImport && /\.d\.[cm]?ts$/.test(resolvedPath)) {
      const impl = resolvedPath.replace(/\.d\.mts$/, '.mjs').replace(/\.d\.cts$/, '.cjs').replace(/\.d\.ts$/, '.js')
      if (isFile(impl)) resolvedPath = impl
    }
    return { resolvedPath: real(resolvedPath), isExternal: false }
  }
}

function loadPathMappings(root) {
  const configPath = resolve(root, 'tsconfig.app.json')
  if (!existsSync(configPath)) return []
  const config = ts.readConfigFile(configPath, p => readFileSync(p, 'utf8')).config
  const paths = config?.compilerOptions?.paths
  if (!paths || typeof paths !== 'object') return []
  const baseUrl = config?.compilerOptions?.baseUrl ?? '.'
  return Object.entries(paths).map(([pattern, targets]) => {
    const star = pattern.indexOf('*')
    const prefix = star >= 0 ? pattern.slice(0, star) : pattern
    const suffix = star >= 0 ? pattern.slice(star + 1) : ''
    return { prefix, suffix, targets: (targets ?? []).map(t => resolve(root, baseUrl, t)) }
  })
}

function typeOnly(node) {
  if (ts.isImportTypeNode(node)) return true
  if (ts.isImportDeclaration(node)) return Boolean(node.importClause?.isTypeOnly)
  return ts.isExportDeclaration(node) && node.isTypeOnly
}

function importReference(node) {
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
    return { literal: node.moduleSpecifier, type: typeOnly(node) }
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
    return { literal: node.argument.literal, type: true }
  }
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require')) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
    return { literal: node.arguments[0], type: false }
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL'
    && node.arguments?.length === 2 && ts.isStringLiteralLike(node.arguments[0])
    && ts.isPropertyAccessExpression(node.arguments[1]) && node.arguments[1].name.text === 'url'
    && ts.isMetaProperty(node.arguments[1].expression)
    && node.arguments[1].expression.keywordToken === ts.SyntaxKind.ImportKeyword) {
    return { literal: node.arguments[0], type: false, url: true }
  }
}

function unwrap(node) {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) node = node.expression
  return node
}

function referenceIdentifier(node) {
  const parent = node.parent
  if ((ts.isPropertyAccessExpression(parent) && parent.name === node)
    || (ts.isPropertyAssignment(parent) && parent.name === node)
    || (ts.isBindingElement(parent) && (parent.name === node || parent.propertyName === node))
    || ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent)
      || ts.isFunctionExpression(parent) || ts.isClassDeclaration(parent) || ts.isClassExpression(parent)
      || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent)
      || ts.isEnumDeclaration(parent) || ts.isEnumMember(parent) || ts.isInterfaceDeclaration(parent)
      || ts.isTypeAliasDeclaration(parent) || ts.isTypeParameterDeclaration(parent) || ts.isGetAccessorDeclaration(parent)
      || ts.isSetAccessorDeclaration(parent)) && parent.name === node)
    || (ts.isTypeReferenceNode(parent) && parent.typeName === node)
    || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isImportClause(parent)
    || ts.isNamespaceImport(parent) || ts.isLabeledStatement(parent)) return false
  return true
}

function collectBindingNames(name, scope) {
  if (ts.isIdentifier(name)) {
    if (!scope.bindings.has(name.text)) scope.bindings.set(name.text, { name: name.text })
    return
  }
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, scope)
    }
  }
}

function buildScopes(source) {
  const nodeScope = new WeakMap()
  const rootScope = { parent: null, bindings: new Map(), isFunction: true }
  const nearestFunctionScope = scope => {
    let s = scope
    while (s && !s.isFunction) s = s.parent
    return s ?? rootScope
  }
  const declareIn = (scope, name) => {
    if (!scope.bindings.has(name)) scope.bindings.set(name, { name })
  }
  const hoistDeclarations = (node, scope) => {
    if (ts.isVariableStatement(node)) {
      const isVar = !(node.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const))
      const target = isVar ? nearestFunctionScope(scope) : scope
      for (const decl of node.declarationList.declarations) collectBindingNames(decl.name, target)
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      declareIn(scope, node.name.text)
    } else if ((ts.isClassDeclaration(node) || ts.isEnumDeclaration(node)) && node.name) {
      declareIn(scope, node.name.text)
    } else if (ts.isImportDeclaration(node) && node.importClause) {
      const clause = node.importClause
      if (clause.name) declareIn(rootScope, clause.name.text)
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) declareIn(rootScope, clause.namedBindings.name.text)
        else for (const spec of clause.namedBindings.elements) declareIn(rootScope, spec.name.text)
      }
    }
  }
  const walk = (node, scope) => {
    let inner = scope
    if (ts.isSourceFile(node)) {
      for (const stmt of node.statements) hoistDeclarations(stmt, rootScope)
    } else if (ts.isBlock(node) || ts.isCaseBlock(node)) {
      inner = { parent: scope, bindings: new Map(), isFunction: false }
      if (ts.isBlock(node)) {
        for (const stmt of node.statements) hoistDeclarations(stmt, inner)
      } else {
        for (const clause of node.clauses) for (const stmt of clause.statements) hoistDeclarations(stmt, inner)
      }
    } else if (ts.isFunctionLike(node)) {
      inner = { parent: scope, bindings: new Map(), isFunction: true }
      if ((ts.isFunctionExpression(node)) && node.name) declareIn(inner, node.name.text)
      for (const param of node.parameters) collectBindingNames(param.name, inner)
    } else if (ts.isCatchClause(node)) {
      inner = { parent: scope, bindings: new Map(), isFunction: false }
      if (node.variableDeclaration) collectBindingNames(node.variableDeclaration.name, inner)
    } else if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      inner = { parent: scope, bindings: new Map(), isFunction: false }
      const init = node.initializer
      if (init && ts.isVariableDeclarationList(init)) {
        const isVar = !(init.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const))
        const target = isVar ? nearestFunctionScope(inner) : inner
        for (const decl of init.declarations) collectBindingNames(decl.name, target)
      }
    } else if (ts.isClassExpression(node) && node.name) {
      inner = { parent: scope, bindings: new Map(), isFunction: false }
      declareIn(inner, node.name.text)
    }
    nodeScope.set(node, inner)
    ts.forEachChild(node, child => walk(child, inner))
  }
  walk(source, rootScope)
  return node => {
    let scope = nodeScope.get(node)
    while (scope) {
      const binding = scope.bindings.get(node.text)
      if (binding) return binding
      scope = scope.parent
    }
    return null
  }
}

function checkGlobals(source, report) {
  const resolveBinding = buildScopes(source)
  const aliases = new Set()
  const declarations = []
  const isGlobal = node => resolveBinding(node) === null
  const isRuntime = node => {
    node = unwrap(node)
    return ts.isIdentifier(node) && ((node.text === 'globalThis' && isGlobal(node)) || aliases.has(resolveBinding(node)))
  }
  const collect = node => {
    if (ts.isVariableDeclaration(node) && node.initializer) declarations.push([node.name, node.initializer])
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) declarations.push([node.left, node.right])
    ts.forEachChild(node, collect)
  }
  collect(source)
  let changed = true
  while (changed) {
    changed = false
    for (const [name, initializer] of declarations) {
      if (!ts.isIdentifier(name) || !isRuntime(initializer)) continue
      const binding = resolveBinding(name)
      if (binding && !aliases.has(binding)) { aliases.add(binding); changed = true }
    }
  }
  const visit = node => {
    if (ts.isIdentifier(node) && browserGlobals.has(node.text) && referenceIdentifier(node) && isGlobal(node)) report(node, `Shared source uses browser global ${node.text}`)
    if (ts.isPropertyAccessExpression(node) && isRuntime(node.expression) && browserGlobals.has(node.name.text)) report(node, `Shared source reads browser global ${node.name.text}`)
    if (ts.isElementAccessExpression(node) && isRuntime(node.expression) && node.argumentExpression && ts.isStringLiteralLike(node.argumentExpression) && browserGlobals.has(node.argumentExpression.text)) report(node, `Shared source reads browser global ${node.argumentExpression.text}`)
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && isRuntime(node.initializer)) {
      for (const element of node.name.elements) {
        const name = element.propertyName ?? element.name
        if ((ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && browserGlobals.has(name.text)) report(element, `Shared source reads browser global ${name.text}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

export function checkDependencies(root = process.cwd(), policy = defaultPolicy) {
  const { ownerOf, pureOwners, domainImportError, isProducer, browserRuntimeError } = policy
  root = realpathSync(resolve(root))
  const files = ['src', 'scripts', 'tools', 'tests'].flatMap(directory => sourceFiles(root, directory))
  if (existsSync(resolve(root, 'vite.config.ts'))) files.push(resolve(root, 'vite.config.ts'))
  const resolveImport = createResolver(root, loadPathMappings(root))
  const errors = []
  const edges = new Map()
  for (const path of files) {
    const file = relative(root, path).replaceAll('\\', '/')
    const owner = ownerOf(file)
    if (file.endsWith('.d.mts') && !existsSync(path.replace(/\.d\.mts$/, '.mjs'))) errors.push(`${file}: Declaration requires its mjs implementation`)
    if (!owner) { errors.push(`${file}: Source has no owner`); continue }
    const text = readFileSync(path, 'utf8')
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
    const isDecl = /\.d\.[cm]?ts$/.test(file)
    const report = (node, message) => errors.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${message}`)
    const runtimeEdges = []
    const visit = node => {
      if (owner.name !== 'tools' && owner.name !== 'tests' && ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && !ts.isStringLiteralLike(node.arguments[0])) report(node, 'Dynamic source imports require a literal target')
      const entry = importReference(node)
      if (entry) {
        const specifier = entry.literal.text
        const { resolvedPath, isExternal } = resolveImport(specifier, path, entry.type)
        const local = resolvedPath && !isExternal ? relative(root, resolvedPath).replaceAll('\\', '/') : undefined
        if (local?.startsWith('../')) report(node, `Source import escapes the source root: ${specifier}`)
        const target = local && ownerOf(local)
        if (target) {
          if (!owner.imports.includes(target.name)) report(node, `${owner.name} cannot import ${target.name} source ${local}`)
          const boundary = domainImportError(file, local, entry.type)
          if (boundary) report(node, boundary)
          if (!entry.type) runtimeEdges.push(local)
        } else if (specifier.startsWith('.') || specifier.startsWith('@/') || specifier.startsWith('/src/')) {
          if (sourceExtension.test(specifier) || (!entry.url && !/\.[a-z0-9]+(?:\?|$)/i.test(specifier))) report(node, `Unresolved source import ${specifier}`)
        } else if ((pureOwners.has(owner.name) || owner.name === 'browser') && (builtins.has(specifier) || specifier.startsWith('node:'))) {
          report(node, `${owner.name} cannot import Node builtin ${specifier}`)
        } else if (owner.name !== 'browser' && owner.name !== 'tests' && /^(react|react-dom)(\/|$)/.test(specifier)) {
          report(node, `${owner.name} cannot import React`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    edges.set(file, runtimeEdges)
    if (pureOwners.has(owner.name) && !isDecl && globalIdentifierPattern.test(text)) checkGlobals(source, report)
  }
  for (const [file] of edges) {
    if (ownerOf(file)?.name !== 'browser') continue
    const seen = new Set()
    const visit = (path, chain) => {
      if (seen.has(path)) return
      seen.add(path)
      if (isProducer(path)) { errors.push(`${file}: Browser runtime reaches producer ${chain.join(' -> ')}`); return }
      const boundary = browserRuntimeError(path)
      if (boundary) errors.push(`${file}: ${boundary} via ${chain.join(' -> ')}`)
      for (const next of edges.get(path) ?? []) visit(next, [...chain, next])
    }
    visit(file, [file])
  }
  return errors
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const errors = checkDependencies(process.argv[2])
  if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1 }
  else console.log('Source ownership passed without Git metadata')
}
