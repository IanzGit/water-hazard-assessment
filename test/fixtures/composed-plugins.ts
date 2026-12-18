/** 仅供组合验收，不改写应用的生产启用清单。 */
import { plugins as production } from '../../../../application/plugins.ts'
import { createPlugin } from '../../src/index.ts'
export const plugins = [
  ...production.filter(plugin => plugin.directory !== 'plugins/water-hazard-assessment'),
  { directory: 'plugins/water-hazard-assessment', build: 'scripts/build.mjs', load: createPlugin },
]
