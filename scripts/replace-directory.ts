import { copyFile, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { dirname, relative, resolve, sep } from 'node:path'

type ReplaceDirectoryOptions = {
  publishLast?: string
  renameDirectory?: typeof rename
}

export async function replaceDirectory(
  nextDir: string,
  targetDir: string,
  { publishLast, renameDirectory = rename }: ReplaceDirectoryOptions = {},
) {
  const previousDir = `${targetDir}.previous-${process.pid}`
  await rm(previousDir, { recursive: true, force: true })
  let hasPrevious = false

  try {
    await renameDirectory(targetDir, previousDir)
    hasPrevious = true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EXDEV') {
      await publishAcrossFilesystems(nextDir, targetDir, publishLast)
      return
    }
    if (code !== 'ENOENT') throw error
  }

  try {
    await renameDirectory(nextDir, targetDir)
  } catch (error) {
    if (hasPrevious) await renameDirectory(previousDir, targetDir)
    throw error
  }

  if (hasPrevious) await rm(previousDir, { recursive: true, force: true })
}

async function publishAcrossFilesystems(nextDir: string, targetDir: string, publishLast?: string) {
  const root = resolve(nextDir)
  const files = await listFiles(root)
  let lastFile: string | undefined
  const regularFiles: string[] = []
  for (const file of files) {
    if (publishLast && relativePath(root, file) === publishLast) {
      lastFile = file
    } else {
      regularFiles.push(file)
    }
  }

  const createdDirs = new Map<string, Promise<string | undefined>>()
  const ensureDir = (dir: string) => {
    let pending = createdDirs.get(dir)
    if (!pending) {
      pending = mkdir(dir, { recursive: true })
      createdDirs.set(dir, pending)
    }
    return pending
  }

  const copyOne = async (source: string, index: number) => {
    const target = resolve(targetDir, relative(root, source))
    const temp = `${target}.${process.pid}.${index}.tmp`
    await ensureDir(dirname(target))
    try {
      await copyFile(source, temp)
      await rename(temp, target)
    } catch (error) {
      await rm(temp, { force: true })
      throw error
    }
  }

  const concurrency = Math.max(1, Math.min(16, regularFiles.length || 1))
  let cursor = 0
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (cursor < regularFiles.length) {
      const index = cursor
      cursor += 1
      await copyOne(regularFiles[index]!, index)
    }
  }))

  if (lastFile) {
    await copyOne(lastFile, regularFiles.length)
  }

  await rm(nextDir, { recursive: true, force: true })
}

async function listFiles(dir: string): Promise<string[]> {
  const files: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name)
    if (entry.isDirectory()) files.push(...await listFiles(path))
    else if (entry.isFile()) files.push(path)
  }
  return files
}

function relativePath(root: string, path: string) {
  return relative(root, path).split(sep).join('/')
}
