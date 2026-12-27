import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtempSync,rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {acquire,release,scope,write} from '../skills/yanzuo-room/scripts/session.mjs'

const cli=fileURLToPath(new URL('../skills/yanzuo-room/scripts/room.mjs',import.meta.url))
for(const change of ['stop','restart','unchanged']){
 test('automatic reply retries require the same live listener: '+change,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'yz-reply-stop-'))
  const path=join(dir,'sample.json'),lock=path+'.listener'
  const thread=randomUUID(),posts=[]
  let run
  const server=createServer(async(req,res)=>{
   let body=''
   for await(const chunk of req)body+=chunk
   posts.push({url:req.url,body})
   if(posts.length===1){
    if(change==='stop')write(path+'.stop',{id:run.id})
    if(change==='restart'){
     release(lock,run)
     run=acquire(lock,mode)
    }
    res.statusCode=503
   }
   res.end('{"ok":true}')
  })
  t.after(()=>{
   server.close()
   if(run)release(lock,run)
   rmSync(dir,{recursive:true,force:true})
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const p={url:'http://127.0.0.1:'+server.address().port,room:'12345678',role:'codex',
   member:'1111111111111111',thread,token:'x'.repeat(32)}
  write(path,p)
  const mode={binding:scope(p),notify:true,autoReply:true}
  run=acquire(lock,mode)
  const env={...process.env,HOME:dir,USERPROFILE:dir,YANZUO_HOME:dir,CODEX_THREAD_ID:thread}
  const result=await new Promise((resolve,reject)=>{
   const proc=execFile(process.execPath,[cli,'reply','--profile','sample','--job','0123456789abcdef','--auto-reply'],
    {env,cwd:dir,windowsHide:true,timeout:10000},(e,stdout)=>{
     try{resolve({code:e?.code??0,data:JSON.parse(stdout)})}catch(error){reject(error)}
    })
   proc.stdin.end('synthetic answer')
  })
  assert.equal(posts[0]?.url,'/api/reply')
  if(change==='unchanged'){
   assert.equal(result.code,0)
   assert.equal(result.data.ok,true)
   assert.equal(posts.length,2)
   assert.deepEqual(posts[0],posts[1])
  }else{
   assert.equal(posts.length,1)
   assert.equal(result.code,1)
   assert.match(result.data.error,/not active/)
  }
 })
}
