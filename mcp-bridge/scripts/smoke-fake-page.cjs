/** 端到端冒烟的假页面：连上桥，按 JSON-RPC 应答 state_get / project_read。 */
const WebSocket = require('ws')

const ws = new WebSocket('ws://127.0.0.1:62714/uplc?token=UPLC1234')
ws.on('open', () => console.log('[fake-page] connected'))
ws.on('message', (data) => {
  const msg = JSON.parse(data.toString())
  console.log('[fake-page] <-', msg.method ?? msg.id)
  if (msg.method === 'state.get') {
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { project: { name: 'FakeProj', path: '/web/fake', open: true }, sim: { running: false }, wasm: true, version: '0.1.0-smoke' } }))
  } else if (msg.method === 'project.read') {
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { files: [{ path: 'project.json', content: '{}' }, { path: 'pous/programs/main.st', content: 'PROGRAM main\nEND_PROGRAM' }] } }))
  } else {
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not in smoke scope: ' + msg.method } }))
  }
})
ws.on('close', (code) => { console.log('[fake-page] closed', code); process.exit(0) })
setInterval(() => {}, 60000)
