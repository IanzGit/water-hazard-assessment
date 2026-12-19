import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { staticConfig, staticFiles } from './mine-catalog.ts'

export const easting = 36390233.9
const north = 4_200_000
export const thicknessFile = staticConfig.workface!.thicknessFile
const rectangle = (minX: number, maxX: number, minY: number, maxY: number) => [
  [easting + minX, north + minY], [easting + maxX, north + minY],
  [easting + maxX, north + maxY], [easting + minX, north + maxY],
]

export const mine = rectangle(-120, 100, -90, 90)
export const face = rectangle(-80, 0, -30, 30)
export const fixtureSamples = '编号,X,Y,q\n' + [
  ['A', -100, -60, 0.05], ['B', -40, 40, 0.10], ['C', 40, -60, 0.18], ['D', 70, 65, 0.19],
].map(([id, x, y, value]) => `${id},${north + Number(y)},${easting + Number(x)},${value}`).join('\n')

export function facesCsv(target = 'I040206', shape = face) {
  return '工作面编号,顶点序号,X,Y\n' + [
    ...shape.map((point, i) => [target, i + 1, ...point].join(',')),
    ...rectangle(30, 50, -25, 30).map((point, i) => ['OTHER', i + 1, ...point].join(',')),
  ].join('\n')
}

export async function csvFixture(t: { after(callback: () => Promise<void>): void }, overrides: Record<string, string> = {}) {
  const directory = await mkdtemp(join(tmpdir(), '水害 CSV 夹具-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const contents = {
    [staticFiles.boundary]: '点号,X,Y\n' + mine.map((point, i) => [i + 1, ...point].join(',')).reverse().join('\n'),
    [staticFiles.faces]: facesCsv(),
    [staticFiles.richness]: fixtureSamples,
    [thicknessFile]: [
      '回采进尺(m),位置横坐标Y,煤厚/采高(m)',
      `0,${easting},5.07`, `40,${easting - 40},2.05`, `80,${easting - 80},4.13`,
    ].join('\n'),
    ...overrides,
  }
  await Promise.all(Object.entries(contents).map(async ([file, content]) => {
    const path = join(directory, file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '\uFEFF' + content)
  }))
  return directory
}
