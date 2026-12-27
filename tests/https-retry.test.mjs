import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer as tcp} from 'node:net'
import {createServer as https} from 'node:https'
import {once} from 'node:events'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {connect} from '../skills/yanzuo-room/scripts/transport.mjs'

test('TLS resets before submission stop after three attempts',async t=>{
  let count=0
  const server=tcp(socket=>{count++;socket.destroy()})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>server.close())
  const call=connect({url:'https://127.0.0.1:'+server.address().port})
  await assert.rejects(call('about'),{code:'ECONNRESET'})
  assert.equal(count,3)
})

const checkout=process.env.YANZUO_TEST_SERVER
test('TLS reconnect submits once, never retries a lost response or certificate error',{skip:!checkout},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'yz-reset-test-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const win=process.platform==='win32'
  execFileSync(win?'py':'python3',[...(win?['-3.11']:[]),'-B','-c',
    'import sys;from pathlib import Path;from loopback_tls import certificate;certificate(Path(sys.argv[1]))',dir],
    {cwd:join(checkout,'tests'),windowsHide:true})
  let attempts=0,handled=0
  const ca=join(dir,'test.pem')
  const server=https({key:readFileSync(join(dir,'key.pem')),cert:readFileSync(ca)},async(req,res)=>{
    for await(const chunk of req){} // consume the complete request before dropping the response
    handled++
    if(handled===2)return req.socket.destroy()
    res.end('{"ok":true}')
  })
  server.prependListener('connection',socket=>{
    if(++attempts===1)socket.destroy()
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.close();server.closeAllConnections()})
  const url='https://127.0.0.1:'+server.address().port
  const call=connect({url,ca})
  assert.deepEqual(await call('post',{text:'synthetic'}),{ok:true})
  assert.equal(attempts,2)
  assert.equal(handled,1)
  await assert.rejects(call('post',{text:'synthetic'}),{code:'ECONNRESET'})
  assert.equal(handled,2)
  const before=attempts
  await assert.rejects(connect({url})('about'),{code:'DEPTH_ZERO_SELF_SIGNED_CERT'})
  assert.equal(attempts,before+1)
  assert.equal(handled,2)
})
