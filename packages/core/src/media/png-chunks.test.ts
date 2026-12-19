import { describe, expect, it } from 'vitest'
import { pngChunks } from './png-chunks.js'
import { pngChunk, pngFile, pngSignature } from './upload-bytes.fixture.js'

describe('pngChunks', () => {
  it('lists every whole chunk in file order with its bounds', () => {
    expect(pngChunks(pngFile('IHDR', 'IDAT', 'IEND'))).toEqual([
      { type: 'IHDR', length: 13, start: 8, end: 33 },
      { type: 'IDAT', length: 4, start: 33, end: 49 },
      { type: 'IEND', length: 4, start: 49, end: 65 },
    ])
  })

  it('stops at IEND', () => {
    expect(pngChunks(pngFile('IHDR', 'IEND', 'IDAT')).map((chunk) => chunk.type)).toEqual([
      'IHDR',
      'IEND',
    ])
  })

  it('leaves out a chunk that runs past the end, and everything after it', () => {
    const whole = pngFile('IHDR', 'IDAT', 'IEND')

    expect(pngChunks(whole.subarray(0, 48)).map((chunk) => chunk.type)).toEqual(['IHDR'])
    expect(pngChunks(whole.subarray(0, 40)).map((chunk) => chunk.type)).toEqual(['IHDR'])
  })

  // A length with the top bit set is negative as the signed 32-bit value PNG readers take it for.
  it('stops at a chunk whose length is over 2^31 - 1', () => {
    const bytes = new Uint8Array([
      ...pngSignature,
      ...pngChunk('IHDR'),
      ...[0x80, 0, 0, 0, 0x49, 0x44, 0x41, 0x54, 0, 0, 0, 0],
    ])

    expect(pngChunks(bytes).map((chunk) => chunk.type)).toEqual(['IHDR'])
  })

  it('is empty without the whole eight-byte signature', () => {
    expect(pngChunks(new Uint8Array())).toEqual([])
    expect(pngChunks(new Uint8Array(pngSignature.slice(0, 4)))).toEqual([])
    expect(
      pngChunks(new Uint8Array([...pngSignature.slice(0, 7), 0, ...pngChunk('IHDR')])),
    ).toEqual([])
    expect(pngChunks(new Uint8Array(pngSignature))).toEqual([])
  })

  it('reads a Buffer sliced from a larger pool at its own offset', () => {
    const pool = Buffer.alloc(100, 0xff)
    const png = pngFile('IHDR', 'IDAT')

    pool.set(png, 17)

    expect(pngChunks(pool.subarray(17, 17 + png.length)).map((chunk) => chunk.type)).toEqual([
      'IHDR',
      'IDAT',
    ])
  })
})
