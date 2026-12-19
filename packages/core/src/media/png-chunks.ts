/** One chunk of a PNG, as `pngChunks` lists it. */
export type PngChunk = {
  type: string
  /** The length the chunk declares for its data. */
  length: number
  /** Where the chunk starts (its length field) and ends (after its CRC) in the file. */
  start: number
  end: number
}

const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/**
 * The whole chunks of a PNG in file order, up to and including IEND. Empty when the bytes don't open
 * with the eight-byte PNG signature; a chunk that runs past the end of the bytes, or declares a
 * length over 2^31 - 1, is left out with everything after it. CRCs are not checked.
 *
 * ```ts
 * const animated = pngChunks(bytes).some((chunk) => chunk.type === 'acTL')
 * ```
 */
export const pngChunks = (bytes: Uint8Array): PngChunk[] => {
  if (!signature.every((byte, index) => bytes[index] === byte)) return []

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const chunks: PngChunk[] = []
  let start = signature.length

  while (start + 12 <= bytes.byteLength) {
    const length = view.getUint32(start)
    const type = String.fromCharCode(...bytes.subarray(start + 4, start + 8))
    const end = start + 12 + length

    if (length > 0x7fffffff || end > bytes.byteLength) break

    chunks.push({ type, length, start, end })

    if (type === 'IEND') break

    start = end
  }

  return chunks
}
