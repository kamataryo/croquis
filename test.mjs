// API の一巡を確かめる。一時ディレクトリと別のポートを使うので、動いているビューアには触らない
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'vite'

process.env.CROQUIS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'croquis-'))
process.env.CROQUIS_GRACE_MS = '200'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const server = await createServer({ server: { port: 5198 }, logLevel: 'silent' })
await server.listen()

const call = async (method, p, body, headers) => {
  const r = await fetch('http://127.0.0.1:5198/__croquis/api/' + p, { method, headers, body: body && JSON.stringify(body) })
  return [r.status, await r.json()]
}

try {
  const [created, { id, drawingPath }] = await call('POST', 'croquis', { title: 'テスト' })
  assert.equal(created, 201)
  assert.equal(drawingPath, path.join(process.env.CROQUIS_DIR, String(id), 'drawing.svg'))

  fs.writeFileSync(drawingPath, '<svg xmlns="http://www.w3.org/2000/svg"/>')
  const [, got] = await call('GET', `croquis/${id}`)
  assert.equal(got.meta.title, 'テスト')
  assert.match(got.drawing, /<svg/)

  await call('PUT', `croquis/${id}`, { title: '改題' })
  assert.deepEqual((await call('GET', 'croquis'))[1].map((c) => [c.id, c.title]), [[id, '改題']])

  assert.deepEqual((await call('GET', 'status'))[1], { open: [], waiting: false, processing: false })
  // base を付ける前のパスでも応える
  assert.equal((await fetch('http://127.0.0.1:5198/api/status')).status, 200)

  // 枠（iframe で並べる画面）は meta に入る。作るときにも、あとからでも渡せる
  const frames = { base: 'http://localhost:5080', columns: [{ width: 390, panes: [{ id: 'portal', path: '/' }] }] }
  const [, { id: fid }] = await call('POST', 'croquis', { frames })
  assert.deepEqual((await call('GET', `croquis/${fid}`))[1].meta.frames, frames)
  await call('PUT', `croquis/${fid}`, { frames: { ...frames, base: 'http://localhost:3000' } })
  const [, { meta }] = await call('GET', `croquis/${fid}`)
  assert.deepEqual([meta.frames.base, meta.title], ['http://localhost:3000', `croquis ${fid}`])
  await call('DELETE', `croquis/${fid}`)
  // croquis wait はヘッダーを付けて聞きに来る。それで「待っている」になる
  await call('GET', 'croquis', undefined, { 'X-Croquis-Wait': '1' })
  assert.equal((await call('GET', 'status'))[1].waiting, true)

  // フィードバックはブラウザが ws で書く。ここではファイルを置いて、読み出しと既読を確かめる
  const fdir = path.join(process.env.CROQUIS_DIR, String(id), 'feedback')
  fs.mkdirSync(fdir)
  fs.writeFileSync(path.join(fdir, 'fb-1.json'), JSON.stringify({ id: 'fb-1', snapshot: 'feedback/fb-1.png' }))
  const [, fbs] = await call('GET', `croquis/${id}/feedback`)
  assert.equal(fbs[0].snapshotPath, path.join(fdir, 'fb-1.png'))
  await call('DELETE', `croquis/${id}/feedback`)
  assert.deepEqual((await call('GET', `croquis/${id}/feedback`))[1], [])

  // まとめて送ったフィードバックが、1 通で全部書かれる（ブラウザの代わりに Vite の ws へ直接送る）
  const ws = new WebSocket(`ws://127.0.0.1:5198/__croquis/?token=${server.config.webSocketToken}`, 'vite-hmr')
  await new Promise((ok, ng) => Object.assign(ws, { onopen: ok, onerror: ng }))
  const saved = new Promise((ok) => (ws.onmessage = (e) => JSON.parse(e.data).event === 'croquis:saved' && ok(JSON.parse(e.data).data)))
  const items = [{ croquis: id, comment: 'a', marks: [] }, { croquis: id, comment: 'b', marks: [] }, { croquis: 999, comment: 'x' }]
  const wsSend = (event, data) => ws.send(JSON.stringify({ type: 'custom', event, data }))
  // アンカーの状態は、ビューアが知らせてきたものをそのまま返す。知らせが来るまでは null
  assert.equal((await call('GET', `croquis/${id}/anchors`))[1], null)
  wsSend('croquis:anchors', { id, anchors: [{ id: 'a', frame: 'portal', anchor: 'text=確定', state: 'ok' }] })
  wsSend('croquis:feedback', { items })
  assert.equal((await saved).ids.length, 2)
  assert.deepEqual((await call('GET', `croquis/${id}/feedback`))[1].map((f) => f.comment), ['a', 'b'])
  assert.equal((await call('GET', `croquis/${id}/anchors`))[1][0].state, 'ok')
  // croquis wait が受け取ってから既読にするまでは「処理中」
  await call('GET', `croquis/${id}/feedback`, undefined, { 'X-Croquis-Wait': '1' })
  assert.deepEqual([(await call('GET', 'status'))[1]].map((s) => [s.waiting, s.processing]), [[false, true]])
  await call('DELETE', `croquis/${id}/feedback`)
  assert.equal((await call('GET', 'status'))[1].processing, false)

  // 守り：ほかのサイトからの呼び出し、数字でない id、壊れた JSON
  assert.equal((await call('POST', 'croquis', {}, { Origin: 'https://evil.example' }))[0], 403)
  assert.equal((await call('GET', 'croquis/..%2F..'))[0], 404)
  const bad = await fetch('http://127.0.0.1:5198/__croquis/api/croquis', { method: 'POST', body: '{' })
  assert.equal(bad.status, 400)

  // 後片付け：タブが閉じた合図のあと、猶予を過ぎたら消える
  const alive = async (n) => (await call('GET', `croquis/${n}`))[0] === 200
  const close = (n) => call('POST', `croquis/${n}/close`)
  // タブが開いている間は「開いている」に出る
  wsSend('croquis:view', { id })
  await sleep(50)
  assert.deepEqual((await call('GET', 'status'))[1].open, [id])
  // リロード：合図は来るが、タブがつながっているので消えない
  await close(id)
  await sleep(400)
  assert.ok(await alive(id))
  // 閉じても、未読のフィードバックがあるうちは消えない。既読になってから消える
  fs.mkdirSync(fdir)
  fs.writeFileSync(path.join(fdir, 'fb-2.json'), '{}')
  ws.close()
  await sleep(50)
  assert.deepEqual((await call('GET', 'status'))[1].open, [])
  await close(id)
  await sleep(400)
  assert.ok(await alive(id))
  await call('DELETE', `croquis/${id}/feedback`)
  await sleep(400)
  assert.ok(!(await alive(id)))
  // 合図が来ていないもの（まだ開いていない）は消えない
  const [, { id: id2 }] = await call('POST', 'croquis', {})
  await sleep(400)
  assert.ok(await alive(id2))

  await call('DELETE', `croquis/${id2}`)
  assert.equal((await call('GET', `croquis/${id2}`))[0], 404)
  console.log('ok')
} finally {
  await server.close()
  fs.rmSync(process.env.CROQUIS_DIR, { recursive: true })
}
