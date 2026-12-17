import { clsx, type ClassValue } from 'clsx'
import { extendTailwindMerge } from 'tailwind-merge'

/** Knows the custom `` token from src/index.css so it merges with other tracking classes, and the
 *  control heights (h-control, size-control-sm, min-h-touch …) so a call site's height replaces a variant's. */
const twMerge = extendTailwindMerge({ extend: { theme: { tracking: ['label'], spacing: ['control', 'control-sm', 'touch'] } } })

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
