import { detectGifMimeType, detectImageMimeType } from './image-mime.js'
import { pngChunks } from './png-chunks.js'
import { detectVideoMimeType } from './video-mime.js'

// Each branch mirrors file-type 21's own reading of the format, and Payload's box check for ISO base
// media, wherever they would name the bytes something else or nothing. Where this sniff is stricter
// than file-type it only ever returns null, never a different type.

/** The types `detectUploadMimeType` returns. */
export type UploadMediaType =
  | 'image/jpeg'
  | 'image/png'
  | 'image/apng'
  | 'image/webp'
  | 'image/gif'
  | 'image/tiff'
  | 'image/avif'
  | 'video/mp4'
  | 'video/x-m4v'
  | 'video/quicktime'
  | 'video/webm'

const latin1 = (bytes: Uint8Array, start: number, end: number) =>
  String.fromCharCode(...bytes.subarray(start, end))

const quicktimeBoxes = new Set(['free', 'mdat', 'moov', 'wide'])

// file-type stops reading after this many chunks and calls the file a still PNG.
const maxPngChunks = 512

// file-type decides at the first IDAT (PNG) or acTL (APNG), and refuses any IHDR that isn't 13
// bytes long on the way. An APNG must also carry IDAT, its default image.
const pngType = (bytes: Uint8Array): 'image/png' | 'image/apng' | null => {
  const chunks = pngChunks(bytes)

  if (chunks[0]?.type !== 'IHDR') return null

  let animated = false

  for (const [index, chunk] of chunks.entries()) {
    if (chunk.type === 'IDAT') return animated ? 'image/apng' : 'image/png'
    if (animated) continue
    if (chunk.type === 'IHDR' && chunk.length !== 13) return null
    if (chunk.type === 'acTL' && index >= maxPngChunks) return null

    animated = chunk.type === 'acTL'
  }

  return null
}

// Payload's `validateISOBaseMediaBuffer`: the boxes must tile the whole file, the first being an
// ftyp box with whole compatible-brand entries that isn't the only box.
const isoBoxesTile = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const size = bytes.byteLength

  if (size < 24) return false

  let position = 0
  let count = 0

  while (position < size) {
    if (++count > 10_000 || size - position < 8) return false

    const declared = view.getUint32(position)
    let boxSize = declared
    let headerSize = 8

    if (declared === 0) boxSize = size - position

    if (declared === 1) {
      if (size - position < 16) return false

      const wide = view.getBigUint64(position + 8)

      if (wide > BigInt(Number.MAX_SAFE_INTEGER)) return false

      boxSize = Number(wide)
      headerSize = 16
    }

    if (boxSize < headerSize || boxSize > size - position) return false

    if (position === 0) {
      const payloadSize = boxSize - headerSize
      const ftypValid =
        declared !== 0 && payloadSize >= 8 && (payloadSize - 8) % 4 === 0 && boxSize !== size

      if (!ftypValid) return false
    }

    position += boxSize
  }

  return position === size
}

const avifBrands = new Set(['avif', 'avis'])
const m4vBrands = new Set(['M4V', 'M4VH', 'M4VP'])

const isoType = (bytes: Uint8Array): UploadMediaType | null => {
  // file-type tests offset-0 signatures before the ftyp box, and a box size from 256 up can match
  // one (0x000001BA reads as MPEG program stream).
  if (bytes[0] !== 0 || bytes[1] !== 0 || bytes[2] !== 0 || !isoBoxesTile(bytes)) return null
  // file-type reads the ftyp box only when the brand's first byte looks printable by this mask.
  if ((bytes[8] & 0x60) === 0) return null

  // file-type swaps the first NUL for a space and trims the brand, so `M4V ` is `M4V`.
  const brand = latin1(bytes, 8, 12).replace('\0', ' ').trim()

  if (avifBrands.has(brand)) return 'image/avif'
  if (m4vBrands.has(brand)) return 'video/x-m4v'
  // 3GP (`3gp*`, `3gg*`) and 3G2 (`3g2*`), which detectVideoMimeType reads as MP4.
  if (brand.startsWith('3g')) return null

  return detectVideoMimeType(bytes)
}

// The width of an EBML variable-length integer, from the leading zero bits of its first byte. Null
// for a zero first byte or a width that runs past the end.
const vintWidth = (bytes: Uint8Array, position: number) => {
  if (position >= bytes.byteLength || bytes[position] === 0) return null

  const width = Math.clz32(bytes[position]) - 23

  return position + width > bytes.byteLength ? null : width
}

const bigEndian = (bytes: Uint8Array, start: number, end: number) => {
  let value = 0

  for (let index = start; index < end; index++) value = value * 256 + bytes[index]

  return value
}

// An element size without its width marker. file-type reads only the last six bytes of a longer
// one, so a seven- or eight-byte size skips as far as it does.
const vintSize = (bytes: Uint8Array, position: number, width: number) => {
  if (width > 6) return bigEndian(bytes, position + width - 6, position + width)

  const first = bytes[position] & (0xff >> width)

  return first * 256 ** (width - 1) + bigEndian(bytes, position + 1, position + width)
}

const docTypeId = 0x4282
const maxDocTypeLength = 64
const maxEbmlElements = 256

// The DocType of an EBML header (`webm`, `matroska`, ...), read as file-type reads it: at most 256
// elements in, decoded as UTF-8 and cut at its first NUL by the same pattern. Null when the header
// has none.
const ebmlDocType = (bytes: Uint8Array) => {
  const headerWidth = vintWidth(bytes, 4)

  if (!headerWidth) return null

  let position = 4 + headerWidth
  const end = Math.min(bytes.byteLength, position + vintSize(bytes, 4, headerWidth))

  for (let count = 0; position < end; count++) {
    if (count === maxEbmlElements) return null

    const idWidth = vintWidth(bytes, position)

    if (!idWidth) return null

    const sizeAt = position + idWidth
    const sizeWidth = vintWidth(bytes, sizeAt)

    if (!sizeWidth) return null

    const size = vintSize(bytes, sizeAt, sizeWidth)
    const start = sizeAt + sizeWidth

    if (bigEndian(bytes, position, sizeAt) === docTypeId) {
      if (size > maxDocTypeLength || start + size > bytes.byteLength) return null

      // `.` stops at a line break, so a NUL with one after it stays in, as it does in file-type.
      return new TextDecoder().decode(bytes.subarray(start, start + size)).replace(/\0.*$/g, '')
    }

    position = start + size
  }

  return null
}

// Tag IDs that make file-type name a TIFF as Sony ARW (50341) or Adobe DNG (50706).
const rawTags = new Set([50_341, 50_706])
// file-type reads no tags from an IFD that claims more entries than this.
const maxTiffTags = 512

// A classic TIFF whose first IFD lies whole inside the file. file-type names a TIFF header with
// `CR` after it Canon CR2, and one with either of two value pairs after it Nikon NEF.
const tiffType = (bytes: Uint8Array): 'image/tiff' | null => {
  const head = latin1(bytes, 0, 4)
  const littleEndian = head === 'II*\0'

  if (!littleEndian && head !== 'MM\0*') return null
  if (bytes.byteLength < 12) return null

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const ifdOffset = view.getUint32(4, littleEndian)

  if (ifdOffset < 8 || ifdOffset + 2 > bytes.byteLength) return null

  const tagCount = view.getUint16(ifdOffset, littleEndian)
  const firstTag = ifdOffset + 2

  if (firstTag + tagCount * 12 > bytes.byteLength) return null
  if (latin1(bytes, 8, 10) === 'CR') return null

  const nefFirst = view.getUint16(8, littleEndian)
  const nefSecond = view.getUint16(10, littleEndian)
  const nef = (nefFirst === 0x1c && nefSecond === 0xfe) || (nefFirst === 0x1f && nefSecond === 0x0b)

  if (nef) return null
  if (tagCount > maxTiffTags) return 'image/tiff'

  for (let tag = 0; tag < tagCount; tag++)
    if (rawTags.has(view.getUint16(firstTag + tag * 12, littleEndian))) return null

  return 'image/tiff'
}

/**
 * The type an upload's bytes hold, read from its magic bytes and never from its name or claimed
 * type. Null for anything that isn't one of `UploadMediaType`.
 *
 * Any type it returns is one file-type 21, and so Payload's upload check, names the same bytes: it
 * refuses JPEG-LS, 3GP, 3G2, HEIC, Matroska, CR2, NEF, ARW and DNG, which share a signature with a
 * type here, and an MP4, M4V, QuickTime or AVIF whose boxes don't tile the file. It is stricter than
 * file-type in places, never looser: a PNG needs IHDR first and image data (an APNG too), a TIFF its
 * first IFD whole inside the file, and a WebM its DocType inside the EBML header and within 256
 * elements. Each host still picks which of these types it takes:
 *
 * ```ts
 * const type = detectUploadMimeType(bytes)
 * if (!type || !acceptedTypes.includes(type)) throw unsupportedUpload()
 * ```
 */
export const detectUploadMimeType = (bytes: Uint8Array): UploadMediaType | null => {
  if (latin1(bytes, 4, 8) === 'ftyp') return isoType(bytes)

  const picture = detectImageMimeType(bytes) ?? detectGifMimeType(bytes)

  if (picture === 'image/png') return pngType(bytes)
  // JPEG-LS: a JPEG SOI followed by the SOF55 marker.
  if (picture === 'image/jpeg' && bytes[3] === 0xf7) return null
  // file-type reads a QuickTime box type at offset 4 before RIFF, so it names these QuickTime.
  if (picture === 'image/webp' && quicktimeBoxes.has(latin1(bytes, 4, 8))) return null
  if (picture) return picture
  if (detectVideoMimeType(bytes) === 'video/webm')
    return ebmlDocType(bytes) === 'webm' ? 'video/webm' : null

  return tiffType(bytes)
}
