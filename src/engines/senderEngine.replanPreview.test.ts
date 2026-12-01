/**
 * Regression test: replan()'s META-preview continuation is
 * sequence-guarded exactly like loadFile()'s. Two rapid replans
 * whose preview encodes resolve out of order must leave the latest
 * plan's renderable on the stage — a superseded plan's META
 * renderable encodes the old session ID, so letting it win would
 * show a stale META preview in the ready state.
 *
 * The carrier layer is mocked with a deferred encoder so the test
 * controls encode resolution order; everything else (schedule,
 * META encoding, session IDs) is the real code.
 */

import { describe, expect, it, vi } from 'vitest'
import type {
  CarrierEncoder,
  CarrierRenderable,
} from '../carrier/carrier'
import { SenderEngine } from './senderEngine'

interface PendingEncode {
  resolve: (r: CarrierRenderable) => void
}

const pending = vi.hoisted(() => ({ encodes: [] as PendingEncode[] }))

vi.mock('../carrier/carrier', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../carrier/carrier')>()
  const encoder: CarrierEncoder = {
    id: 'qr',
    displayName: 'Fake QR',
    framesPerShowing: 1,
    encode: () =>
      new Promise<CarrierRenderable>((resolve) => {
        pending.encodes.push({ resolve })
      }),
  }
  return {
    ...original,
    createCarrierEncoder: async () => encoder,
  }
})

/** A renderable distinguishable by identity (and by `modules`). */
function fakeRenderable(tag: number): CarrierRenderable {
  return {
    carrierId: 'qr',
    modules: tag,
    quietZoneModules: 4,
    matrix: { size: 1, modules: new Uint8Array(1) },
    draw: () => {},
  }
}

function makeFile(size: number, name = 'replan.bin'): File {
  const bytes = new Uint8Array(size)
  for (let i = 0; i < size; i++) bytes[i] = (i * 31) & 0xff
  return new File([bytes], name, { type: 'application/octet-stream' })
}

/** Let queued promise continuations run to completion. */
async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0))
  await new Promise((r) => setTimeout(r, 0))
}

describe('SenderEngine replan META preview (sequence guard)', () => {
  it('a superseded replan cannot overwrite the META preview', async () => {
    pending.encodes.length = 0
    const engine = new SenderEngine()
    await engine.loadFile(makeFile(5_000))
    // loadFile's preview encode is in flight; resolve it.
    await vi.waitFor(() => expect(pending.encodes.length).toBe(1))
    const r0 = fakeRenderable(1000)
    pending.encodes[0].resolve(r0)
    await flush()
    expect(engine.getCurrentFrame()?.renderable).toBe(r0)

    // Two rapid replans (profile flip-flops): each starts a new
    // preview encode for its own plan/session.
    engine.setProfile('fast')
    engine.setProfile('balanced')
    await vi.waitFor(() => expect(pending.encodes.length).toBe(3))
    const r1 = fakeRenderable(1001) // first replan's renderable (stale)
    const r2 = fakeRenderable(1002) // second replan's renderable (current)

    // Resolve out of order: the current plan's encode first.
    pending.encodes[2].resolve(r2)
    await flush()
    expect(engine.getCurrentFrame()?.renderable).toBe(r2)

    // The stale encode resolves late: its continuation must not
    // clobber the current plan's preview.
    pending.encodes[1].resolve(r1)
    await flush()
    expect(engine.getCurrentFrame()?.renderable).toBe(r2)
    engine.dispose()
  })
})
