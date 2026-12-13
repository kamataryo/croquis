const NS = 'http://www.w3.org/2000/svg'
// 赤ペンは原色。Claude の図はこの 4 色を使わない約束（skill/SKILL.md）なので、図と印を見分けられる
const COLORS: Record<string, string> = { red: '#ff0000', blue: '#0000ff', green: '#00ff00', yellow: '#ffff00' }
const WIDTHS = [2, 3, 5, 8, 12]
const NAMES: Record<string, string> = { red: '赤', blue: '青', green: '緑', yellow: '黄', solid: '実線', dashed: '破線', dotted: '点線', arrow: '矢印' }
const DEFAULTS = ['red', 'solid', '3']

const hot = import.meta.hot!
const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)!
const stage = $('#stage')
const API = import.meta.env.BASE_URL + 'api/'
const api = (p: string) => fetch(API + p).then((r) => (r.ok ? r.json() : null))

let current: number | null = null
let drawing: SVGSVGElement // Claude のレイヤー
let sketch: SVGSVGElement // 赤ペンのレイヤー

// ---- 読み込みと表示 ----

// ファイルの SVG を DOM にする。script・foreignObject・イベント属性は落とす
function parseSvg(src: string | null): SVGSVGElement | null {
  const doc = new DOMParser().parseFromString(src ?? '', 'image/svg+xml')
  const svg = doc.documentElement
  if (svg.nodeName !== 'svg' || doc.querySelector('parsererror')) return null
  svg.querySelectorAll('script, foreignObject').forEach((e) => e.remove())
  for (const el of [svg, ...svg.querySelectorAll('*')])
    for (const a of [...el.attributes])
      if (/^on/i.test(a.name) || /^\s*javascript:/i.test(a.value)) el.removeAttribute(a.name)
  return document.importNode(svg, true) as unknown as SVGSVGElement
}

// 1 タブ = 1 クロッキー。どれを表示するかは URL の # で決まり、タブの中では切り替えない
const ID = Number(location.hash.slice(1)) || null
let source: string | null = null // 表示している drawing.svg の中身
let title = 'croquis'
let unseen = false // タブが裏にある間に図が変わった
const retitle = () => (document.title = (unseen ? '● ' : '') + title)

// ---- 枠（アプリの画面を iframe で並べて、図と赤ペンをその上に重ねる）----

// meta.json の frames。列ごとに幅（px。省くと残り全部）と、縦に積む枠を持つ
type Frames = { base?: string; columns?: { width?: number; panes: { id?: string; title?: string; path: string; device?: string }[] }[] }
// 端末の画面の大きさ（CSS px）。枠をこの大きさにして、まわりにベゼルを描く
const DEVICES: Record<string, [number, number]> = { phone: [390, 844], tablet: [820, 1180] }
const framesEl = stage.appendChild(Object.assign(document.createElement('div'), { id: 'frames' }))
const iframes = () => [...framesEl.querySelectorAll('iframe')]
let framed = false
let shape = '' // 列と枠の並び。変わったときだけ作り直す（iframe は DOM の中で動かすと、読み込み直してしまう）

function renderFrames(f?: Frames) {
  const cols = f?.columns ?? []
  const panes = cols.flatMap((c, i) => c.panes.map((p, j) => ({ ...p, id: p.id ?? `f${i + 1}-${j + 1}`, src: (f!.base ?? '') + p.path })))
  const s = JSON.stringify([cols.map((c) => [c.width, c.panes.length]), panes.map((p) => p.id)])
  if (s !== shape) {
    shape = s
    framesEl.replaceChildren(
      ...cols.map((c) => {
        const col = document.createElement('div')
        col.style.flex = c.width ? `0 0 ${c.width}px` : '1'
        for (const _ of c.panes) col.appendChild(document.createElement('section')).append(document.createElement('b'), document.createElement('iframe'))
        return col
      }),
    )
  }
  iframes().forEach((frame, i) => {
    const p = panes[i]
    frame.dataset.id = p.id
    frame.previousElementSibling!.textContent = frame.title = p.title ?? p.id
    // 行き先が変わった枠だけ移動する。中でユーザーが別のページへ進んでいても、meta が同じなら触らない
    if (frame.dataset.src !== p.src) frame.src = frame.dataset.src = p.src
    const size = DEVICES[p.device ?? '']
    frame.parentElement!.classList.toggle('device', !!size)
    frame.style.cssText = size ? `--w: ${size[0]}px; --h: ${size[1]}px` : ''
  })
  if (framed === cols.length > 0) return
  framed = !framed
  document.body.classList.toggle('framed', framed)
  // 枠つきでは拡大しない（iframe は拡大できないので、図とずれる）。はじめは画面を操作できるようにしておく
  zoom = 1
  vx = vy = 0
  stage.style.cssText = ''
  $<HTMLInputElement>(`[name=tool][value=${framed ? 'hand' : 'path'}]`).checked = true
  syncMenus()
}

// 枠つきの図と赤ペンは、stage の px をそのまま座標にする
const fit = () => {
  if (framed && current != null) for (const s of [drawing, sketch]) s.setAttribute('viewBox', `0 0 ${stage.clientWidth} ${stage.clientHeight}`)
}
new ResizeObserver(fit).observe(stage)

const frameAt = (x: number, y: number) =>
  iframes().find((f) => {
    const r = f.getBoundingClientRect()
    return x >= r.left && x < r.right && y >= r.top && y < r.bottom
  })

// 赤ペンを持っている間は、図の層がホイールを受ける。下の枠へ渡して、描きながらスクロールできるようにする
function scrollFrame(e: WheelEvent) {
  const f = frameAt(e.clientX, e.clientY)
  try {
    const doc = f!.contentDocument!, win = f!.contentWindow!, r = f!.getBoundingClientRect()
    // カーソルの下から、スクロールできる要素を探す。なければページ全体
    let n = doc.elementFromPoint(e.clientX - r.left, e.clientY - r.top)
    for (; n && n !== doc.documentElement; n = n.parentElement) {
      const { overflowX, overflowY } = win.getComputedStyle(n)
      if ((/auto|scroll/.test(overflowY) && n.scrollHeight > n.clientHeight) || (/auto|scroll/.test(overflowX) && n.scrollWidth > n.clientWidth)) break
    }
    ;(n && n !== doc.documentElement && n !== doc.body ? n : win).scrollBy(e.deltaX, e.deltaY)
  } catch {
    // 枠の外か、別のオリジンの枠（中を触れない）
  }
}

// ---- アンカー（図の要素を、枠の中の画面の要素に結び付ける）----
//
// data-frame="枠の id"            その枠に属する。枠の外へ出た分は切り取る
// data-anchor="セレクタ"          枠の中の要素に追従する。CSS のほか text=… と xpath=… が書ける。省くと枠そのものが相手
// data-at="right" など            相手の矩形のどの点を原点 (0,0) にするか。既定は top-left
// data-fit="4"                    <rect> を相手の矩形に重ねる（数字は余白）。原点を動かす代わりに x・y・幅・高さを書く
// data-url="/requests/*"          枠がこのパスを開いている間だけ出す
// <path data-from="id" data-to="id">  図の 2 つの要素を線で結ぶ。枠をまたげる

type Rect = { x: number; y: number; w: number; h: number }
type Anchored = { el: SVGGraphicsElement; frame: string; sel: string | null; target?: Element | null; state: string }
const AT: Record<string, number[]> = {
  'top-left': [0, 0], top: [0.5, 0], 'top-right': [1, 0], left: [0, 0.5], center: [0.5, 0.5], right: [1, 0.5],
  'bottom-left': [0, 1], bottom: [0.5, 1], 'bottom-right': [1, 1],
}
let anchored: Anchored[] = []
let links: SVGPathElement[] = []
let clips = new Map<string, SVGRectElement>() // 枠の id → 切り取りの矩形
let ticks = 0
let reported = ''

// 図を読み込むたびに、アンカーの付いた要素を集める。枠ごとの切り取りは、要素を <g clip-path> で包んで行う
// （要素そのものに付けると、切り取りの矩形まで要素と一緒に動いてしまう）
function collect() {
  anchored = []
  links = []
  clips = new Map()
  ticks = 0
  if (!framed) return
  const defs = drawing.appendChild(document.createElementNS(NS, 'defs'))
  for (const f of iframes()) {
    const cp = defs.appendChild(document.createElementNS(NS, 'clipPath'))
    cp.id = clipId(f.dataset.id!)
    clips.set(f.dataset.id!, cp.appendChild(document.createElementNS(NS, 'rect')))
  }
  for (const el of drawing.querySelectorAll<SVGGraphicsElement>('[data-frame]')) {
    if (el.parentElement!.closest('[data-frame]')) continue // 入れ子は外側に任せる
    const frame = el.dataset.frame!
    const g = document.createElementNS(NS, 'g')
    g.setAttribute('clip-path', `url(#${clipId(frame)})`)
    el.replaceWith(g)
    g.append(el)
    anchored.push({ el, frame, sel: el.dataset.anchor ?? null, state: '' })
  }
  links = [...drawing.querySelectorAll<SVGPathElement>('path[data-from][data-to]')]
  // 赤ペンの印（anchorMark が包んだもの）。包みは sketch.svg に残っているので、切り取りの参照だけ付け直す
  for (const g of sketch.querySelectorAll<SVGGElement>(':scope > g[data-clip]')) {
    const el = g.firstElementChild as SVGGraphicsElement
    g.setAttribute('clip-path', `url(#${clipId(el.dataset.frame!)})`)
    anchored.push({ el, frame: el.dataset.frame!, sel: el.dataset.anchor ?? null, state: '' })
  }
}
// 切り取りの id は枠の並び順で決める（枠の id には、SVG の id に使えない文字が入りうる）
const clipId = (frame: string) => 'croquis-clip-' + iframes().findIndex((f) => f.dataset.id === frame)

// 枠の中の要素を、あとで探し直せる形で書く。id があれば id、なければ html からの位置
function selectorOf(el: Element) {
  const doc = el.ownerDocument
  if (el.id && doc.querySelectorAll('#' + CSS.escape(el.id)).length === 1) return '#' + CSS.escape(el.id)
  let path = ''
  for (let n: Element | null = el; n && n !== doc.documentElement; n = n.parentElement) {
    let i = 1
    for (let p = n.previousElementSibling; p; p = p.previousElementSibling) i++
    path = `/*[${i}]` + path // 名前で数えると、ページの中の SVG（アイコン）を XPath で引けない
  }
  return 'xpath=/*' + path
}
// Claude に伝える、要素の説明
const describe = (el: Element) => ({
  selector: selectorOf(el),
  text: (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
  html: (el.cloneNode(false) as Element).outerHTML.slice(0, 200), // 開始タグ（属性）だけ
})

// 描いたばかりの赤ペンの印を、その下にある画面の要素に結び付ける。以後はスクロールに付いていく。
// 相手は、印の中心（矢印は先端）の下にある、いちばん内側の要素
function anchorMark(m: SVGGraphicsElement, at?: number[]) {
  const b = framed && box(m)
  if (!b) return
  const [x, y] = at ?? [b[0] + b[2] / 2, b[1] + b[3] / 2]
  const s = stage.getBoundingClientRect()
  const f = frameAt(s.left + x, s.top + y)
  const fr = f && stageRect(f)
  const target = fr && f.contentDocument?.elementFromPoint(x - fr.x, y - fr.y)
  if (!target) return // 枠の外か、中を読めない枠。その場に置いたままにする
  // 枠をまたぐ印（こことここ、の矢印など）も、その場に置いたままにする。結び付けると、枠の外の分が切り取られてしまう
  const T = 8
  if (b[0] < fr.x - T || b[1] < fr.y - T || b[0] + b[2] > fr.x + fr.w + T || b[1] + b[3] > fr.y + fr.h + T) return
  const r = target.getBoundingClientRect()
  const [clip, anchor, offset] = [0, 1, 2].map(() => document.createElementNS(NS, 'g'))
  clip.dataset.clip = anchor.dataset.frame = f.dataset.id!
  clip.setAttribute('clip-path', `url(#${clipId(f.dataset.id!)})`)
  anchor.dataset.anchor = selectorOf(target)
  // place() が anchor の原点を相手の左上に合わせる。印はいまの位置に見えるように、その分だけ戻しておく
  offset.setAttribute('transform', `translate(${round(-fr.x - r.left)},${round(-fr.y - r.top)})`)
  m.replaceWith(clip)
  clip.append(anchor)
  anchor.append(offset)
  offset.append(m)
  anchored.push({ el: anchor, frame: f.dataset.id!, sel: anchor.dataset.anchor, target, state: '' })
  place()
}

// 枠の中から、アンカーの相手を探す
function find(doc: Document, sel: string): Element | null {
  const m = /^(text|xpath)=([^]*)$/.exec(sel)
  if (!m) return doc.querySelector(sel)
  let xp = m[2]
  if (m[1] === 'text') {
    // その文字を含む要素のうち、いちばん内側のもの（文書の順で最初）
    const has = `contains(normalize-space(.), ${xp.includes('"') ? `'${xp}'` : `"${xp}"`})`
    xp = `//body//*[not(self::script or self::style)][${has}][not(.//*[${has}])]`
  }
  const n = doc.evaluate(xp, doc, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue
  return n?.nodeType === 1 ? (n as Element) : null // iframe の中の要素は、こちらの Element の instanceof では見分けられない
}

const round = (n: number) => Math.round(n * 10) / 10
// 値が変わったときだけ書く（毎フレーム呼ぶので）
const setAttrs = (el: Element, attrs: Record<string, string | number>) => {
  for (const [k, v] of Object.entries(attrs)) {
    const t = typeof v === 'number' ? String(round(v)) : v
    if (el.getAttribute(k) !== t) el.setAttribute(k, t)
  }
}
const stageRect = (f: Element): Rect => {
  const s = stage.getBoundingClientRect(), r = f.getBoundingClientRect()
  return { x: r.left - s.left, y: r.top - s.top, w: r.width, h: r.height }
}
const shown = (state: string) => state === 'ok' || state === 'offscreen'

// アンカーの相手がいまどこにあるかを調べて、図の要素を合わせる。毎フレーム呼ぶ。
// スクロールの量は追わず、相手の矩形を毎回聞くので、入れ子のスクロールにも、sticky にも、レイアウトの変化にも付いていく
function place() {
  if (!framed || current == null) return
  const recheck = ticks++ % 30 === 0 // 相手の探し直しと、状態の報告は、30 フレームに 1 回
  const frames = new Map(iframes().map((f) => [f.dataset.id!, f]))
  const rects = new Map<string, Rect>()
  for (const [id, f] of frames) rects.set(id, stageRect(f))
  for (const [id, clip] of clips) {
    // 端末の枠では、ベゼルの外の余白まで図を出せるようにする（画面の横に注記を置ける）
    const f = frames.get(id)
    const r = f?.parentElement!.classList.contains('device') ? stageRect(f.parentElement!) : rects.get(id)
    if (r) setAttrs(clip, { x: r.x, y: r.y, width: r.w, height: r.h })
  }

  for (const a of anchored) {
    const f = frames.get(a.frame), fr = rects.get(a.frame)
    let r: Rect | null = null
    let state = 'ok'
    if (!f || !fr) state = 'no-frame'
    else {
      const doc = f.contentDocument // 別のオリジンの枠は null
      const url = a.el.dataset.url
      const path = doc?.location.pathname ?? ''
      if (url && !doc) state = 'unreadable'
      else if (url && !(url.endsWith('*') ? path.startsWith(url.slice(0, -1)) : path === url)) state = 'other-page'
      else if (a.sel == null) r = fr
      else if (!doc) state = 'unreadable'
      else {
        try {
          if (recheck || !a.target?.isConnected || a.target.ownerDocument !== doc) a.target = find(doc, a.sel)
          const b = a.target?.getBoundingClientRect()
          if (!b || !(b.width || b.height)) state = 'not-found' // 無いか、表示されていない
          else {
            r = { x: fr.x + b.left, y: fr.y + b.top, w: b.width, h: b.height }
            if (b.right <= 0 || b.bottom <= 0 || b.left >= fr.w || b.top >= fr.h) state = 'offscreen'
          }
        } catch {
          state = 'bad-selector'
        }
      }
    }
    a.state = state
    a.el.style.display = r ? '' : 'none'
    if (!r) continue
    const fitPad = a.el.dataset.fit
    if (fitPad != null) {
      const p = Number(fitPad) || 0
      setAttrs(a.el, { x: r.x - p, y: r.y - p, width: r.w + 2 * p, height: r.h + 2 * p })
    } else {
      const [ax, ay] = AT[a.el.dataset.at ?? ''] ?? AT['top-left']
      setAttrs(a.el, { transform: `translate(${round(r.x + ax * r.w)},${round(r.y + ay * r.h)})` })
    }
  }

  // 線は、両端の要素の中心どうしを結び、それぞれの箱の縁で止める。
  // 端の要素が枠の外へスクロールしていたら、枠の縁で止める（どちらへ行ったかが分かる）
  for (const l of links) {
    const ends = [l.dataset.from!, l.dataset.to!].map((id) => {
      const el = drawing.querySelector<SVGGraphicsElement>('#' + CSS.escape(id))
      const a = el && anchored.find((a) => a.el.contains(el))
      const b = el && (!a || shown(a.state)) ? box(el) : null
      const fr = a && rects.get(a.frame)
      if (!b || !fr) return b
      const cx = (v: number) => Math.min(fr.x + fr.w, Math.max(fr.x, v)), cy = (v: number) => Math.min(fr.y + fr.h, Math.max(fr.y, v))
      return [cx(b[0]), cy(b[1]), cx(b[0] + b[2]) - cx(b[0]), cy(b[1] + b[3]) - cy(b[1])] as Box
    })
    const [p, q] = ends
    l.style.display = p && q ? '' : 'none'
    if (!p || !q) continue
    const c = (b: Box) => [b[0] + b[2] / 2, b[1] + b[3] / 2]
    const edge = (b: Box, [x, y]: number[], [tx, ty]: number[]) => {
      const dx = tx - x, dy = ty - y
      const k = Math.min(1, dx ? b[2] / 2 / Math.abs(dx) : Infinity, dy ? b[3] / 2 / Math.abs(dy) : Infinity)
      return `${round(x + dx * k)},${round(y + dy * k)}`
    }
    setAttrs(l, { d: `M${edge(p, c(p), c(q))}L${edge(q, c(q), c(p))}` })
  }

  if (!recheck) return
  // 相手が見つからない図の数を、枠の見出しに出す
  for (const [id, f] of frames) {
    const n = anchored.filter((a) => a.frame === id && !shown(a.state)).length
    const head = f.previousElementSibling as HTMLElement
    if (n) head.dataset.lost = String(n)
    else delete head.dataset.lost
  }
  // Claude が API で確かめられるように、状態をサーバーへ知らせる
  const report = JSON.stringify(anchored.filter((a) => drawing.contains(a.el)).map((a) => ({ id: a.el.id || null, frame: a.frame, anchor: a.sel, state: a.state })))
  if (report !== reported) hot.send('croquis:anchors', { id: current, anchors: JSON.parse((reported = report)) })
}
const loop = () => {
  place()
  requestAnimationFrame(loop)
}
requestAnimationFrame(loop)

// stage の中身を入れ替える。枠は残す
const setStage = (...nodes: Node[]) => {
  for (const n of [...stage.children]) if (n !== framesEl) n.remove()
  stage.append(...nodes)
}

async function show() {
  const c = ID == null ? null : await api('croquis/' + ID)
  renderFrames(c?.meta.frames)
  if (!c) {
    // 消されたか、はじめから無い
    current = null
    const p = document.createElement('p')
    p.textContent = ID == null ? 'クロッキーがありません' : `クロッキー ${ID} はありません（削除されました）。このタブは閉じてください`
    setStage(p)
    title = 'croquis'
    retitle()
    return syncButtons()
  }
  const same = current != null
  const d = parseSvg(c.drawing)
  if (!d && same) return // 書きかけで壊れている間は、前の表示のままにする
  drawing = d ?? document.createElementNS(NS, 'svg')
  if (!drawing.viewBox.baseVal.width)
    drawing.setAttribute('viewBox', `0 0 ${parseFloat(drawing.getAttribute('width')!) || 800} ${parseFloat(drawing.getAttribute('height')!) || 600}`)
  drawing.removeAttribute('width')
  drawing.removeAttribute('height')

  // 赤ペンは図と同じ viewBox で重ねる。更新のときは、描きかけを残す
  const kept = same && sketch ? [...sketch.children] : [...(parseSvg(c.sketch)?.children ?? [])]
  sketch = document.createElementNS(NS, 'svg')
  sketch.setAttribute('viewBox', drawing.getAttribute('viewBox')!)
  sketch.append(...kept)
  setStage(drawing, sketch)

  // 裏にある間に図が変わったら、タブの名前に印を付ける（CLI からは、開いているタブを前に出せないので）
  if (same && c.drawing !== source && document.hidden) unseen = true
  source = c.drawing
  current = c.id
  fit()
  collect()
  place() // 次のフレームを待たずに合わせる（合わせる前の位置で一瞬出るのを防ぐ）
  title = `${c.id}: ${c.meta.title ?? ''}`
  retitle()
  syncButtons()
}

hot.on('croquis:changed', show)
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return
  unseen = false
  retitle()
})

// ---- 色・線種・太さのドロップダウン ----

const opt = () => Object.fromEntries(new FormData($<HTMLFormElement>('#tools'))) as Record<string, string>

// 破線と点線の刻みは太さに比例させる。丸い線端が太さの分だけはみ出すので、固定の刻みだと太い線では隙間がつぶれる。
// 見た目の調整はここの係数で行う（破線：線 3w+4・隙間 w+4、点線：直径 w の点・隙間 w+2）
const dashArray = (dash: string, w: number) =>
  dash === 'dashed' ? `${2 * w + 4} ${2 * w + 4}` : dash === 'dotted' ? `0.01 ${2 * w + 2}` : ''
// 矢じり。マーカーではなくパスに書き足すので、色も太さも線と揃い、PNG にもそのまま出る
const headLen = (w: number) => 2 * w + 6
const head = (p: number[][], len: number) => {
  const [x, y] = p.at(-1)!
  // 手ぶれで向きが暴れないように、矢じりの長さだけ手前の点から向きを取る
  const [bx, by] = p.findLast(([px, py]) => Math.hypot(x - px, y - py) >= len) ?? p[0]
  const a = Math.atan2(y - by, x - bx)
  const r = (n: number) => Math.round(n * 100) / 100
  return [a - 0.45, a + 0.45].map((t) => `M${x},${y}L${r(x - len * Math.cos(t))},${r(y - len * Math.sin(t))}`).join('')
}
const line = (dash: string, w: number) => {
  const len = headLen(w)
  const h = Math.max(18, dash === 'arrow' ? Math.ceil(len * 0.87 + w + 2) : 0) // 矢じりの開きの分だけ行を高くする
  const d = `M10,${h / 2}H86` + (dash === 'arrow' ? head([[10, h / 2], [86, h / 2]], len) : '')
  return `<svg class="pv" width="96" height="${h}"><path d="${d}" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="${dashArray(dash, w)}"/></svg>`
}
const VALUES: Record<string, string[]> = { color: Object.keys(COLORS), dash: ['solid', 'dashed', 'dotted', 'arrow'], width: WIDTHS.map(String) }
const preview = (name: string, v: string, o: Record<string, string>) =>
  name === 'color' ? `<span class="pv sw" style="background:${COLORS[v]}"></span>`
  : name === 'dash' ? line(v, +o.width)
  : `<span class="pv">${v}px${line(o.dash, +v)}</span>`

const pops = [...document.querySelectorAll<HTMLElement>('.pop')]
for (const pop of pops) {
  const name = pop.id.slice(2) // m-color → color
  pop.innerHTML = VALUES[name]
    .map((v) => {
      const n = NAMES[v] ?? `${v}px`
      return `<label title="${n}"><input type="radio" name="${name}" value="${v}" aria-label="${n}"${DEFAULTS.includes(v) ? ' checked' : ''} /><i class="pv"></i></label>`
    })
    .join('')
  // マウスで選んだら閉じる。矢印キーで選んでいる間（detail が 0）は開いたまま
  pop.onclick = (e) => e.detail && setTimeout(() => pop.hidePopover())
}
// 見本は、いまの太さと線種の組み合わせで描き直す。ボタンには選んでいるものの見本を出す
function syncMenus() {
  const o = opt()
  for (const pop of pops) {
    const name = pop.id.slice(2)
    for (const input of pop.querySelectorAll('input')) input.nextElementSibling!.outerHTML = preview(name, input.value, o)
    $(`[popovertarget=${pop.id}] .pv`).outerHTML = preview(name, o[name], o)
  }
  stage.classList.toggle('hand', o.tool === 'hand')
}
$('#tools').onchange = syncMenus
syncMenus()

// ---- 赤ペン ----

const saveSketch = () => {
  anchored = anchored.filter((a) => a.el.isConnected) // 元に戻す・全消去で消えた印
  hot.send('croquis:sketch', { id: current, svg: new XMLSerializer().serializeToString(sketch) })
  syncButtons()
}

// 画面上の位置 → 図の座標
const pos = (e: PointerEvent) => {
  const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(sketch.getScreenCTM()!.inverse())
  return [Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100]
}
// 中点を通る 2 次ベジェでつなぐだけの平滑化。筆圧や線の入り抜きが欲しくなったら perfect-freehand に替える
const smooth = (p: number[][]) => {
  let d = `M${p[0]}`
  for (let i = 1; i < p.length - 1; i++) d += `Q${p[i]} ${(p[i][0] + p[i + 1][0]) / 2},${(p[i][1] + p[i + 1][1]) / 2}`
  return d + `L${p.at(-1)}`
}

let el: SVGElement | null = null
let pts: number[][] = []

// テキスト：押した位置に入力欄を重ね、確定（Enter か、ほかの場所を押す）で <text> にする。Esc で取り消す。
// 文字の大きさは 1 種類だけ（置いたときに画面上で TEXT_PX になる大きさ）
const TEXT_PX = 20
function typeText(e: PointerEvent, color: string) {
  const [x, y] = pos(e)
  const r = stage.getBoundingClientRect()
  const input = document.createElement('input')
  input.className = 'text-entry'
  input.ariaLabel = 'テキスト'
  input.style.cssText = `left:${e.clientX - r.left}px;top:${e.clientY - r.top}px;color:${COLORS[color]};font-size:${TEXT_PX}px`
  // change は IME の変換中には起きないので、変換を確定する Enter では閉じない
  input.onchange = () => {
    const t = document.createElementNS(NS, 'text')
    const attrs = {
      x, y, fill: COLORS[color], 'font-size': Math.round((TEXT_PX / sketch.getScreenCTM()!.a) * 100) / 100,
      'font-family': 'sans-serif', 'font-weight': 'bold', 'dominant-baseline': 'central', 'data-color': color,
    }
    for (const [k, v] of Object.entries(attrs)) t.setAttribute(k, String(v))
    t.textContent = input.value
    sketch.append(t)
    anchorMark(t, [x, y])
    saveSketch()
    input.blur()
  }
  input.onblur = () => input.remove()
  input.onkeydown = (ev) => {
    if (ev.key !== 'Escape' || ev.isComposing) return
    input.value = ''
    input.blur()
  }
  stage.append(input)
  input.focus()
}

// ---- 拡大と移動 ----

// 図のレイヤーの大きさと位置を変えるだけ。transform を使わないので、getScreenCTM も線の太さもそのまま合う。
// (cx, cy) の下にある点を、k 倍に拡大しながら (dx, dy) だけ動かす
let zoom = 1, vx = 0, vy = 0
function zoomAt(cx: number, cy: number, k: number, dx = 0, dy = 0) {
  if (framed) return
  const r = stage.getBoundingClientRect()
  const z = Math.min(16, Math.max(1, zoom * k))
  const fit = (v: number, size: number) => Math.min(0, Math.max(size * (1 - z), v)) // 図の外は見せない
  const px = cx - r.left, py = cy - r.top
  vx = fit(px + dx - ((px - vx) * z) / zoom, stage.clientWidth)
  vy = fit(py + dy - ((py - vy) * z) / zoom, stage.clientHeight)
  zoom = z
  stage.style.cssText = `--z:${zoom};--x:${vx}px;--y:${vy}px`
}
// トラックパッドのピンチは ctrl 付きの wheel として届く（Chrome・Firefox）。2 本指のスクロールは移動
stage.addEventListener('wheel', (e) => {
  e.preventDefault() // ページ全体の拡大やスクロールにしない
  if (framed) scrollFrame(e)
  else if (e.ctrlKey) zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY / 100))
  else zoomAt(e.clientX, e.clientY, 1, -e.deltaX, -e.deltaY)
}, { passive: false })
// タッチは 1 本指で描き、2 本指でピンチ
const touches = new Map<number, PointerEvent>()
const pinch = () => {
  const [a, b] = [...touches.values()]
  return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2, d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) }
}

stage.onpointerdown = (e) => {
  if (current == null || e.button || e.target instanceof HTMLInputElement) return
  if (e.pointerType === 'touch') touches.set(e.pointerId, e)
  if (touches.size > 1) {
    // 2 本目の指が来たら、1 本目で描きかけた線は捨てる
    el?.remove()
    el = null
    return
  }
  const o = opt()
  if (o.tool === 'hand') return // 枠の見出しや隙間を押したとき（枠の中は、図の層が素通しにする）
  if (o.tool === 'text') {
    e.preventDefault() // 既定の動作に任せると、出したばかりの入力欄からフォーカスが外れる
    return typeText(e, o.color)
  }
  stage.setPointerCapture(e.pointerId)
  el = document.createElementNS(NS, o.tool) // path | ellipse | rect
  const attrs: Record<string, string> = {
    fill: 'none', stroke: COLORS[o.color], 'stroke-width': o.width, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    'vector-effect': 'non-scaling-stroke', // 太さは図の縮尺によらず画面上の px
    'stroke-dasharray': dashArray(o.dash, +o.width), 'data-color': o.color, 'data-dash': o.dash,
  }
  for (const [k, v] of Object.entries(attrs)) if (v) el.setAttribute(k, v)
  pts = [pos(e)]
}
stage.onpointermove = (e) => {
  if (touches.size > 1 && touches.has(e.pointerId)) {
    const a = pinch()
    touches.set(e.pointerId, e)
    const b = pinch()
    return zoomAt(a.x, a.y, b.d / a.d, b.x - a.x, b.y - a.y)
  }
  if (!el) return
  const p = pos(e)
  if (el.tagName !== 'path') {
    const [a] = pts
    const x = Math.min(a[0], p[0]), y = Math.min(a[1], p[1]), w = Math.abs(p[0] - a[0]), h = Math.abs(p[1] - a[1])
    const v = el.tagName === 'rect' ? { x, y, width: w, height: h } : { cx: x + w / 2, cy: y + h / 2, rx: w / 2, ry: h / 2 }
    for (const [k, n] of Object.entries(v)) el.setAttribute(k, String(n))
  } else {
    pts.push(p)
    // 矢印はペンのときだけ（楕円と四角には向きがない）。矢じりの長さは画面上の px なので、図の単位に直す
    const arrow = el.dataset.dash === 'arrow' ? head(pts, headLen(+el.getAttribute('stroke-width')!) / sketch.getScreenCTM()!.a) : ''
    el.setAttribute('d', smooth(pts) + arrow)
  }
  if (!el.parentNode) sketch.append(el) // 動かさないクリックでは何も残さない
}
stage.onpointerup = stage.onpointercancel = (e) => {
  touches.delete(e.pointerId)
  if (el?.parentNode) {
    // 矢印は先端が指しているものに、ほかは中心の下にあるものに結び付ける
    anchorMark(el as SVGGraphicsElement, el.dataset.dash === 'arrow' ? pts.at(-1) : undefined)
    saveSketch()
  }
  el = null
}

$('#undo').onclick = () => {
  if (current == null) return
  sketch.lastElementChild?.remove()
  saveSketch()
}
// Cmd+Z / Ctrl+Z でも元に戻す。入力欄の中では、文字のアンドゥに任せる
addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.key.toLowerCase() !== 'z' || e.target instanceof HTMLInputElement) return
  e.preventDefault()
  $('#undo').click() // 無効のときは何も起きない
})
$('#clear-all').onclick = () => {
  if (current == null) return
  sketch.replaceChildren()
  saveSketch()
}

// ---- フィードバック ----

type Box = [number, number, number, number]

// 要素の bbox を図の座標系で求める（transform の付いたグループの中でも合うように、画面座標を経由する）
function box(el: SVGGraphicsElement): Box | null {
  try {
    const b = el.getBBox()
    const m = sketch.getScreenCTM()!.inverse().multiply(el.getScreenCTM()!)
    const c = [[b.x, b.y], [b.x + b.width, b.y], [b.x, b.y + b.height], [b.x + b.width, b.y + b.height]]
      .map(([x, y]) => new DOMPoint(x, y).matrixTransform(m))
    const x = Math.min(...c.map((p) => p.x)), y = Math.min(...c.map((p) => p.y))
    return [x, y, Math.max(...c.map((p) => p.x)) - x, Math.max(...c.map((p) => p.y)) - y]
  } catch {
    return null // 表示されていない要素
  }
}

const overlap = (a: Box, b: Box) =>
  Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0])) *
  Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]))

// 印がどの枠の上にあるか。同じオリジンなら、その枠がいま開いている URL と、印が指している画面の要素も添える
function frameOf(top: Element, b: Box) {
  const r = stage.getBoundingClientRect()
  const anchor = top.querySelector<SVGElement>(':scope > [data-frame]') // anchorMark が包んだ印
  const f = anchor ? iframes().find((f) => f.dataset.id === anchor.dataset.frame) : frameAt(r.left + b[0] + b[2] / 2, r.top + b[1] + b[3] / 2)
  const doc = f?.contentDocument
  if (!f || !doc) return f ? { frame: f.dataset.id } : {}
  const fr = stageRect(f)
  // 囲まれた要素：半分以上が印の bbox に入っているもの（図の targets と同じ決まり）のうち、いちばん外側
  const inside = [...doc.body.querySelectorAll('*')].filter((e) => {
    const q = e.getBoundingClientRect()
    return q.width * q.height > 0 && overlap([fr.x + q.left, fr.y + q.top, q.width, q.height], b) >= 0.5 * q.width * q.height
  })
  const target = anchored.find((a) => a.el === anchor)?.target
  return {
    frame: f.dataset.id,
    url: doc.location.href,
    ...(target && { anchor: describe(target) }),
    dom: inside.filter((e) => !inside.includes(e.parentElement!)).slice(0, 10).map(describe),
  }
}

function marks() {
  const cands = [...drawing.querySelectorAll<SVGGraphicsElement>('[id]')]
    .filter((e) => e instanceof SVGGraphicsElement && !e.closest('defs'))
    .map((e) => ({ id: e.id, b: box(e) }))
    .filter((c): c is { id: string; b: Box } => !!c.b)
    // 水平・垂直の線は面積が 0 になるので、1 の幅を持たせる
    .map((c) => ({ id: c.id, b: [c.b[0], c.b[1], Math.max(c.b[2], 1), Math.max(c.b[3], 1)] as Box }))
  return [...sketch.children].flatMap((top) => {
    const b = box(top as SVGGraphicsElement)
    if (!b) return []
    const m = top.querySelector('[data-color]') ?? top // 枠の中の要素に結び付けた印は、<g> に包まれている
    return [{
      type: m.tagName,
      ...(m.tagName === 'text' && { text: m.textContent }),
      color: (m as SVGElement).dataset.color,
      dash: (m as SVGElement).dataset.dash,
      bbox: b.map(Math.round),
      ...(framed && frameOf(top, b)),
      // 要素の半分以上が印の bbox に入っていれば「囲まれた」とみなす。背景や大きなグループを拾わないため。
      // 長い矢印の端だけを囲んだ場合は拾えないので、そこは snapshot の画像で伝える
      targets: cands.filter((c) => overlap(c.b, b) >= 0.5 * c.b[2] * c.b[3]).map((c) => '#' + c.id),
    }]
  })
}

// 図と赤ペンを重ねた PNG（data URL）
async function snapshot() {
  const { width: w, height: h } = drawing.viewBox.baseVal
  const s = 1000 / Math.max(w, h)
  const W = Math.round(w * s), H = Math.round(h * s)
  const ser = (n: Node) => new XMLSerializer().serializeToString(n)
  // iframe の中身は画像にできない。枠の位置と見出しだけを描いて、印がどの画面のどのあたりかを伝える
  const r = stage.getBoundingClientRect()
  const esc = (t: string) => t.replace(/[&<]/g, (c) => (c === '&' ? '&amp;' : '&lt;'))
  const panes = !framed ? '' : `<svg viewBox="0 0 ${w} ${h}" font-family="sans-serif" font-size="14">${iframes().map((f) => {
    const b = f.getBoundingClientRect()
    return `<rect x="${b.left - r.left}" y="${b.top - r.top}" width="${b.width}" height="${b.height}" fill="#f4f4f5" stroke="#a1a1aa"/><text x="${b.left - r.left + 8}" y="${b.top - r.top + 20}" fill="#52525b">${esc(f.title)}</text>`
  }).join('')}</svg>`
  const svg = `<svg xmlns="${NS}" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#fff"/>${panes}${ser(drawing)}${ser(sketch)}</svg>`
  const img = new Image()
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
  await img.decode()
  const cv = Object.assign(document.createElement('canvas'), { width: W, height: H })
  cv.getContext('2d')!.drawImage(img, 0, 0)
  return cv.toDataURL('image/png')
}

// 送信待ちのフィードバック。メモリの中だけなのでリロードで消える。残っている間は、ページを離れる前に確認を出す
let queue: { croquis: number; comment: string; marks: ReturnType<typeof marks>; png: string }[] = []
addEventListener('beforeunload', (e) => {
  if (queue.length) e.preventDefault()
})

function renderQueue() {
  $('#queue').replaceChildren(
    ...queue.map((f) => {
      const li = document.createElement('li')
      const text = document.createElement('span')
      text.textContent = text.title = f.comment || '（コメントなし）'
      const x = document.createElement('button')
      x.type = 'button'
      x.textContent = '×'
      x.ariaLabel = x.title = '送信待ちから外す'
      x.onclick = () => {
        queue = queue.filter((g) => g !== f)
        renderQueue()
      }
      li.append(Object.assign(new Image(), { src: f.png, alt: '' }), text, x)
      return li
    }),
  )
  $('#queue').dataset.n = String(queue.length)
  syncButtons()
}

// 押しても何も起きないボタンは無効にする
function syncButtons() {
  const marked = current != null && sketch.children.length > 0
  const draft = marked || (current != null && !!$<HTMLInputElement>('#comment').value)
  $<HTMLButtonElement>('#undo').disabled = $<HTMLButtonElement>('#clear-all').disabled = !marked
  $<HTMLButtonElement>('#enqueue').disabled = !draft
  $<HTMLButtonElement>('#send').disabled = !draft && !queue.length // 送信待ちがあれば、書きかけがなくても送れる
}
$('#comment').oninput = syncButtons

// Claude が croquis wait で待っているか、受け取って処理しているかを、2 秒おきにサーバーへ聞く
async function pollWait() {
  const s = await api('status').catch(() => null)
  const [state, text, title] = s?.processing ? ['processing', 'Claude 処理中', 'Claude がフィードバックを受け取って、対応しています']
    : s?.waiting ? ['waiting', 'Claude 待機中', '送るとすぐに Claude へ届きます']
    : ['idle', 'Claude は待っていません', '送ったあと、Claude に「フィードバックを見て」と伝えてください']
  Object.assign($('#wait'), { textContent: text, title }).dataset.state = state
}
setInterval(pollWait, 2000)
pollWait()

// いまのコメントと赤ペンを、送信待ちに加える
async function enqueue() {
  const comment = $<HTMLInputElement>('#comment')
  if (current == null || (!comment.value && !sketch.children.length)) return
  queue.push({ croquis: current, comment: comment.value, marks: marks(), png: await snapshot() })
  comment.value = ''
  if ($<HTMLInputElement>('#clear-after').checked) {
    sketch.replaceChildren()
    saveSketch()
  }
  renderQueue()
}
$('#enqueue').onclick = enqueue

$<HTMLFormElement>('#fb').onsubmit = async (e) => {
  e.preventDefault()
  await enqueue() // 書きかけがあれば、それも一緒に送る
  if (!queue.length) return
  // 1 通にまとめて送る。サーバーが一度に書ききるので、croquis wait が一部だけを読むことがない
  hot.send('croquis:feedback', { items: queue })
  queue = []
  renderQueue()
}
hot.on('croquis:saved', ({ ids }) => ($('#msg').textContent = `送信しました (${ids.length} 件)`))

// ---- 初期表示と後片付け ----

if (ID == null) {
  // # なしで開いたら、空のクロッキーを作って、そのタブにする（ユーザーが下絵を描いて送るとき）
  const { id } = await fetch(API + 'croquis', { method: 'POST', body: '{}' }).then((r) => r.json())
  location.replace('#' + id)
  location.reload()
} else {
  await show()
  if (current != null) hot.send('croquis:view', { id: ID })
}
// # を書き換えたら、そのクロッキーのタブとして開き直す
addEventListener('hashchange', () => location.reload())
// タブを閉じたら、サーバーがこのクロッキーを消す。リロードでも送られるが、サーバーは猶予を置くので消えない。
// メモリ節約でタブが破棄されたときは pagehide が起きないので、消えない
addEventListener('pagehide', (e) => {
  if (current != null && !e.persisted) navigator.sendBeacon(`${API}croquis/${ID}/close`)
})
