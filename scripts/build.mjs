import { build } from 'esbuild'
import { copyFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { staticConfig, staticDataFolder, staticFiles, staticSourceFolder } from '../src/services/roof-water-warning/config.ts'

// 插件内 data/ 是默认维护源，构建复制到 dist，部署包沿用现有插件打包机制。
async function stageStaticData(root, source) {
  const directory = source ?? resolve(root, staticSourceFolder)
  const available = await readdir(directory).catch(error => {
    if (error.code !== 'ENOENT' || source !== undefined) throw error
    return []
  })
  const files = new Set([...Object.values(staticFiles), ...Object.values(staticConfig.workfaces).map(face => face.thicknessFile)])
  const target = join(root, staticDataFolder)
  if (resolve(directory) === resolve(target)) throw new Error('静态 CSV 维护目录须独立于构建产物')
  if (!available.length) {
    console.warn('[water-hazard-assessment] 未找到静态 CSV 维护目录；请在交付构建提供 WATER_HAZARD_STATIC_DATA_DIR')
  }
  await mkdir(target, { recursive: true })
  for (const file of files) {
    if (available.includes(file)) await copyFile(join(directory, file), join(target, file))
    else {
      await rm(join(target, file), { force: true })
      if (available.length) console.warn('[water-hazard-assessment] 未找到静态 CSV：' + file)
    }
  }
}

export async function buildPlugin(root, { staticDataDir = process.env.WATER_HAZARD_STATIC_DATA_DIR } = {}) {
  await stageStaticData(root, staticDataDir)
  const server = {
    absWorkingDir: root,
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
    target: 'node24',
  }
  await build({
    ...server,
    entryPoints: { agent: 'src/agent.ts', host: 'src/host.ts' },
    outdir: 'dist',
  })
  // Agent 在源码中复用能力声明，插件包入口仍只导出原有的两个运行接口。
  await build({
    ...server,
    stdin: {
      contents: "export { applyAgent, createPlugin } from './src/index.ts'",
      resolveDir: root,
    },
    outfile: 'dist/index.js',
  })
  const client = await build({
    absWorkingDir: root,
    entryPoints: ['src/client.ts'],
    outfile: 'dist/client.js',
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    write: false,
    minify: true,
    metafile: true,
    external: ['react', 'react-dom'],
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const clientImports = Object.values(client.metafile.outputs).flatMap(output => output.imports)
  const serverImports = clientImports.filter(({ path }) => !/^react(?:-dom)?(?:\/|$)/.test(path))
  if (serverImports.length) {
    throw new Error('水害客户端引用了服务端依赖：' + serverImports.map(({ path }) => path).join(','))
  }
  const duplicates = Object.keys(client.metafile.inputs).filter(
    path =>
      /node_modules[\\/](react|react-dom)[\\/]/.test(path) &&
      !path.includes('jsx-runtime') &&
      !path.includes('react-jsx'),
  )
  if (duplicates.length) {
    throw new Error('水害客户端不能重复打包 React：' + duplicates.join(','))
  }
  const js = client.outputFiles[0].text
  await writeFile(
    join(root, 'dist/client.js'),
    `window.__ModuleLoader__.load({id:'@coal/water-hazard-assessment',factory:(require)=>{var module={exports:{}};var exports=module.exports;\n${js}\nreturn module.exports;}});\n`,
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildPlugin(fileURLToPath(new URL('..', import.meta.url)))
}
