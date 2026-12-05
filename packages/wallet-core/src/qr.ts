/**
 * QR codes for the receive screens (extension popup, site): the private address (198 characters) as an SVG path, no
 * DOM and no canvas here, so the popup can draw it with createElementNS and the site with a React <path>.
 * qrcode-generator (MIT, no dependencies) does the encoding.
 */
import qrcode from 'qrcode-generator'

/** dark modules of the QR code of `text` as one SVG path (unit squares), plus the side length including a 4-module margin */
export function qrSvgPath(text: string, ecc: 'L' | 'M' | 'Q' | 'H' = 'M'): { size: number; d: string } {
  const q = qrcode(0, ecc)
  q.addData(text, 'Byte')
  q.make()
  const n = q.getModuleCount()
  const margin = 4
  let d = ''
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += `M${c + margin} ${r + margin}h1v1h-1z`
  }
  return { size: n + 2 * margin, d }
}
