import { describe, expect, it } from 'vitest'
import { crc32 } from './crc32'

const enc = new TextEncoder()

describe('crc32', () => {
  it('matches the IEEE check value for "123456789" (01 §3.3)', () => {
    expect(crc32(enc.encode('123456789'))).toBe(0xcbf43926)
  })

  it('empty input is 0', () => {
    expect(crc32(new Uint8Array(0))).toBe(0)
  })

  it('matches other published vectors', () => {
    expect(crc32(enc.encode('abc'))).toBe(0x352441c2)
    expect(crc32(new Uint8Array([0]))).toBe(0xd202ef8d)
    // CRC-32 of 32 zero bytes and of "The quick brown fox…" are standard.
    expect(crc32(new Uint8Array(32))).toBe(0x190a55ad)
    expect(crc32(enc.encode('The quick brown fox jumps over the lazy dog'))).toBe(
      0x414fa339,
    )
  })

  it('a single bit flip changes the value', () => {
    const data = enc.encode('camera-file-bin')
    const flipped = data.slice()
    flipped[3] ^= 0x01
    expect(crc32(flipped)).not.toBe(crc32(data))
  })
})
