import { setImmediate as yieldTurn } from 'node:timers/promises'

// 边界几何
export type XY = [easting: number, northing: number]

export type GridLayout = { origin: XY; step: XY; columns: number; rows: number }

export type Bounds = { xmin: number; ymin: number; xmax: number; ymax: number }

export function polygonArea(points: XY[]): number {
  const origin = points[0]
  return Math.abs(points.reduce((sum, point, i) => sum + cross(origin, point, points[(i + 1) % points.length]), 0)) / 2
}

export const cross = (a: XY, b: XY, c: XY) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
const onSegment = (a: XY, b: XY, p: XY) =>
  Math.min(a[0], b[0]) - 1e-7 <= p[0] &&
  p[0] <= Math.max(a[0], b[0]) + 1e-7 &&
  Math.min(a[1], b[1]) - 1e-7 <= p[1] &&
  p[1] <= Math.max(a[1], b[1]) + 1e-7
function intersects(a: XY, b: XY, c: XY, d: XY): boolean {
  const ab1 = cross(a, b, c)
  const ab2 = cross(a, b, d)
  const cd1 = cross(c, d, a)
  const cd2 = cross(c, d, b)
  if (
    ((ab1 > 1e-7 && ab2 < -1e-7) || (ab1 < -1e-7 && ab2 > 1e-7)) &&
    ((cd1 > 1e-7 && cd2 < -1e-7) || (cd1 < -1e-7 && cd2 > 1e-7))
  ) {
    return true
  }
  return (
    (Math.abs(ab1) <= 1e-7 && onSegment(a, b, c)) ||
    (Math.abs(ab2) <= 1e-7 && onSegment(a, b, d)) ||
    (Math.abs(cd1) <= 1e-7 && onSegment(c, d, a)) ||
    (Math.abs(cd2) <= 1e-7 && onSegment(c, d, b))
  )
}
export function validPolygon(points: XY[]): boolean {
  if (
    points.length < 3 ||
    points.some(p => !Number.isFinite(p[0]) || !Number.isFinite(p[1])) ||
    polygonArea(points) <= 1e-6
  ) {
    return false
  }
  if (new Set(points.map(p => p.join(','))).size !== points.length) {
    return false
  }
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      if (j === i + 1 || (i === 0 && j === points.length - 1)) {
        continue
      }
      if (
        intersects(
          points[i],
          points[(i + 1) % points.length],
          points[j],
          points[(j + 1) % points.length],
        )
      ) {
        return false
      }
    }
  }
  return true
}

export function inside(x: number, y: number, polygon: XY[]): boolean {
  let found = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i]
    const [xj, yj] = polygon[j]
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      found = !found
    }
  }
  return found
}

export function bounds(points: XY[]): Bounds {
  return points.reduce(({ xmin, xmax, ymin, ymax }, [x, y]) => ({
    xmin: Math.min(xmin, x), xmax: Math.max(xmax, x), ymin: Math.min(ymin, y), ymax: Math.max(ymax, y),
  }), { xmin: Infinity, xmax: -Infinity, ymin: Infinity, ymax: -Infinity })
}

export function contains(point: XY, polygon: XY[]): boolean {
  return inside(...point, polygon) || polygon.some((a, i) => {
    const b = polygon[(i + 1) % polygon.length]
    return Math.abs(cross(a, b, point)) <= 1e-7 && onSegment(a, b, point)
  })
}

export function containedPolygon(inner: XY[], outer: XY[]): boolean {
  return inner.every((a, i) => {
    const b = inner[(i + 1) % inner.length]
    return contains(a, outer) && contains([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], outer) &&
      !outer.some((c, j) => {
        const d = outer[(j + 1) % outer.length]
        return cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0
      })
  })
}

export function polygonsOverlap(a: XY[], b: XY[]): boolean {
  return contains(a[0], b) || contains(b[0], a) ||
    a.some((p, i) => b.some((q, j) => intersects(p, a[(i + 1) % a.length], q, b[(j + 1) % b.length])))
}

/** 用直线半平面裁剪。凹多边形分离时，裁剪线上的往返边在面积积分中相消。 */
export function clipPolygon(points: XY[], distance: (point: XY) => number): XY[] {
  const clipped: XY[] = []
  let previous = points.at(-1)
  if (!previous) return clipped
  let before = distance(previous)
  for (const point of points) {
    const after = distance(point)
    if ((before < 0) !== (after < 0)) {
      const fraction = before / (before - after)
      clipped.push([
        previous[0] + fraction * (point[0] - previous[0]),
        previous[1] + fraction * (point[1] - previous[1]),
      ])
    }
    if (after >= 0) clipped.push(point)
    previous = point
    before = after
  }
  return clipped
}

function interiorPoint(points: XY[], center: XY): XY {
  if (inside(...center, points)) return center
  // 边缘网格的中心可能在边界外。用位于截面交点之间的点作为计算位置。
  const ordinates = [...new Set(points.map(p => p[1]))].sort((a, b) => a - b)
  let longest = 0
  let at = points[0]
  for (let j = 1; j < ordinates.length; j++) {
    const y = (ordinates[j - 1] + ordinates[j]) / 2
    const crossings: number[] = []
    for (let i = 0; i < points.length; i++) {
      const [a, b] = [points[i], points[(i + 1) % points.length]]
      if ((a[1] > y) !== (b[1] > y)) crossings.push(a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]))
    }
    crossings.sort((a, b) => a - b)
    for (let i = 1; i < crossings.length; i += 2) {
      const width = crossings[i] - crossings[i - 1]
      if (width > longest) {
        longest = width
        at = [(crossings[i] + crossings[i - 1]) / 2, y]
      }
    }
  }
  return at
}

export function gridLayout(b: Bounds, nodes: number, spacing?: number): GridLayout {
  const step: XY = spacing === undefined
    ? [(b.xmax - b.xmin) / (nodes - 1), (b.ymax - b.ymin) / (nodes - 1)]
    : [spacing, spacing]
  return {
    origin: spacing === undefined ? [b.xmin - step[0] / 2, b.ymin - step[1] / 2] : [b.xmin, b.ymin],
    step,
    columns: spacing === undefined ? nodes : Math.ceil((b.xmax - b.xmin) / spacing),
    rows: spacing === undefined ? nodes : Math.ceil((b.ymax - b.ymin) / spacing),
  }
}

export async function gridCells(
  grid: GridLayout, boundary: XY[], signal: AbortSignal, coverage: ((p: XY) => number)[] = [],
) {
  const { origin, step, columns, rows } = grid
  const cells: { index: number; calculationPoint: XY; clippedAreaM2: number; coveredAreaM2: number }[] = []
  for (let j = 0; j < rows; j++) {
    signal.throwIfAborted()
    const ymin = origin[1] + j * step[1]
    const ymax = origin[1] + (j + 1) * step[1]
    const strip = clipPolygon(clipPolygon(boundary, p => p[1] - ymin), p => ymax - p[1])
    for (let i = 0; i < columns && strip.length; i++) {
      const xmin = origin[0] + i * step[0]
      const xmax = origin[0] + (i + 1) * step[0]
      const shape = clipPolygon(clipPolygon(strip, p => p[0] - xmin), p => xmax - p[0])
      const area = polygonArea(shape)
      if (area <= 1e-9) continue
      const covered = coverage.reduce(clipPolygon, shape)
      const coveredArea = coverage.length ? polygonArea(covered) : area
      const center: XY = [(xmin + xmax) / 2, (ymin + ymax) / 2]
      cells.push({
        index: j * columns + i, clippedAreaM2: area, coveredAreaM2: coveredArea,
        calculationPoint: interiorPoint(coveredArea > 1e-9 ? covered : shape, center),
      })
    }
    await yieldTurn()
  }
  return cells
}
