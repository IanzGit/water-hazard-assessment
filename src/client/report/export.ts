import { drawRoofMap } from '../maps.ts'
import type { Assessment } from '../../services/workspace/contracts.ts'
import { styles } from '../styles.ts'

export function reportFile(article: HTMLElement, data: Assessment) {
  const copy = article.cloneNode(true) as HTMLElement
  // 屏幕上收起的计算依据在离线文件与打印稿中也要展开。
  for (const section of copy.querySelectorAll('details')) section.open = true
  const { maps } = data
  for (const element of copy.querySelectorAll('canvas')) {
    const map = maps?.maps.find((m) => m.kind === element.dataset.roofMap)
    if (!map || !maps) throw Error('报告图件未就绪')
    const canvas = document.createElement('canvas')
    drawRoofMap(canvas, 950, maps, map)
    const image = new Image()
    image.src = canvas.toDataURL('image/png')
    image.alt = map.title
    element.replaceWith(image)
  }
  return (
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>工作面顶板水害研判报告</title><style>' +
    styles +
    'body{margin:0}@page{size:A4;margin:15mm} @media print{.wh{padding:0!important;background:white!important;print-color-adjust:exact;overflow:visible;height:auto}.wh article{padding:0!important;max-width:none;line-height:1.6;border:0;box-shadow:none}.wh article p{margin:6px 0}.wh article details{padding:8px 0}.wh article h3{margin:16px 0 6px}.wh figure,.wh tr{break-inside:avoid}.wh article figure{max-width:460px;padding:4px 0}.wh article table{table-layout:fixed}.wh article td,.wh article th{padding:6px 3px;white-space:normal}.wh h3{break-after:avoid}.wh thead{display:table-header-group}.wh .scroll{overflow:visible}}</style></head><body><main class="wh">' +
    copy.outerHTML +
    '</main></body></html>'
  )
}
export async function output(article: HTMLElement, data: Assessment, print: boolean, signal: AbortSignal) {
  const html = reportFile(article, data)
  if (!print) {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }))
    a.download =
      data.result.workface + '_顶板水害研判报告_' + data.result.assessmentTime?.replace(/\D/g, '') + '.html'
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 30000)
    return
  }
  const frame = document.createElement('iframe')
  frame.title = '研判报告打印'
  frame.style.cssText = 'position:fixed;left:-2000px;top:0;width:800px;height:1100px;border:0'
  const cleanup = () => frame.remove()
  try {
    await new Promise<void>((ok, fail) => {
      frame.onload = () => ok()
      frame.onerror = () => fail(Error('无法打开打印视图'))
      signal.addEventListener(
        'abort',
        () => {
          cleanup()
          fail(signal.reason)
        },
        { once: true },
      )
      frame.srcdoc = html
      document.body.appendChild(frame)
    })
    const win = frame.contentWindow!
    await Promise.all([...win.document.images].map((img) => img.decode()))
    await win.document.fonts.ready
    signal.throwIfAborted()
    win.addEventListener('afterprint', cleanup, { once: true })
    win.print()
    setTimeout(cleanup, 120000)
  } catch (error) {
    cleanup()
    throw error
  }
}
