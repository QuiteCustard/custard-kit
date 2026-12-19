import { describe, expect, it } from 'vitest'
import { detectUploadMimeType } from './upload-mime.js'
import {
  ebmlDocType,
  ebmlElement,
  ebmlFile,
  ebmlVoid,
  isoBox,
  isoFile,
  pngFile,
  tiffFile,
  webmFile,
} from './upload-bytes.fixture.js'

const bytes = (...values: number[]) => new Uint8Array(values)
const text = (value: string) => new TextEncoder().encode(value)

const jpeg = bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46)
const webp = bytes(...text('RIFF'), 0x24, 0, 0, 0, ...text('WEBPVP8 '))
const png = pngFile('IHDR', 'IDAT', 'IEND')
const apng = pngFile('IHDR', 'acTL', 'fcTL', 'IDAT', 'fcTL', 'fdAT', 'IEND')

const setUint32 = (source: Uint8Array, offset: number, value: number, littleEndian: boolean) => {
  const copy = new Uint8Array(source)

  new DataView(copy.buffer).setUint32(offset, value, littleEndian)

  return copy
}

describe('detectUploadMimeType', () => {
  it('reads each picture type from its bytes', () => {
    expect(detectUploadMimeType(jpeg)).toBe('image/jpeg')
    expect(detectUploadMimeType(png)).toBe('image/png')
    expect(detectUploadMimeType(apng)).toBe('image/apng')
    expect(detectUploadMimeType(webp)).toBe('image/webp')
    expect(detectUploadMimeType(text('GIF89a\x01\x00\x01\x00'))).toBe('image/gif')
    expect(detectUploadMimeType(text('GIF87a\x01\x00\x01\x00'))).toBe('image/gif')
    expect(detectUploadMimeType(tiffFile())).toBe('image/tiff')
    expect(detectUploadMimeType(tiffFile({ bigEndian: true }))).toBe('image/tiff')
    expect(detectUploadMimeType(isoFile('avif'))).toBe('image/avif')
    expect(detectUploadMimeType(isoFile('avis'))).toBe('image/avif')
  })

  it('reads each video type from its bytes', () => {
    expect(detectUploadMimeType(webmFile())).toBe('video/webm')
    expect(detectUploadMimeType(isoFile('qt  '))).toBe('video/quicktime')
  })

  it.each(['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'dash', 'mmp4'])(
    'reads the major brand %s as MP4',
    (brand) => {
      expect(detectUploadMimeType(isoFile(brand))).toBe('video/mp4')
    },
  )

  // file-type names these `video/x-m4v`, not MP4, and trims the brand, so `M4V ` is `M4V`.
  it.each(['M4V ', 'M4VH', 'M4VP'])('reads the major brand %s as M4V', (brand) => {
    expect(detectUploadMimeType(isoFile(brand))).toBe('video/x-m4v')
  })

  it('accepts a Buffer sliced from a larger pool at its own offset', () => {
    for (const sample of [png, apng, isoFile('isom'), webmFile(), tiffFile()]) {
      const pool = Buffer.alloc(sample.length + 40, 0xff)

      pool.set(sample, 23)

      expect(detectUploadMimeType(pool.subarray(23, 23 + sample.length))).toBe(
        detectUploadMimeType(sample),
      )
    }
  })

  it('is null for empty, short and unknown input', () => {
    expect(detectUploadMimeType(new Uint8Array())).toBeNull()
    expect(detectUploadMimeType(bytes(0xff))).toBeNull()
    expect(detectUploadMimeType(bytes(0xff, 0xd8))).toBeNull()
    expect(detectUploadMimeType(text('GIF8'))).toBeNull()
    expect(detectUploadMimeType(text('hello there'))).toBeNull()
    expect(detectUploadMimeType(text('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull()
  })

  // file-type reads a QuickTime box type at offset 4 before it reads RIFF, so these bytes are
  // `video/quicktime` to it whatever follows.
  it.each(['free', 'mdat', 'moov', 'wide'])('refuses a WebP whose size field reads %s', (box) => {
    expect(
      detectUploadMimeType(bytes(...text('RIFF'), ...text(box), ...text('WEBPVP8 '))),
    ).toBeNull()
  })

  // JPEG-LS opens with a JPEG SOI, then the SOF55 marker; file-type names it `image/jls`.
  it('refuses JPEG-LS', () => {
    expect(detectUploadMimeType(bytes(0xff, 0xd8, 0xff, 0xf7, 0, 0x0b))).toBeNull()
  })
})

describe('detectUploadMimeType on PNG', () => {
  it('refuses a PNG with no image data', () => {
    expect(detectUploadMimeType(pngFile('IHDR', 'IEND'))).toBeNull()
    expect(detectUploadMimeType(pngFile('IHDR'))).toBeNull()
  })

  // Every frame of this APNG is fdAT, so it has no default image: without its animation chunks it
  // is a PNG with no image data.
  it('refuses an APNG with no default image', () => {
    expect(detectUploadMimeType(pngFile('IHDR', 'acTL', 'fcTL', 'fdAT', 'IEND'))).toBeNull()
  })

  it('reads an acTL after the first IDAT as a still PNG, as file-type does', () => {
    expect(detectUploadMimeType(pngFile('IHDR', 'IDAT', 'acTL', 'IEND'))).toBe('image/png')
  })

  it('refuses a PNG whose first chunk is not IHDR', () => {
    expect(detectUploadMimeType(pngFile('tEXt', 'IHDR', 'IDAT'))).toBeNull()
    expect(detectUploadMimeType(pngFile('IDAT', 'IEND'))).toBeNull()
  })

  // file-type refuses the file at ANY IHDR that isn't 13 bytes long, not only the first.
  it('refuses an IHDR of the wrong length anywhere ahead of the image data', () => {
    const shortHeader = [0, 0, 0, 4, ...text('IHDR'), 0, 0, 0, 0, 0, 0, 0, 0]

    expect(
      detectUploadMimeType(bytes(...pngFile('IHDR').subarray(0, 8), ...shortHeader)),
    ).toBeNull()
    expect(
      detectUploadMimeType(
        bytes(...pngFile('IHDR', 'tEXt'), ...shortHeader, ...pngFile('IDAT').subarray(8)),
      ),
    ).toBeNull()
  })

  it('refuses a chunk that runs past the end before the image data', () => {
    expect(detectUploadMimeType(png.subarray(0, 40))).toBeNull()
    expect(detectUploadMimeType(png.subarray(0, 48))).toBeNull()
    expect(detectUploadMimeType(png.subarray(0, 49))).toBe('image/png')
  })

  it('refuses a PNG with a truncated or altered signature', () => {
    expect(detectUploadMimeType(png.subarray(0, 4))).toBeNull()
    expect(detectUploadMimeType(png.subarray(0, 8))).toBeNull()
    expect(detectUploadMimeType(bytes(...png.subarray(0, 7), 0, ...png.subarray(8)))).toBeNull()
  })

  // file-type stops after 512 chunks and calls the file a still PNG whatever follows, so an acTL
  // past that point would be an APNG to this sniff and a PNG to file-type.
  it('refuses an acTL past the first 512 chunks', () => {
    const fillers = (count: number) => new Array<string>(count).fill('tEXt')

    expect(detectUploadMimeType(pngFile('IHDR', ...fillers(510), 'acTL', 'IDAT'))).toBe(
      'image/apng',
    )
    expect(detectUploadMimeType(pngFile('IHDR', ...fillers(511), 'acTL', 'IDAT'))).toBeNull()
    expect(detectUploadMimeType(pngFile('IHDR', ...fillers(600), 'acTL', 'IDAT'))).toBeNull()
    expect(detectUploadMimeType(pngFile('IHDR', ...fillers(600), 'IDAT'))).toBe('image/png')
  })
})

describe('detectUploadMimeType on ISO base media', () => {
  // file-type names these `video/3gpp` and `video/3gpp2`.
  it.each(['3gp4', '3gp5', '3g2a', '3gge'])('refuses the 3GP brand %s', (brand) => {
    expect(detectUploadMimeType(isoFile(brand))).toBeNull()
  })

  // file-type reads the ftyp box only when the brand's first byte has bit 0x20 or 0x40 set, and
  // trims the brand after, so a NUL or whitespace control ahead of `M4V` is nothing to it.
  it.each([0x00, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1f, 0x80, 0x9f])(
    'refuses a major brand whose first byte is %i',
    (first) => {
      const brand = String.fromCharCode(first) + 'M4V'

      expect(detectUploadMimeType(isoFile(brand))).toBeNull()
    },
  )

  it('takes a brand that opens with a space, which file-type trims', () => {
    expect(detectUploadMimeType(isoFile(' M4V'))).toBe('video/x-m4v')
  })

  it.each(['heic', 'mif1', 'msf1', 'crx ', 'M4A ', 'xxxx'])(
    'refuses the brand %s, which is neither MP4 nor AVIF',
    (brand) => {
      expect(detectUploadMimeType(isoFile(brand))).toBeNull()
    },
  )

  // Payload refuses an ISO base media file whose boxes don't tile it exactly, after file-type.
  it('refuses boxes that do not tile the file', () => {
    const mp4 = isoFile('isom')

    expect(detectUploadMimeType(bytes(...mp4, 0))).toBeNull()
    expect(detectUploadMimeType(mp4.subarray(0, mp4.length - 1))).toBeNull()
    expect(detectUploadMimeType(isoFile('isom', [[0, 0, 0, 9, ...text('mdat')]]))).toBeNull()
    expect(detectUploadMimeType(isoFile('isom', [[0, 0, 0, 4, ...text('mdat')]]))).toBeNull()
  })

  it('refuses an ftyp box that is the only box', () => {
    const ftyp = isoBox('ftyp', [...text('isom'), 0, 0, 0, 0, ...text('isomiso2')])

    expect(ftyp.length).toBe(24)
    expect(detectUploadMimeType(bytes(...ftyp))).toBeNull()
  })

  it('refuses an ftyp box with a partial compatible brand', () => {
    const ftyp = isoBox('ftyp', [...text('isom'), 0, 0, 0, 0, ...text('is')])

    expect(detectUploadMimeType(bytes(...ftyp, ...isoBox('mdat')))).toBeNull()
  })

  it('refuses an ftyp box that declares size 0', () => {
    expect(detectUploadMimeType(setUint32(isoFile('isom'), 0, 0, false))).toBeNull()
  })

  it('takes a 64-bit box size that fits the file and refuses one that does not', () => {
    const wide = (size: number[]) => isoFile('isom', [[0, 0, 0, 1, ...text('mdat'), ...size]])

    expect(detectUploadMimeType(wide([0, 0, 0, 0, 0, 0, 0, 16]))).toBe('video/mp4')
    expect(detectUploadMimeType(wide([0, 0, 0, 0, 0, 0, 0, 17]))).toBeNull()
    expect(detectUploadMimeType(wide([0, 0, 0, 0, 0, 0, 0, 15]))).toBeNull()
    expect(detectUploadMimeType(wide([0x00, 0x20, 0, 0, 0, 0, 0, 16]))).toBeNull()
    expect(detectUploadMimeType(isoFile('isom', [[0, 0, 0, 1, ...text('mdat')]]))).toBeNull()
  })

  it('takes a last box of size 0, which runs to the end of the file', () => {
    expect(detectUploadMimeType(isoFile('isom', [[0, 0, 0, 0, ...text('mdat'), 1, 2, 3]]))).toBe(
      'video/mp4',
    )
  })

  // file-type tests offset-0 signatures before the ftyp box, and a first box of 256 bytes or more
  // puts a non-zero byte where some of them look.
  it('refuses an ftyp box of 256 bytes or more', () => {
    const brands = new Array<number[]>(62).fill([...text('isom')]).flat()
    const ftyp = isoBox('ftyp', [...text('isom'), 0, 0, 0, 0, ...brands])

    expect(ftyp.length).toBe(264)
    expect(detectUploadMimeType(bytes(...ftyp, ...isoBox('mdat')))).toBeNull()
  })

  // Payload stops counting at 10,000 boxes and refuses the file.
  it('takes 10,000 boxes and refuses 10,001', () => {
    const free = (count: number) => new Array<number[]>(count).fill(isoBox('free'))

    expect(detectUploadMimeType(isoFile('isom', free(9_999)))).toBe('video/mp4')
    expect(detectUploadMimeType(isoFile('isom', free(10_000)))).toBeNull()
  })
})

describe('detectUploadMimeType on EBML', () => {
  it('refuses Matroska and other DocTypes', () => {
    expect(detectUploadMimeType(ebmlFile(ebmlDocType('matroska')))).toBeNull()
    expect(detectUploadMimeType(ebmlFile(ebmlDocType('webmx')))).toBeNull()
    expect(detectUploadMimeType(ebmlFile(ebmlDocType('')))).toBeNull()
  })

  it('refuses a header with no DocType', () => {
    expect(detectUploadMimeType(ebmlFile(ebmlElement([0x42, 0x86], [1])))).toBeNull()
    expect(detectUploadMimeType(ebmlFile())).toBeNull()
  })

  it('cuts a DocType at its first NUL, as file-type does', () => {
    expect(detectUploadMimeType(ebmlFile(ebmlDocType([...text('webm'), 0, 0])))).toBe('video/webm')
    expect(detectUploadMimeType(ebmlFile(ebmlDocType([...text('webm'), 0, 0x41])))).toBe(
      'video/webm',
    )
  })

  // file-type removes a NUL and what follows with /\0.*$/, whose `.` stops at a line break, so the
  // cut fails and the DocType isn't `webm`. U+2028 is a line break too, spelt in UTF-8.
  it('refuses a DocType whose text after the NUL holds a line break', () => {
    expect(detectUploadMimeType(ebmlFile(ebmlDocType([...text('webm'), 0, 0x0a])))).toBeNull()
    expect(detectUploadMimeType(ebmlFile(ebmlDocType([...text('webm'), 0, 0x0d])))).toBeNull()
    expect(
      detectUploadMimeType(ebmlFile(ebmlDocType([...text('webm'), 0, 0xe2, 0x80, 0xa8]))),
    ).toBeNull()
  })

  // file-type decodes the DocType as UTF-8, which drops a leading byte order mark.
  it('reads a DocType as UTF-8, as file-type does', () => {
    expect(detectUploadMimeType(ebmlFile(ebmlDocType([0xef, 0xbb, 0xbf, ...text('webm')])))).toBe(
      'video/webm',
    )
  })

  it('refuses a DocType over 64 bytes', () => {
    const long = [...text('webm'), ...new Array<number>(61).fill(0)]

    expect(detectUploadMimeType(ebmlFile(ebmlDocType(long.slice(0, 64))))).toBe('video/webm')
    expect(detectUploadMimeType(ebmlFile(ebmlDocType(long)))).toBeNull()
  })

  it('refuses a header cut short inside its DocType', () => {
    const webm = webmFile()
    const docTypeEnd = webm.length - 5

    expect(detectUploadMimeType(webm.subarray(0, docTypeEnd))).toBe('video/webm')
    expect(detectUploadMimeType(webm.subarray(0, docTypeEnd - 1))).toBeNull()
    expect(detectUploadMimeType(webm.subarray(0, 4))).toBeNull()
    expect(detectUploadMimeType(webm.subarray(0, 6))).toBeNull()
  })

  // file-type reads at most 256 elements of the header looking for the DocType.
  it('finds a DocType that is the 256th element and refuses one past it', () => {
    const voids = (count: number) => new Array<number[]>(count).fill(ebmlVoid)

    expect(detectUploadMimeType(ebmlFile(...voids(255), ebmlDocType('webm')))).toBe('video/webm')
    expect(detectUploadMimeType(ebmlFile(...voids(256), ebmlDocType('webm')))).toBeNull()
    expect(detectUploadMimeType(ebmlFile(...voids(300), ebmlDocType('webm')))).toBeNull()
  })

  it('skips elements by their declared size', () => {
    const skipped = ebmlElement([0x42, 0xf7], [...text('webm')])

    expect(detectUploadMimeType(ebmlFile(skipped, ebmlDocType('webm')))).toBe('video/webm')
    expect(detectUploadMimeType(ebmlFile(skipped, ebmlDocType('matroska')))).toBeNull()
  })

  // file-type takes only the low six bytes of a seven- or eight-byte size.
  it('reads only the low six bytes of a long element size', () => {
    const longVoid = [0xec, 0x01, 0xff, 0, 0, 0, 0, 0, 0]

    expect(detectUploadMimeType(ebmlFile(longVoid, ebmlDocType('webm')))).toBe('video/webm')
  })

  it('refuses a DocType that sits past the end of the header', () => {
    const header = [0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x86, 0x81, 0x01]

    expect(detectUploadMimeType(bytes(...header, ...ebmlDocType('webm')))).toBeNull()
  })

  it('refuses an element whose ID or size opens with a zero byte', () => {
    expect(detectUploadMimeType(ebmlFile([0x00, 0x80], ebmlDocType('webm')))).toBeNull()
    expect(detectUploadMimeType(ebmlFile([0xec, 0x00, 0x80], ebmlDocType('webm')))).toBeNull()
    expect(detectUploadMimeType(bytes(0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x80))).toBeNull()
  })

  it('refuses an element whose size runs past the end of the file', () => {
    expect(detectUploadMimeType(ebmlFile([0xec, 0x40, 0xff], ebmlDocType('webm')))).toBeNull()
  })
})

describe('detectUploadMimeType on TIFF', () => {
  // file-type skips to the IFD and reads its entry count; past the end of the file it calls the
  // file nothing at all.
  it('refuses an IFD offset past the end of the file', () => {
    const tiff = tiffFile()

    expect(detectUploadMimeType(setUint32(tiff, 4, 10_000, true))).toBeNull()
    expect(detectUploadMimeType(setUint32(tiff, 4, tiff.length, true))).toBeNull()
    expect(detectUploadMimeType(setUint32(tiff, 4, tiff.length - 1, true))).toBeNull()
    expect(
      detectUploadMimeType(setUint32(tiffFile({ bigEndian: true }), 4, 10_000, false)),
    ).toBeNull()
  })

  it('refuses an IFD offset inside the 8-byte header', () => {
    for (const offset of [0, 4, 6, 7]) {
      expect(detectUploadMimeType(setUint32(tiffFile(), 4, offset, true))).toBeNull()
    }
  })

  it('refuses an IFD whose entries run past the end of the file', () => {
    const tiff = tiffFile({ tags: [256, 257] })
    const entriesEnd = 8 + 2 + 2 * 12

    expect(detectUploadMimeType(tiff.subarray(0, entriesEnd))).toBe('image/tiff')
    expect(detectUploadMimeType(tiff.subarray(0, entriesEnd - 1))).toBeNull()
    expect(detectUploadMimeType(tiff.subarray(0, 9))).toBeNull()
    expect(detectUploadMimeType(tiff.subarray(0, 4))).toBeNull()
  })

  it('takes an IFD further into the file', () => {
    expect(detectUploadMimeType(tiffFile({ ifdOffset: 200 }))).toBe('image/tiff')
    expect(detectUploadMimeType(tiffFile({ ifdOffset: 200, bigEndian: true }))).toBe('image/tiff')
  })

  // file-type names these camera raw formats, which share TIFF's header.
  it('refuses Canon CR2, which has `CR` after the header', () => {
    expect(detectUploadMimeType(tiffFile({ ifdOffset: 16, gap: [...text('CR'), 2, 0] }))).toBeNull()
  })

  it('refuses Nikon NEF by the two values after the header', () => {
    expect(detectUploadMimeType(tiffFile({ ifdOffset: 16, gap: [0x1c, 0, 0xfe, 0] }))).toBeNull()
    expect(detectUploadMimeType(tiffFile({ ifdOffset: 16, gap: [0x1f, 0, 0x0b, 0] }))).toBeNull()
    expect(
      detectUploadMimeType(tiffFile({ ifdOffset: 16, bigEndian: true, gap: [0, 0x1c, 0, 0xfe] })),
    ).toBeNull()
    expect(detectUploadMimeType(tiffFile({ ifdOffset: 16, gap: [0, 0x1c, 0, 0xfe] }))).toBe(
      'image/tiff',
    )
  })

  it('refuses Sony ARW and Adobe DNG by their IFD tags', () => {
    expect(detectUploadMimeType(tiffFile({ tags: [256, 50_341] }))).toBeNull()
    expect(detectUploadMimeType(tiffFile({ tags: [256, 50_706] }))).toBeNull()
    expect(detectUploadMimeType(tiffFile({ bigEndian: true, tags: [50_706] }))).toBeNull()
  })

  // file-type reads no tags from an IFD that claims more than 512, and calls it a TIFF.
  it('takes an IFD of more than 512 entries without reading them', () => {
    const tags = new Array<number>(513).fill(256)

    expect(detectUploadMimeType(tiffFile({ tags }))).toBe('image/tiff')
    expect(detectUploadMimeType(tiffFile({ tags: [...tags.slice(1), 50_706] }))).toBe('image/tiff')
    expect(detectUploadMimeType(tiffFile({ tags: [...tags.slice(2), 50_706] }))).toBeNull()
  })

  it('refuses BigTIFF and a wrong version', () => {
    const bigTiff = new Uint8Array(tiffFile())

    bigTiff[2] = 43

    expect(detectUploadMimeType(bigTiff)).toBeNull()
    expect(detectUploadMimeType(bytes(...text('II'), 0, 42, ...tiffFile().subarray(4)))).toBeNull()
    expect(detectUploadMimeType(bytes(...text('MI'), ...tiffFile().subarray(2)))).toBeNull()
  })
})
