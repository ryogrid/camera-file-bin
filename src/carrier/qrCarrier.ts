/**
 * QR carrier (default) — `02-sender-design.md` §5.2, `06` §3.1.
 *
 * Encoded with the `qrcode` npm package via `QRCode.create` with an
 * explicit byte-mode segment: the raw frame bytes are carried
 * verbatim, with none of the string transcoding (or base64) the old
 * implementation needed. The module matrix is taken from the create
 * result, so rendering is a pure canvas paint — no DOM churn.
 *
 * Robustness mapping (`02` §5.1, `01` §9.1): high → Q, medium → M,
 * low → L. EC-H is never used (`06` §3.1). META frames reach EC-Q —
 * as `01` §4.1 mandates regardless of profile — by the sender
 * passing `META_ROBUSTNESS` ('high') for them.
 */

import { create as createQRCode } from 'qrcode';
import {
  CarrierCapacityError,
  createRenderable,
  type CarrierEncoder,
  type CarrierEncodeOptions,
  type CarrierRenderable,
  type CarrierRobustness,
} from './carrier';

/** QR's mandatory quiet zone, in modules per side (ISO/IEC 18004). */
export const QR_QUIET_ZONE_MODULES = 4;

const EC_LEVEL_BY_ROBUSTNESS = {
  high: 'Q',
  medium: 'M',
  low: 'L',
} as const satisfies Record<CarrierRobustness, 'Q' | 'M' | 'L'>;

class QrCarrierEncoder implements CarrierEncoder {
  readonly id = 'qr';
  readonly displayName = 'QR Code';
  readonly framesPerShowing = 1 as const;

  encode(
    bytes: Uint8Array,
    opts: CarrierEncodeOptions,
  ): Promise<CarrierRenderable> {
    const errorCorrectionLevel = EC_LEVEL_BY_ROBUSTNESS[opts.robustness];
    let qr;
    try {
      qr = createQRCode([{ data: bytes, mode: 'byte' }], {
        errorCorrectionLevel,
      });
    } catch (cause) {
      // `qrcode` throws when the payload exceeds version 40 at the
      // requested level. The profile constants keep us far below
      // that, so reaching this means a programming error upstream —
      // surface it as the design's capacity error, never truncate.
      throw new CarrierCapacityError(
        `QR Code cannot hold ${bytes.length} bytes at EC level ${errorCorrectionLevel}`,
        cause,
      );
    }
    const size = qr.modules.size;
    // `modules.data` is row-major with 1 = dark, 0 = light. Copy it:
    // the matrix must not alias the library's internal buffer.
    const modules = new Uint8Array(qr.modules.data);
    return Promise.resolve(
      createRenderable(this.id, { size, modules }, QR_QUIET_ZONE_MODULES),
    );
  }
}

export const qrCarrierEncoder: CarrierEncoder = new QrCarrierEncoder();
export default qrCarrierEncoder;
