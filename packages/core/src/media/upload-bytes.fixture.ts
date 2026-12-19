const ascii = (value: string) => [...value].map((character) => character.charCodeAt(0))

const uint32 = (value: number) => [
  (value >>> 24) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
]

export const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/** One PNG chunk: its declared length, its type and that many data bytes, then a zero CRC. */
export const pngChunk = (type: string, length = type === 'IHDR' ? 13 : 4) => [
  ...uint32(length),
  ...ascii(type),
  ...new Array<number>(length).fill(0),
  0,
  0,
  0,
  0,
]

/** A PNG holding the named chunks in order, each with zeroed data. */
export const pngFile = (...types: string[]) =>
  new Uint8Array([...pngSignature, ...types.flatMap((type) => pngChunk(type))])

/** An ISO base media box: a 32-bit size, the type, then the payload. */
export const isoBox = (type: string, payload: number[] = []) => [
  ...uint32(8 + payload.length),
  ...ascii(type),
  ...payload,
]

/**
 * An ISO base media file whose boxes tile it: an `ftyp` box with the major brand, a minor version
 * and one compatible brand, then the rest (an empty `mdat` box by default).
 */
export const isoFile = (brand: string, rest: number[][] = [isoBox('mdat')]) =>
  new Uint8Array([
    ...isoBox('ftyp', [...ascii(brand), 0, 0, 0, 0, ...ascii(brand)]),
    ...rest.flat(),
  ])

/** An EBML element with a one-byte size: the ID bytes, the size, then the payload. */
export const ebmlElement = (id: number[], payload: number[]) => [
  ...id,
  0x80 | payload.length,
  ...payload,
]

export const ebmlDocType = (docType: string | number[]) =>
  ebmlElement([0x42, 0x82], typeof docType === 'string' ? ascii(docType) : docType)

/** A Void element with no payload. */
export const ebmlVoid = ebmlElement([0xec], [])

/**
 * An EBML file: the header element (its size an eight-byte vint, so any number of children fit),
 * holding `children`, then a Segment element.
 */
export const ebmlFile = (...children: number[][]) => {
  const body = children.flat()
  const size = [0x01, 0, 0, 0, ...uint32(body.length)]

  return new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...size, ...body, 0x18, 0x53, 0x80, 0x67, 0x80])
}

/** A WebM header: EBMLVersion then DocType `webm`. */
export const webmFile = () => ebmlFile(ebmlElement([0x42, 0x86], [1]), ebmlDocType('webm'))

type TiffOptions = {
  bigEndian?: boolean
  ifdOffset?: number
  tags?: number[]
  /** Bytes between the 8-byte header and the IFD; zeros unless given. */
  gap?: number[]
}

/** A TIFF: the 8-byte header, then an IFD at `ifdOffset` holding one 12-byte entry per tag ID. */
export const tiffFile = ({
  bigEndian = false,
  ifdOffset = 8,
  tags = [256],
  gap,
}: TiffOptions = {}) => {
  const bytes = new Uint8Array(ifdOffset + 2 + tags.length * 12 + 4)
  const view = new DataView(bytes.buffer)
  const littleEndian = !bigEndian

  bytes.set(bigEndian ? ascii('MM') : ascii('II'), 0)
  view.setUint16(2, 42, littleEndian)
  view.setUint32(4, ifdOffset, littleEndian)

  if (gap) bytes.set(gap, 8)

  view.setUint16(ifdOffset, tags.length, littleEndian)
  tags.forEach((tag, index) => view.setUint16(ifdOffset + 2 + index * 12, tag, littleEndian))

  return bytes
}
