import { build } from 'esbuild'
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEPLOYED_MINE_CATALOG_FILE, MINE_CATALOG_FILE, DEPLOYED_STATIC_CSV_DIR, STATIC_CSV_SOURCE_DIR } from '../src/services/roof-water-warning/config.ts'
import { listCatalogCsvFiles, parseMineCatalog, resolveCatalogCsvPath } from '../src/services/roof-water-warning/mine-catalog.ts'

// 插件内 data/ 是默认维护源，构建复制到 dist，部署包沿用现有插件打包机制。
async function stageStaticData(root, source, catalogFile) {
  const directory = source ?? resolve(root, STATIC_CSV_SOURCE_DIR)
  const available = await stat(directory).then(info => info.isDirectory(), error => {
    if (error.code !== 'ENOENT' || source !== undefined) throw error
    return false
  })
  const catalogText = await readFile(catalogFile ?? join(root, MINE_CATALOG_FILE), 'utf8')
  const files = listCatalogCsvFiles(parseMineCatalog(catalogText))
  const deployedCatalog = join(root, DEPLOYED_MINE_CATALOG_FILE)
  const previous = await readFile(deployedCatalog, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  const obsolete = new Set()
  if (previous !== undefined) {
    try {
      const outputKey = file => process.platform === 'win32' ? file.toLowerCase() : file
      const current = new Set([...files].map(outputKey))
      for (const file of listCatalogCsvFiles(parseMineCatalog(previous))) {
        if (!current.has(outputKey(file))) obsolete.add(file)
      }
    } catch {
      // 旧构建目录可能采用不同配置版本，只清理由当前目录确认路径的资料。
      console.warn('[water-hazard-assessment] 无法核对旧矿井目录，仅更新当前目录引用的 CSV')
    }
  }
  const target = join(root, DEPLOYED_STATIC_CSV_DIR)
  if (resolve(directory) === resolve(target)) throw new Error('静态 CSV 维护目录须独立于构建产物')
  if (!available) {
    if (source !== undefined) throw new Error('显式静态 CSV 维护路径不是目录')
    console.warn('[water-hazard-assessment] 未找到静态 CSV 维护目录；请在交付构建提供 WATER_HAZARD_STATIC_DATA_DIR')
  }
  const dataFiles = new Map()
  for (const file of files) {
    const path = available ? await resolveCatalogCsvPath(directory, file).catch(error => {
      if (error.code !== 'ENOENT') throw error
      console.warn('[water-hazard-assessment] 未找到静态 CSV：' + file)
    }) : undefined
    if (path) dataFiles.set(file, path)
  }
  for (const file of [...files, ...obsolete]) {
    const output = join(target, file)
    const path = dataFiles.get(file)
    if (path) {
      await mkdir(dirname(output), { recursive: true })
      await copyFile(path, output)
    } else {
      await rm(output, { force: true })
    }
  }
  await mkdir(dirname(deployedCatalog), { recursive: true })
  await writeFile(deployedCatalog, catalogText)
}

export async function buildPlugin(root, {
  staticDataDir = process.env.WATER_HAZARD_STATIC_DATA_DIR,
  catalogFile = process.env.WATER_HAZARD_MINE_CATALOG_FILE,
} = {}) {
  await stageStaticData(root, staticDataDir, catalogFile)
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
