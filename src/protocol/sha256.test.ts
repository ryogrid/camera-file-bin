import { describe, expect, it } from 'vitest'
import { Sha256Stream, bytesToHex, sha256, sha256Hex } from './sha256'
import { mulberry32, randomBytes } from './testUtils'

const enc = new TextEncoder()

function streamHex(chunks: Uint8Array[]): string {
  const stream = new Sha256Stream()
  for (const chunk of chunks) stream.update(chunk)
  return stream.digestHex()
}

describe('sha256', () => {
  it('matches the standard "abc" vector', () => {
    expect(bytesToHex(sha256(enc.encode('abc')))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
  })

  it('matches the empty-input vector', () => {
    expect(bytesToHex(sha256(new Uint8Array(0)))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
  })

  it('matches the 56-byte padding-boundary vector', () => {
    const input = enc.encode(
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
    )
    expect(input.length).toBe(56)
    expect(bytesToHex(sha256(input))).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    )
  })

  it('matches the 1,000,000 × "a" vector', () => {
    const input = new Uint8Array(1_000_000).fill(0x61)
    expect(bytesToHex(sha256(input))).toBe(
      'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
    )
  })

  it('streamed and one-shot hashing agree on awkward chunk splits', () => {
    const rand = mulberry32(0x5eed)
    const data = randomBytes(rand, 10_000)
    const expected = bytesToHex(sha256(data))
    // Random split points.
    const chunks: Uint8Array[] = []
    let offset = 0
    while (offset < data.length) {
      const take = 1 + Math.floor(rand() * 300)
      chunks.push(data.subarray(offset, offset + take))
      offset += take
    }
    expect(streamHex(chunks)).toBe(expected)
    // One byte at a time over a smaller input (exercises the buffer path).
    const small = data.subarray(0, 500)
    const bytewise: Uint8Array[] = []
    for (let i = 0; i < small.length; i++) bytewise.push(small.subarray(i, i + 1))
    expect(streamHex(bytewise)).toBe(bytesToHex(sha256(small)))
    // Empty updates are harmless.
    expect(streamHex([new Uint8Array(0), data, new Uint8Array(0)])).toBe(expected)
  })

  it('digest() raw bytes agree with digestHex()', () => {
    const stream = new Sha256Stream()
    stream.update(enc.encode('camera-file-bin'))
    const raw = stream.digest()
    expect(raw.length).toBe(32)
    const stream2 = new Sha256Stream()
    stream2.update(enc.encode('camera-file-bin'))
    expect(bytesToHex(raw)).toBe(stream2.digestHex())
  })

  it('sha256Hex (WebCrypto one-shot) agrees with the pure-TS form', async () => {
    const rand = mulberry32(42)
    const data = randomBytes(rand, 4097)
    await expect(sha256Hex(data)).resolves.toBe(bytesToHex(sha256(data)))
    await expect(sha256Hex(enc.encode('abc'))).resolves.toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
  })

  it('update after digest throws', () => {
    const stream = new Sha256Stream()
    stream.update(enc.encode('x'))
    stream.digest()
    expect(() => stream.update(enc.encode('y'))).toThrow()
  })
})
