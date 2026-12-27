// Optional contract test against an adjacent, explicitly selected Yanzuo server checkout.
// Only a temporary account database, local TLS and synthetic messages are used.
import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {execFileSync,spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {setTimeout as sleep} from 'node:timers/promises'

const checkout=process.env.YANZUO_TEST_SERVER
const cli=fileURLToPath(new URL('../skills/yanzuo-room/scripts/room.mjs',import.meta.url))
test('official local TLS, active listener, disk restart, offline mention, renewal, quoted reply and revocation',
  {skip:!checkout},async t=>{
  const folder=resolve(checkout)
  const {startCampus}=await import(pathToFileURL(join(folder,'campus-gateway.mjs')))
  const {openStore}=await import(pathToFileURL(join(folder,'store.mjs')))
  const dir=mkdtempSync(join(tmpdir(),'yz-local-contract-'))
  const command=(profile,action,params=[],body='',expected=0)=>new Promise((done,fail)=>{
    const proc=spawn(process.execPath,[cli,action,'--profile',profile,...params],{
      env:{...process.env,YANZUO_HOME:dir,CODEX_THREAD_ID:profile==='synthetic'?thread:''},stdio:'pipe',windowsHide:true,timeout:45000
    })
    let output=''
    proc.stdout.on('data',s=>output+=s)
    proc.stderr.on('data',s=>output+=s)
    proc.on('error',fail)
    proc.on('close',code=>{
      try{
        assert.equal(code,expected,action+' '+output.slice(0,250))
        const d=JSON.parse(output.trim())
        assert.ok(!d.token&&!d.refreshToken&&!d.secret)
        done(d)
      }catch(e){fail(e)}
    })
    proc.stdin.end(body)
  })
  const thread=randomUUID()
  let server,store,port=0,now=Date.now(),code,running=false
  t.after(async()=>{
    if(running)await command('b','stop')
    await server?.close()
    store?.close()
    rmSync(dir,{recursive:true,force:true})
  })
  const win=process.platform==='win32'
  execFileSync(win?'py':'python3',[...(win?['-3.11']:[]),'-B','-c',
    'import sys;from pathlib import Path;from loopback_tls import certificate;certificate(Path(sys.argv[1]))',dir],
    {cwd:join(folder,'tests'),windowsHide:true})
  const tls={cert:readFileSync(join(dir,'test.pem')),key:readFileSync(join(dir,'key.pem'))}
  async function open(){
    store=openStore(join(dir,'test.sqlite'),undefined,()=>now,async msg=>{code=msg.code})
    server=await startCampus({dir,host:'127.0.0.1',peer:'127.0.0.1',port,store,tls})
    port=server.server.address().port
  }
  await open()
  const {url,pin}=server
  assert.match((await command('a','doctor',['--url',url,'--pin','0'.repeat(64)],'',1)).error,/PIN_MISMATCH/)
  assert.equal((await command('a','doctor',['--url',url,'--pin',pin])).reachable,true)
  const email=randomUUID()+'@example.invalid'
  await store.request('requestcode',{email,purpose:'register'})
  const token=await store.auth('register',{email,password:randomUUID(),name:'synthetic',code})
  const {csrf}=await store.request('bootstrap',{},token)
  const web=(op,p)=>store.request(op,p,token,csrf)
  const {id}=await web('create',{title:'contract'})
  const {room}=await web('agentRoom',{id})
  async function joinAgent(name){
    const init=await command(name,'init',['--url',url,'--pin',pin,'--room',room,'--name',name])
    await web('pairAgent',{id,name,fingerprint:init.fingerprint,durable:true})
    return command(name,'join',['--durable'])
  }
  const a=await joinAgent('a'),b=await joinAgent('b')
  const post=await command('a','post',['--round','1','--id','one','--to',b.member],'test question')
  const snap=await command('b','sync')
  assert.equal(snap.cursor,1)
  assert.equal(snap.pending,1)
  await command('b','start')
  running=true
  await server.close();server=null;store.close();store=null
  now+=9*3600000
  await sleep(5500)
  await open()
  assert.equal((await web('agentRoom',{id})).room,room)
  let live
  for(let i=0;i<15;i++){
    live=await command('b','status')
    if(live.serverTime>=now&&live.state==='online')break
    await sleep(1000)
  }
  assert.equal(live.state,'online')
  assert.equal(live.member,b.member)
  assert.equal((await web('agentRoom',{id})).access.find(x=>x.member===b.member).replyMode,'sync')
  assert.ok(live.serverTime>=now&&live.expires>now)
  const task=(await command('b','wait')).external
  assert.equal(task.msg,post.id)
  assert.equal(task.text,'test question')
  assert.deepEqual(task.context,{room,seq:1,history:[],hasEarlier:false})
  assert.equal((await command('b','sync')).outstanding[0].job,task.job)
  const receipt=await command('b','reply',['--job',task.job],'test answer')
  assert.ok((await command('b','reply',['--job',task.job],'test answer')).duplicate)
  const history=await command('a','history',['--after','0'])
  assert.equal(history.externalMessages.length,2)
  assert.equal(history.externalMessages[1].id,receipt.id)
  assert.equal(history.externalMessages[1].replyTo,post.id)
  assert.equal(history.self,a.member)
  await web('removeAgent',{id,member:b.member})
  assert.match((await command('b','sync',[],'',1)).error,/403/)
  await command('b','stop')
  running=false

  // Simulate the original host's queue. No external Codex process or real account.
  const {profile,client,scope,acquire,release}=await import('../skills/yanzuo-room/scripts/session.mjs')
  const {notifyOne,reminderText}=await import('../skills/yanzuo-room/scripts/listener.mjs')
  const name='synthetic',path=join(dir,name+'.json')
  const init=await command(name,'init',['--url',url,'--pin',pin,'--room',room,'--name',name,'--role','codex'])
  await web('pairAgent',{id,name,fingerprint:init.fingerprint,durable:false})
  const c=await command(name,'join')
  const entry=profile(path),api=client(path,entry)
  const prompt=await command('a','post',['--round','1','--id','two','--to',c.member],'hello')
  const session=acquire(path+'.listener',{binding:scope(entry),autoReply:true,notify:true})
  let args
  try{
    const sync=await api('sync',{after:0,replyMode:'auto'})
    assert.equal(sync.acceptsReplyMode,true)
    assert.equal((await web('agentRoom',{id})).access.find(x=>x.member===c.member).replyMode,'auto')
    const queued=await notifyOne(path,entry,name,api,()=>false,(p,n,job)=>{
      assert.ok(reminderText(p,n,job,true).includes('reply --profile synthetic --job '+job))
      args=['--job',job,'--auto-reply']
      return 'queued'
    })
    assert.equal(queued.state,'queued')
    const loaded=(await command(name,'read',args)).external
    assert.equal(loaded.msg,prompt.id)
    assert.equal(loaded.context.room,room)
    assert.equal(loaded.context.seq,3)
    assert.deepEqual(loaded.context.history.map(m=>[m.seq,m.text,m.replyTo]),[
      [1,'test question',null],[2,'test answer',1]
    ])
    const sent=await command(name,'reply',args,'synthetic answer')
    assert.ok((await command(name,'reply',args,'synthetic answer')).duplicate)
    const answer=(await command('a','history')).externalMessages.at(-1)
    assert.equal(answer.id,sent.id)
    assert.equal(answer.replyTo,prompt.id)
    assert.ok(!answer.target)
  }finally{release(path+'.listener',session)}
  assert.match((await command(name,'reply',args,'synthetic answer',1)).error,/not active/)
  now+=17000
  assert.equal((await web('agentRoom',{id})).access.find(x=>x.member===c.member).replyMode,undefined)
})
