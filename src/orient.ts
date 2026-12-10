/**
 * How to place Procreate's stored (unrotated) canvas on screen.
 *
 * Procreate keeps the pixels unrotated and records the rotation/flips in the
 * document. Rather than rewriting every pixel into a rotated buffer, we draw
 * the stored canvas and apply the same transform in CSS (for display) and on
 * a 2D context (for export).
 */

/** Affine matrix in the CSS/canvas convention: x' = a·x + c·y + e, y' = b·x + d·y + f */
export type Matrix = [number, number, number, number, number, number]

export interface Placement {
  /** Oriented size on screen */
  outW: number
  outH: number
  /** Value for the canvas element's CSS `transform` (origin top-left) */
  css: string
  /** Same transform as a matrix, for `ctx.setTransform` / `ctx.transform` */
  matrix: Matrix
}

const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5]
]

/**
 * @param w stored canvas width (what the canvas element is sized to)
 * @param h stored canvas height
 * @param o orientation: 1 upright, 2 = 180°, 3 = rotated 90° counter-clockwise, 4 = 90° clockwise
 */
export function placement(w: number, h: number, o: number, flipH: boolean, flipV: boolean): Placement {
  const rotated = o === 3 || o === 4
  const outW = rotated ? h : w
  const outH = rotated ? w : h

  // Each step is {css, matrix}; listed in CSS order, i.e. the LAST one is applied first.
  const steps: { css: string; m: Matrix }[] = []
  // flips act in screen space, so they come first in CSS order (applied last)
  if (rotated ? flipV : flipH) steps.push({ css: `translate(${outW}px, 0) scale(-1, 1)`, m: [-1, 0, 0, 1, outW, 0] })
  if (rotated ? flipH : flipV) steps.push({ css: `translate(0, ${outH}px) scale(1, -1)`, m: [1, 0, 0, -1, 0, outH] })
  if (o === 3) steps.push({ css: `translate(0, ${w}px) rotate(-90deg)`, m: [0, -1, 1, 0, 0, w] })
  else if (o === 4) steps.push({ css: `translate(${h}px, 0) rotate(90deg)`, m: [0, 1, -1, 0, h, 0] })
  else if (o === 2) steps.push({ css: `translate(${w}px, ${h}px) rotate(180deg)`, m: [-1, 0, 0, -1, w, h] })

  let matrix: Matrix = [1, 0, 0, 1, 0, 0]
  for (const s of steps) matrix = multiply(matrix, s.m)
  return { outW, outH, css: steps.map((s) => s.css).join(' ') || 'none', matrix }
}
