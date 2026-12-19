import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseMineCatalog, resolveAssessmentTarget } from '../../src/services/roof-water-warning/mine-catalog.ts'

export const catalogFile = fileURLToPath(new URL('../../mines.yaml', import.meta.url))
export const catalog = parseMineCatalog(readFileSync(catalogFile, 'utf8'))
export const hongliu = resolveAssessmentTarget(catalog, 'I040206', 'hongliu')
export const staticConfig = hongliu.static!
export const staticFiles = staticConfig.files
export const dynamicConfig = hongliu.dynamic!
