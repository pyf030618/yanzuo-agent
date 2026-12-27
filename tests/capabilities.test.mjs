import test from 'node:test'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

const cli=fileURLToPath(new URL('../skills/yanzuo-room/scripts/room.mjs',import.meta.url))
const run=promisify(execFile)
function isolated(t){
  const dir=mkdtempSync(join(tmpdir(),'yz-doctor-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const command=async(...args)=>{
    const env={...process.env,YANZUO_HOME:dir,CODEX_THREAD_ID:randomUUID()}
    for(const key of Object.keys(env))if(key.toLowerCase()==='path')delete env[key]
    // Deliberately no Codex binary. Never send messages to the caller's thread.
    env.PATH=dir
    const {stdout}=await run(process.execPath,[cli,...args],{env,cwd:dir,windowsHide:true,timeout:15000})
    return JSON.parse(stdout)
  }
  return {dir,command}
}

test('version reports the installed client without an endpoint or a binding',async t=>{
  const {command,dir}=isolated(t)
  const info=await command('version')
  assert.deepEqual(await command('--version'),info)
  assert.match(info.clientVersion,/^\d+\.\d+\.\d+$/)
  for(const feature of ['durable','start','stop','sync','status','autoReply'])assert.equal(info.capabilities[feature],true)
  assert.deepEqual(readdirSync(dir),[])
})

test('doctor separates the relay, CLI, host queue and local profile without pairing',async t=>{
  const {dir,command}=isolated(t)
  const requests=[]
  const server=createServer((req,res)=>{
    requests.push([req.method,req.url,req.headers.authorization])
    res.writeHead(200,{'content-type':'application/json'})
    res.end(JSON.stringify({protocol:'yanzuo/1',roles:['agent']}))
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  const args=['doctor','--url','http://127.0.0.1:'+server.address().port,'--profile','example']
  const report=await command(...args,'--check-codex')
  assert.equal(report.reachable,true)
  assert.equal(report.codexThreadPresent,true)
  assert.equal(report.codexQueueAvailable,false)
  assert.equal(report.capabilities.autoReply,true)
  assert.equal(report.profileExists,false)
  assert.deepEqual(readdirSync(dir),[])
  writeFileSync(join(dir,'example.json'),'unreadable record')
  const existing=await command(...args)
  assert.equal(existing.profileExists,true)
  assert.equal(existing.codexQueueAvailable,undefined)
  assert.deepEqual(requests,Array(2).fill(['POST','/api/about',undefined]))
})
