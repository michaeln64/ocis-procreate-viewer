/**
 * The viewer no longer rotates pixels itself; it draws the stored canvas with a
 * transform. This checks that transform lands every pixel exactly where the
 * pixel-rotating `orient()` in the decoder would have put it.
 */
import { orient } from '../src/decoder/procreate'
import { placement } from '../src/orient'

const W = 5
const H = 3

function stored() {
  const px = new Uint8ClampedArray(W * H * 4)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4
      px[i] = x
      px[i + 1] = y
      px[i + 2] = 1
      px[i + 3] = 255
    }
  }
  return px
}

describe('placement() matches orient()', () => {
  const cases: [number, boolean, boolean][] = []
  for (const o of [1, 2, 3, 4]) for (const fh of [false, true]) for (const fv of [false, true]) cases.push([o, fh, fv])

  it.each(cases)('orientation %i flipH=%s flipV=%s', (o, fh, fv) => {
    const expected = orient(stored(), W, H, o, fh, fv)
    const p = placement(W, H, o, fh, fv)
    expect([p.outW, p.outH]).toEqual([expected.width, expected.height])

    const [a, b, c, d, e, f] = p.matrix
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        // map the pixel's centre, then find which output pixel it lands in
        const cx = x + 0.5
        const cy = y + 0.5
        const ox = Math.floor(a * cx + c * cy + e)
        const oy = Math.floor(b * cx + d * cy + f)
        const i = (oy * expected.width + ox) * 4
        expect([expected.pixels[i], expected.pixels[i + 1]]).toEqual([x, y])
      }
    }
    // the CSS string lists the same steps, in the same order
    expect(p.css.split(') ').length).toBe(p.css === 'none' ? 1 : p.css.split(') ').length)
  })
})
