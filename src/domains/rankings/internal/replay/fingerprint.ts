// Published fingerprints hash UTF-16 code units, including both halves of a surrogate pair.
export function createFingerprint() {
  let hash = 0xcbf29ce484222325n

  function update(text: string) {
    let current = hash
    for (let i = 0; i < text.length; i++) {
      current ^= BigInt(text.charCodeAt(i))
      current = BigInt.asUintN(64, current * 0x100000001b3n)
    }
    hash = current
  }

  return { update, digest: () => `fnv1a64-${hash.toString(16).padStart(16, '0')}` }
}

export function fnv1a64(text: string) {
  const fingerprint = createFingerprint()
  fingerprint.update(text)
  return fingerprint.digest()
}
