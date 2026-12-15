// Published fingerprints hash UTF-16 code units, including both halves of a surrogate pair.
//
// 64-bit FNV-1a kept as four 16-bit limbs (v3 v2 v1 v0). BigInt arithmetic per code unit dominated
// incremental refresh time; this produces the same digests. The prime 2^40 + 0x1b3 has limbs
// [0x1b3, 0, 0x100, 0], so a multiply is v·0x1b3 plus v0 and v1 shifted into limbs 2 and 3, and every
// intermediate stays a small integer.
export function createFingerprint() {
  let v0 = 0x2325
  let v1 = 0x8422
  let v2 = 0x9ce4
  let v3 = 0xcbf2

  function update(text: string) {
    let a = v0
    let b = v1
    let c = v2
    let d = v3
    for (let i = 0; i < text.length; i++) {
      a ^= text.charCodeAt(i)
      const t0 = a * 0x1b3
      const t1 = b * 0x1b3 + (t0 >>> 16)
      const t2 = c * 0x1b3 + (a << 8) + (t1 >>> 16)
      d = (d * 0x1b3 + (b << 8) + (t2 >>> 16)) & 0xffff
      a = t0 & 0xffff
      b = t1 & 0xffff
      c = t2 & 0xffff
    }
    v0 = a
    v1 = b
    v2 = c
    v3 = d
  }

  const hex = (limb: number) => limb.toString(16).padStart(4, '0')
  return { update, digest: () => `fnv1a64-${hex(v3)}${hex(v2)}${hex(v1)}${hex(v0)}` }
}

export function fnv1a64(text: string) {
  const fingerprint = createFingerprint()
  fingerprint.update(text)
  return fingerprint.digest()
}
