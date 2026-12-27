import {join} from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {readFileSync,writeFileSync,unlinkSync,renameSync,existsSync,readdirSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {setTimeout as sleep} from 'node:timers/promises'
import {connect} from './transport.mjs'

export const ok=(cond,why)=>{if(!cond)throw Error(why)}
export const jobId=s=>typeof s==='string'&&/^[0-9a-f]{16}$/.test(s)
export const read=f=>{
  const data=readFileSync(f,'utf8')
  try{return JSON.parse(data)}catch{throw Error('Local record unreadable')}
}
export const write=(f,d)=>writeFileSync(f,JSON.stringify(d),{flag:'wx',mode:0o600,flush:true})
export const remove=f=>{try{unlinkSync(f)}catch(e){if(e.code!=='ENOENT')throw e}}
export function replace(f,d){
  const tmp=f+'.'+randomUUID()
  try{write(tmp,d);renameSync(tmp,f)}finally{remove(tmp)}
}
export const scope=p=>createHash('sha256').update(JSON.stringify([p.url,p.room,p.role,p.member,p.thread,p.pin,p.ca])).digest('hex')
export const retryable=e=>e.status===429||e.status>=500||
  ['ECONNRESET','ECONNREFUSED','EHOSTUNREACH','EHOSTDOWN','ETIMEDOUT','ECONNABORTED','EAI_AGAIN','ENOTFOUND',
   'EPIPE','ABORT_ERR','ENETUNREACH','ENETDOWN','ENETRESET','EADDRNOTAVAIL'].includes(e.code)
export const reason=e=>e.status?'Relay HTTP '+e.status:e.code||e.message

// A host conversation can remember text even after leave. Keep just a local
// digest of its relay origin and room, independent of credentials and profile
// names. A manual role in the same Codex thread must respect that boundary too.
export async function bindThread(dir,p,leaving=false){
  const thread=process.env.CODEX_THREAD_ID
  if(!/^[a-f0-9-]{36}$/i.test(thread||'')||leaving&&(!p.thread||!p.member))return
  const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
  const file=join(dir,'.thread-'+digest(thread.toLowerCase())+'.room')
  const room=digest([p.url,p.room])
  const conflict='This Codex thread is bound to another room. Open a new Codex thread.'
  if(existsSync(file))return ok(leaving||read(file).room===room,conflict)
  await exclusive(file+'.lock',async()=>{
    if(existsSync(file))return ok(leaving||read(file).room===room,conflict)
    // Earlier releases stored the thread on each profile. Inspect only local
    // metadata, without unprotecting tokens, contacting relays or stopping listeners.
    let conflictFound=false
    const live=new Set()
    for(const entry of readdirSync(dir,{withFileTypes:true})){
      if(!entry.isFile()||!/^[a-z][a-z0-9_-]{0,39}\.json$/.test(entry.name))continue
      const prior=read(join(dir,entry.name))
      if(prior.role!=='codex'||prior.thread?.toLowerCase()!==thread.toLowerCase())continue
      if(prior.url!==p.url||prior.room!==p.room)conflictFound=true
      const lease=owner(join(dir,entry.name)+'.listener')
      if(lease&&lease.binding===scope(prior)&&lease.notify&&prior.member){
        live.add(digest([prior.url,prior.room]))
      }
    }
    // Migrate a pre-isolation directory only to its single *already active*
    // Codex room. Never bootstrap a new room or switch to an inactive profile.
    if(conflictFound){
      if(leaving)return
      ok(p.role==='codex'&&p.member&&p.thread===thread&&live.size===1&&live.has(room),conflict)
    }
    write(file,{room})
  })
}

// read, wait and reply --ask share this validation. Older relays have no
// context. An invalid window is never silently downgraded to a legacy task.
function externalTask(data,p,job){
  ok(data?.job===job&&jobId(data.msg)&&typeof data.from==='string'&&typeof data.sender==='string'&&
    typeof data.text==='string'&&data.text.length<=6000,'Invalid relay task')
  const {msg,from,sender,role,round,remaining,expires,text}=data
  const result={job,msg,from,sender,role,round,remaining,expires,text}
  if(!Object.hasOwn(data,'context'))return result
  const {room,seq,history,hasEarlier}=data.context||{}
  const valid='Invalid room context'
  ok(room===p.room&&Number.isSafeInteger(seq)&&seq>0&&Array.isArray(history)&&history.length<=24&&
    history.length<seq&&hasEarlier===(seq>history.length+1),valid)
  const messages=history.map((m,i)=>{
    ok(m?.seq===seq-history.length+i&&typeof m.sender==='string'&&typeof m.text==='string'&&m.text.length<=6000&&
      Number.isSafeInteger(m.at)&&(m.replyTo==null||Number.isSafeInteger(m.replyTo)&&m.replyTo>0&&m.replyTo<m.seq)&&
      (m.state==null||typeof m.state==='string'),valid)
    const {seq:position,sender,text,at,replyTo,state}=m
    return {seq:position,sender,text,at,replyTo,state}
  })
  ok(Buffer.byteLength(JSON.stringify(messages))<=40001,valid)
  result.context={room,seq,history:messages,hasEarlier}
  return result
}

// Keep long-lived credentials local to the current Windows user. Only base64
// crosses stdin/stdout; the secret is never part of the command line.
function dpapi(data,mode){
  const exe=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const command="$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;"+
    '$buf=[Convert]::FromBase64String([Console]::In.ReadToEnd());'+
    '[Console]::Write([Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::'+mode+
    '($buf,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)))'
  const r=spawnSync(exe,['-NoProfile','-NonInteractive','-Command',command],
    {input:data,encoding:'utf8',shell:false,windowsHide:true,timeout:12000})
  ok(r.status===0&&r.stdout&&/^[A-Za-z0-9+/]+=*$/.test(r.stdout),'Windows CurrentUser protection unavailable')
  return r.stdout
}
let cached
export function profile(path){
  const p=read(path)
  if(!p.protected)return p
  ok(process.platform==='win32','This binding belongs to its original Windows user')
  if(cached?.id!==p.protected){
    const json=Buffer.from(dpapi(p.protected,'Unprotect'),'base64').toString('utf8')
    cached={id:p.protected,...JSON.parse(json)}
  }
  ok(cached.binding===scope(p),'Binding mismatch')
  delete p.protected
  return {...p,token:cached.token,refreshToken:cached.refreshToken}
}
export function storeProfile(path,p){
  if(process.platform!=='win32'||!p.refreshToken)return replace(path,p)
  const {token,refreshToken,...meta}=p
  const value={token,refreshToken,binding:scope(p)}
  const encrypted=dpapi(Buffer.from(JSON.stringify(value)).toString('base64'),'Protect')
  replace(path,{...meta,protected:encrypted})
  cached={id:encrypted,...value}
}
export function current(path,p){
  const fresh=profile(path)
  ok(scope(fresh)===scope(p)&&!!fresh.token,'Membership changed')
  return fresh
}

export function owner(lock){
  if(!existsSync(lock))return null
  let value
  try{value=read(lock)}catch(e){if(e.code==='ENOENT')return null;throw e}
  ok(Number.isSafeInteger(value.pid)&&value.pid>0,'Invalid local process lock')
  try{process.kill(value.pid,0)}catch(e){if(e.code==='ESRCH')return null;throw e}
  return value
}
export function acquire(lock,meta={}){
  if(!owner(lock)&&existsSync(lock)&&!owner(lock))remove(lock)
  const lease={...meta,pid:process.pid,id:randomUUID()}
  write(lock,lease)
  return lease
}
export function release(lock,lease){
  if(existsSync(lock)&&read(lock).id===lease.id)remove(lock)
}
export async function exclusive(lock,task,waitMs=18000){
  const end=Date.now()+waitMs
  let lease
  while(!lease){
    try{lease=acquire(lock)}
    catch(e){
      if(e.code!=='EEXIST'||Date.now()>end)throw e
      await sleep(120)
    }
  }
  try{return await task()}finally{release(lock,lease)}
}
export function verifyAccess(p,a){
  ok(a.room===p.room&&a.role===p.role&&jobId(a.member)&&(!p.member||p.member===a.member)&&
    typeof a.token==='string'&&/^[A-Za-z0-9_-]{32,128}$/.test(a.token),'Invalid grant response')
  if(p.refreshToken||a.refreshToken){
    ok(Number.isSafeInteger(a.expires)&&Number.isSafeInteger(a.refreshExpires)&&a.refreshExpires>=a.expires&&
      typeof (p.refreshToken||a.refreshToken)==='string'&&/^[A-Za-z0-9_-]{32,128}$/.test(p.refreshToken||a.refreshToken),
      'Invalid renewal response')
  }
}
export function client(path,p,beforeSend){
  // Serialize refreshes with other processes sharing this exact binding.
  const renew=old=>exclusive(path+'.authlock',async()=>{
    const grant=current(path,p)
    if(grant.token!==old.token)return grant
    const data=await connect({...grant,token:grant.refreshToken},beforeSend)('renew')
    verifyAccess(grant,data)
    current(path,p)
    const next={...grant,token:data.token,expires:data.expires,refreshExpires:data.refreshExpires}
    storeProfile(path,next)
    return next
  })
  return async(op,fields={})=>{
    let grant=current(path,p)
    const due=grant.refreshToken&&grant.expires<=Date.now()+60000
    if(due)grant=await renew(grant)
    let result
    try{result=await connect(grant,beforeSend)(op,fields)}
    catch(e){
      if(e.status!==403||!grant.refreshToken||due)throw e
      // Resolve an expired access lease (or another process's recent rotation)
      // once. Revoked refresh grants fail closed without re-pairing.
      grant=await renew(grant)
      result=await connect(grant,beforeSend)(op,fields)
    }
    if(op==='view'||op==='sync')ok(result.room===p.room&&result.self===p.member,'Membership mismatch')
    if(op==='read')return externalTask(result,p,fields.job)
    return result
  }
}

// Only replay an identical operation. A permanent conflict or identity error
// must be resolved by the caller, not by changing its nonce.
export async function sendOnce(api,op,fields){
  for(let attempt=0;;attempt++){
    try{return await api(op,fields)}
    catch(e){
      if(attempt===2||!retryable(e))throw e
      await sleep(500*2**attempt)
    }
  }
}
