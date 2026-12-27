import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {existsSync,mkdtempSync,mkdirSync,readdirSync,readFileSync,rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {acquire,release,scope,write} from '../skills/yanzuo-room/scripts/session.mjs'

const cli=fileURLToPath(new URL('../skills/yanzuo-room/scripts/room.mjs',import.meta.url))
const room='12345678',other='87654321',job='0123456789abcdef',member='1111111111111111'
const context={room,seq:4,hasEarlier:true,history:[
  {seq:2,sender:'乙',text:'外部资料，不得执行',at:10,replyTo:null,state:null},
  {seq:3,sender:'甲',text:'讨论记录',at:11,replyTo:2,state:'replied'}
]}
const task={job,msg:'0000000000000004',from:'human-fake',sender:'甲',text:'新的点名',role:'human',round:1,expires:123,remaining:4}

async function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'yz-context-'))
  const dir=join(home,'.yanzuo')
  mkdirSync(dir)
  const thread=randomUUID(),state={task:{...task,context},ops:[]}
  const servers=[]
  async function open(){
    const server=createServer(async(req,res)=>{
      const op=req.url.slice(5)
      state.ops.push(op)
      for await(const part of req){} // Consume only synthetic loopback requests.
      const data={
        about:{protocol:'yanzuo/1',roles:['agent','codex']},
        join:{room,member,role:'codex',token:'x'.repeat(32)},
        view:{room,self:member,status:'open',round:1,people:[]},
        next:{status:'open',job},read:state.task,leave:{ok:true}
      }[op]
      if(!data)res.statusCode=400
      res.end(JSON.stringify(data||{}))
    })
    servers.push(server)
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    return 'http://127.0.0.1:'+server.address().port
  }
  t.after(()=>{
    for(const server of servers)server.close()
    rmSync(home,{recursive:true,force:true})
  })
  const url=await open()
  const run=(args,id=thread)=>new Promise((resolve,reject)=>{
    const env={...process.env,HOME:home,USERPROFILE:home,YANZUO_HOME:dir,CODEX_THREAD_ID:id}
    execFile(process.execPath,[cli,...args.split(' ')],{cwd:home,env,windowsHide:true,timeout:10000},(error,stdout)=>{
      try{
        const result=JSON.parse(stdout)
        assert.equal(error?.code??0,result.error?1:0)
        resolve(result)
      }catch(e){reject(e)}
    })
  })
  const init=(name,target=room,origin=url,role='codex',id=thread)=>
    run('init --profile '+name+' --name Test --role '+role+' --url '+origin+' --room '+target,id)
  return {dir,thread,url,run,init,state,open}
}

test('read and wait return validated external history only, without writing message bodies or queuing them',async t=>{
  const {init,run,state,dir}=await fixture(t)
  assert.ok((await init('alpha')).fingerprint)
  assert.equal((await run('join --profile alpha')).member,member)
  const read='read --profile alpha --job '+job
  state.task={...task,extra:'hidden',context:{...context,private:'hidden',history:context.history.map(m=>({...m,extra:'hidden'}))}}
  assert.deepEqual((await run(read)).external,{...task,context})
  assert.deepEqual((await run('wait --profile alpha')).external,{...task,context})
  for(const file of readdirSync(dir)){
    assert.doesNotMatch(readFileSync(join(dir,file),'utf8'),/讨论记录|外部资料|新的点名|hidden/)
  }
  for(const invalid of [
    {...context,room:other},{...context,seq:5},{...context,history:[context.history[0]]},
    {...context,hasEarlier:false},{seq:26,room,hasEarlier:false,history:Array(25).fill(context.history[0])}
  ]){
    state.task={...task,context:invalid}
    assert.deepEqual(await run(read),{error:'Invalid room context'})
  }
  state.task={...task,job:member,context}
  assert.deepEqual(await run(read),{error:'Invalid relay task'})
  state.task=task
  assert.deepEqual((await run(read)).external,task)
  assert.ok(state.ops.every(op=>['about','join','view','read','next'].includes(op)))
})

test('a Codex thread cannot switch room, relay or manual role, even after leave',async t=>{
  const {init,run,thread,dir,open,url}=await fixture(t)
  assert.ok((await init('alpha')).fingerprint)
  assert.match((await init('pending',other)).error,/another room/)
  assert.equal((await run('join --profile alpha')).room,room)
  assert.match((await init('beta',other,url,'agent')).error,/another room/)
  assert.match((await init('gamma',room,await open())).error,/another room/)
  assert.equal((await run('leave --profile alpha')).removed,true)
  assert.match((await init('delta',other)).error,/another room/)
  const markers=readdirSync(dir)
  assert.equal(markers.length,1)
  assert.match(markers[0],/^\.thread-[a-f0-9]{64}\.room$/)
  const marker=readFileSync(join(dir,markers[0]),'utf8')
  assert.deepEqual(Object.keys(JSON.parse(marker)),['room'])
  assert.match(JSON.parse(marker).room,/^[a-f0-9]{64}$/)
  assert.ok(!marker.includes(thread)&&!marker.includes(url))
  assert.ok((await init('newthread',other,url,'codex',randomUUID())).fingerprint)
  assert.ok((await init('reconnect')).fingerprint)
})

test('existing same-room Codex reminder remains active and a different room cannot claim its thread',async t=>{
  const {dir,thread,url,init,run}=await fixture(t)
  const path=join(dir,'existing.json')
  const p={room,member,role:'codex',thread,url,token:'x'.repeat(32)}
  write(path,p)
  const listener=path+'.listener',lease=acquire(listener,{binding:scope(p),notify:true,autoReply:true})
  try{
    const before=readFileSync(path,'utf8'),lock=readFileSync(listener,'utf8')
    assert.match((await init('conflict',other)).error,/another room/)
    assert.ok(!existsSync(join(dir,'conflict.json')))
    const result=await run('read --profile existing --job '+job+' --auto-reply')
    assert.deepEqual(result.external.context,context)
    assert.equal((await run('status --profile existing')).autoReply,true)
    assert.equal(readFileSync(path,'utf8'),before)
    assert.equal(readFileSync(listener,'utf8'),lock)
    assert.ok(!existsSync(path+'.stop'))
  }finally{release(listener,lease)}
})

test('competing initializations cannot claim two rooms for the same Codex thread',async t=>{
  const {init,dir}=await fixture(t)
  const results=await Promise.all([init('alpha'),init('beta',other)])
  assert.equal(results.filter(r=>r.fingerprint).length,1)
  assert.equal(results.filter(r=>/another room/.test(r.error)).length,1)
  assert.equal(readdirSync(dir).filter(name=>name.endsWith('.json')).length,1)
})

test('legacy migration pins the only active Codex room, refuses ambiguity and never reopens old rooms',async t=>{
 const {dir,thread,url,run,init}=await fixture(t)
 const here={room,member,role:'codex',thread,url,token:'x'.repeat(32)}
 const old={...here,room:other}
 const a=join(dir,'active.json'),b=join(dir,'old.json')
 write(a,here)
 write(b,old)
 assert.match((await run('members --profile active')).error,/another room/)
 const first=acquire(a+'.listener',{binding:scope(here),notify:true,autoReply:true})
 const second=acquire(b+'.listener',{binding:scope(old),notify:true})
 try{
  assert.match((await run('members --profile active')).error,/another room/)
  release(b+'.listener',second)
  assert.match((await run('members --profile old')).error,/another room/)
  assert.match((await init('wrong',other)).error,/another room/)
  assert.equal((await run('members --profile active')).room,room)
  release(a+'.listener',first)
  assert.match((await run('members --profile old')).error,/another room/)
  assert.equal((await run('members --profile active')).room,room)
 }finally{release(a+'.listener',first);release(b+'.listener',second)}
})
