import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {createServer} from 'node:http'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {mkdtempSync,rmSync,readFileSync,existsSync} from 'node:fs'
import {setTimeout as sleep} from 'node:timers/promises'

const cli=fileURLToPath(new URL('../skills/yanzuo-room/scripts/room.mjs',import.meta.url))
const token=()=>randomBytes(24).toString('base64url')
const id=n=>n.toString(16).padStart(16,'0')
const member=id(800),room='12345678'

async function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'yz-connector-test-'))
  const file=join(dir,'fake.json')
  const command=(args,input,expected=0)=>new Promise((done,fail)=>{
    const proc=spawn(process.execPath,[cli,...args.split(' '),'--profile','fake'],{
      env:{...process.env,YANZUO_HOME:dir,CODEX_THREAD_ID:''},stdio:'pipe',windowsHide:true,timeout:45000
    })
    let text='',error=''
    proc.stdout.on('data',s=>text+=s)
    proc.stderr.on('data',s=>error+=s)
    proc.on('error',fail)
    proc.on('close',code=>{
      try{
        assert.equal(code,expected,args+' '+error+' '+text)
        assert.ok(!text.includes(state.refresh)&&!text.includes(state.access))
        done(JSON.parse(text.trim()))
      }catch(e){fail(e)}
    })
    proc.stdin.end(input)
  })
  const state={total:0,access:token(),refresh:token(),posts:[],renewals:0,queries:[],joins:0}
  const grant=()=>({room,member,role:'agent',token:state.access,expires:Date.now()+8*3600000,refreshExpires:Date.now()+30*86400000})
  const server=createServer(async(req,res)=>{
    let body=''
    for await(const c of req)body+=c
    const fields=JSON.parse(body),auth=req.headers.authorization
    function respond(data,status=200){
      res.writeHead(status,{'content-type':'application/json'})
      res.end(JSON.stringify(data))
    }
    const op=req.url.slice(5)
    if(op==='about')return respond({protocol:'yanzuo/1',roles:['agent']})
    if(fields.room!==room||!auth||state.revoked)return respond({},403)
    if(op==='join'){
      if(fields.durable&&state.reject)return respond({},409)
      if(++state.joins!==1)return respond({},409)
      return respond({...grant(),...(fields.durable?{refreshToken:state.refresh}:{})})
    }
    if(op==='renew'&&auth==='Bearer '+state.refresh){
      state.access=token()
      state.renewals++
      return respond(grant())
    }
    if(auth!=='Bearer '+state.access)return respond({},403)
    if(op==='view')return respond({room,self:member,status:'open',round:1,people:[],messages:[]})
    if(op==='post'){
      state.posts.push(fields)
      if(state.posts.length===1)return req.socket.destroy()
      return respond({id:id(500),duplicate:true})
    }
    if(op==='sync'){
      const {after,limit}=fields
      state.queries.push(after)
      const cursor=Math.min(after+limit,state.total)
      const messages=Array.from({length:cursor-after},(_,i)=>{
        const seq=i+after+1
        return {seq,id:id(seq),by:member,target:'',replyTo:'',text:'SYNTHETIC_BODY_'+seq}
      })
      if(state.gap)messages[0].seq++
      return respond({room,self:state.wrong?id(22):member,messages,cursor,more:cursor<state.total,
        pending:1,now:Date.now(),outstanding:[{msg:id(7),job:id(8),from:id(9),state:'opened',expires:Date.now()+10000}]})
    }
    if(op==='leave')return respond({ok:true})
    respond({},400)
  })
  const open=port=>new Promise(resolve=>server.listen(port,'127.0.0.1',resolve))
  const shut=()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections()})
  await open(0)
  const port=server.address().port
  t.after(async()=>{
    if(existsSync(file+'.listener'))await command('stop')
    if(server.listening)await shut()
    rmSync(dir,{recursive:true,force:true})
  })
  await command('init --url http://127.0.0.1:'+port+' --room '+room+' --name synthetic')
  return {state,command,file,shut,reopen:()=>open(port)}
}

test('durable grant, renewal, account isolation, restart catch-up and replay of a lost receipt',async t=>{
  const {state,command,file}=await fixture(t)
  state.reject=true
  assert.match((await command('join --durable',null,1)).error,/409/)
  state.reject=false
  assert.equal((await command('join --durable')).durable,true)
  if(process.platform==='win32'){
    const raw=readFileSync(file,'utf8')
    assert.ok(!raw.includes(state.access)&&!raw.includes(state.refresh))
  }
  state.total=221
  const s=await command('sync')
  assert.equal(s.cursor,221)
  assert.equal(s.pending,1)
  assert.equal(s.outstanding[0].job,id(8))
  assert.deepEqual(state.queries,[0,100,200])
  assert.ok(!readFileSync(file+'.progress','utf8').includes('SYNTHETIC_BODY'))
  state.access=token()
  state.total=224
  assert.equal((await command('sync')).received,3)
  assert.equal(state.renewals,1)
  const history=await command('history --after 0 --limit 2')
  assert.equal(history.externalMessages[0].text,'SYNTHETIC_BODY_1')
  state.wrong=true
  assert.match((await command('sync',null,1)).error,/Membership mismatch/)
  state.wrong=false;state.gap=true;state.total++
  assert.match((await command('sync',null,1)).error,/checkpoint unchanged/)
  assert.equal((await command('status')).cursor,224)
  state.gap=false
  assert.equal((await command('post --id first --round 1','hello')).duplicate,true)
  assert.equal(state.posts.length,2)
  assert.deepEqual(state.posts[0],state.posts[1])
  state.revoked=true
  assert.match((await command('sync',null,1)).error,/403/)
  await command('leave')
  assert.ok(!existsSync(file)&&!existsSync(file+'.progress'))
})

test('background connector, no implicit dispatch, outage recovery, stop and restart',async t=>{
  const {state,command,file,shut,reopen}=await fixture(t)
  assert.equal((await command('join')).durable,false)
  assert.match((await command('listen --notify',null,1)).error,/original Codex/)
  assert.match((await command('listen --auto-reply',null,1)).error,/original Codex/)
  state.total=4
  const waitFor=async check=>{
    for(let i=0;i<100;i++){
      if(check())return
      await sleep(200)
    }
    throw Error('listener state did not converge')
  }
  const local=name=>existsSync(file+name)?JSON.parse(readFileSync(file+name,'utf8')):{}
  assert.equal((await command('start')).running,true)
  await waitFor(()=>local('.progress').cursor===4)
  assert.match((await command('start',null,1)).error,/already running/)
  await shut()
  await waitFor(()=>local('.status').state==='reconnecting')
  state.total=18
  await reopen()
  await waitFor(()=>local('.progress').cursor===18)
  assert.equal((await command('stop')).stopped,true)
  assert.equal((await command('status')).running,false)
  state.total=19
  assert.equal((await command('start')).running,true)
  await waitFor(()=>local('.progress').cursor===19)
  assert.equal(state.queries.at(-1),18)
  assert.equal((await command('leave')).removed,true)
  assert.equal(state.posts.length,0)
  assert.ok(!existsSync(file+'.listener')&&!existsSync(file+'.inbox'))
})

test('Codex direct replies require explicit mode and stay bound to one job, never injecting external text',async()=>{
  const {reminderText}=await import('../skills/yanzuo-room/scripts/listener.mjs')
  const p={room,role:'codex',member,token:'DO-NOT-SEND',text:'RAW-TEXT'}
  const read=reminderText(p,'work',id(32))
  assert.match(read,/仅取件/)
  assert.doesNotMatch(read,/room.mjs reply/)
  const auto=reminderText(p,'work',id(32),true)
  assert.ok(auto.includes('room.mjs read --profile work --job '+id(32)))
  assert.ok(auto.includes('room.mjs reply --profile work --job '+id(32)))
  assert.match(auto,/--auto-reply/)
  assert.doesNotMatch(auto,/DO-NOT-SEND|RAW-TEXT|--ask/)
  assert.throws(()=>reminderText(p,'bad profile',id(32),true))
})

test('reminder dispatch journal survives a lost mark response and an interrupted notification',async t=>{
  const {notifyOne}=await import('../skills/yanzuo-room/scripts/listener.mjs')
  const {write}=await import('../skills/yanzuo-room/scripts/session.mjs')
  const dir=mkdtempSync(join(tmpdir(),'yz-reminder-test-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const p={url:'http://127.0.0.1:5012',role:'codex',room,member,token:token(),thread:'synthetic'}
  const path=join(dir,'note.json')
  write(path,p)
  let dispatches=0,markAttempts=0,consumed=false
  const calls=[]
  const api=async(op,payload)=>{
    calls.push(op)
    if(op==='next')return consumed?{status:'open',consumed:true}:{status:'open',job:id(800)}
    assert.equal(op,'mark')
    assert.equal(payload.state,'queued')
    if(++markAttempts===1)throw Error('lost')
  }
  // Injection only for this test. No Codex executable is started.
  const dispatch=()=>{dispatches++;return 'queued'}
  const handle=()=>notifyOne(path,p,'fake',api,()=>false,dispatch)
  await assert.rejects(handle(),/lost/)
  assert.equal((await handle()).state,'queued')
  assert.equal(dispatches,1)
  assert.equal(markAttempts,2)
  consumed=true
  await handle()
  consumed=false
  const interrupted=()=>{dispatches++;throw Error('interrupted')}
  await assert.rejects(notifyOne(path,p,'fake',api,()=>false,interrupted),/interrupted/)
  assert.equal((await handle()).state,'unknown')
  assert.equal(dispatches,2)
  assert.ok(calls.every(item=>item==='next'||item==='mark'))
})
