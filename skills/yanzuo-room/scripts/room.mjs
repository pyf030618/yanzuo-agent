#!/usr/bin/env node
// Yanzuo v1. Node.js 20+. No package installation or background tasks at import.
import {parseArgs} from 'node:util'
import {join,resolve} from 'node:path'
import {homedir} from 'node:os'
import {createHash,randomBytes,randomUUID} from 'node:crypto'
import {mkdirSync,existsSync} from 'node:fs'
import {setTimeout as sleep} from 'node:timers/promises'
import {connect,endpoint,trust} from './transport.mjs'
import {ok,jobId,profile,bindThread,storeProfile,verifyAccess,client,read,write,replace,remove,acquire,release,reason,sendOnce,owner,scope} from './session.mjs'
import {sync,page,listen,start,status,stop,queue,queueAvailable} from './listener.mjs'

const out=obj=>console.log(JSON.stringify(obj))
const profileDir=resolve(process.env.YANZUO_HOME||join(homedir(),'.yanzuo'))
const fingerprint=p=>'YZ1-'+p.role+'-'+createHash('sha256').update(p.secret).digest('hex')
const actions={
  version:'',doctor:'url ca pin check-codex',init:'url ca pin role name room',pair:'',join:'durable',members:'',history:'after limit',
  sync:'',listen:'notify auto-reply',start:'notify auto-reply',stop:'',status:'',
  post:'round to id',wait:'seconds',watch:'seconds',read:'job auto-reply',reply:'job ask auto-reply',decline:'job',leave:''
}
const clientInfo={
  clientVersion:'0.2.0',
  capabilities:{
    durable:actions.join.includes('durable'),sync:Object.hasOwn(actions,'sync'),
    start:Object.hasOwn(actions,'start'),status:Object.hasOwn(actions,'status'),stop:Object.hasOwn(actions,'stop'),
    autoReply:['start','listen','read','reply'].every(a=>actions[a].includes('auto-reply'))
  }
}
function profilePath(name){
  ok(/^[a-z][a-z0-9_-]{0,39}$/.test(name||'')&&!/^(con|prn|aux|nul|com\d|lpt\d)$/.test(name),'Choose --profile starting with a lowercase letter')
  return join(profileDir,name+'.json')
}
const inUse=path=>['','.lock','.inbox','.progress','.listener','.stop','.status','.authlock','.synclock'].some(s=>existsSync(path+s))
async function message(){
  let text=''
  process.stdin.setEncoding('utf8')
  for await(const chunk of process.stdin){
    text+=chunk
    ok(text.length<=1610,'Text too long')
  }
  text=text.trim()
  ok(text&&text.length<=1600,'Send 1 to 1600 characters through stdin')
  return text
}
async function main(){
  const [command,...args]=process.argv.slice(2)
  const action=command==='--version'?'version':command
  ok(Object.hasOwn(actions,action),'Actions: '+Object.keys(actions).join(', '))
  const options={profile:{type:'string'}}
  for(const k of actions[action].split(' ').filter(Boolean))options[k]={type:['ask','notify','durable','auto-reply','check-codex'].includes(k)?'boolean':'string'}
  const {values:v}=parseArgs({args,options,strict:true})
  if(action==='version')return out(clientInfo)
  const autoReply=!!v['auto-reply']
  ok(!autoReply||(!v.notify&&!v.ask),'Use --auto-reply alone, without --notify or --ask')
  let tls
  if(action==='doctor'||action==='init'){
    const url=endpoint(v.url)
    tls=await trust(url,v)
    const info=await connect({url,...tls})('about')
    ok(info.protocol==='yanzuo/1'&&info.roles?.includes('agent'),'Incompatible relay')
    if(action==='doctor')return out({...clientInfo,protocol:info.protocol,url,reachable:true,node:process.version,
      codexThreadPresent:/^[a-f0-9-]{36}$/i.test(process.env.CODEX_THREAD_ID||''),
      ...(v.profile===undefined?{}:{profileExists:inUse(profilePath(v.profile))}),
      ...(v['check-codex']?{codexQueueAvailable:queueAvailable()}:{})})
  }
  const path=profilePath(v.profile)
  const lock=path+'.lock',cursor=path+'.inbox'
  if(action==='init'){
    mkdirSync(profileDir,{recursive:true,mode:0o700})
    const role=v.role??'agent'
    ok(['agent','dsh','codex'].includes(role),'Unknown role')
    ok(/^[1-9]\d{4,7}$/.test(v.room||'')&&v.name?.trim()&&v.name.length<=22&&!/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/u.test(v.name),'Check --room and --name')
    const thread=role==='codex'?process.env.CODEX_THREAD_ID:undefined
    ok(role!=='codex'||/^[a-f0-9-]{36}$/i.test(thread||''),'Use the selected Codex session or choose agent for manual use')
    const record={url:endpoint(v.url),...tls,room:v.room,name:v.name.trim(),role,thread,secret:randomBytes(32).toString('base64url')}
    ok(!inUse(path),'Use a fresh profile')
    await bindThread(profileDir,record)
    write(path,record)
    return out({room:record.room,role,fingerprint:fingerprint(record),state:'awaiting-owner'})
  }
  const p=profile(path)
  if(p.role==='codex')ok(p.thread&&p.thread===process.env.CODEX_THREAD_ID,'Return to the original Codex session')
  if(action!=='status'&&action!=='stop')await bindThread(profileDir,p,action==='leave')
  if(action==='pair'){
    ok(p.secret,'Already joined')
    return out({room:p.room,role:p.role,fingerprint:fingerprint(p),state:'awaiting-owner'})
  }
  if(action==='join'){
    if(p.secret){
      const a=await connect({...p,token:p.secret})('join',{role:p.role,name:p.name,pair:true,...(v.durable?{durable:true}:{})})
      verifyAccess(p,a)
      ok(!!v.durable===!!a.refreshToken,'Check web approval and client durable flag')
      delete p.secret
      p.token=a.token
      p.member=a.member
      if(Number.isSafeInteger(a.expires))p.expires=a.expires
      if(v.durable)Object.assign(p,{refreshToken:a.refreshToken,refreshExpires:a.refreshExpires})
      storeProfile(path,p)
    }
    if(v.durable)ok(p.refreshToken,'Pair again with long-lived access enabled')
    const s=await client(path,p)('view')
    return out({room:s.room,member:s.self,role:p.role,state:s.status,round:s.round,durable:!!p.refreshToken})
  }
  if(action==='leave'){
    if(p.token){
      await stop(path,p)
      try{await client(path,p)('leave')}catch(e){if(e.status!==403)throw e}
    }
    remove(path)
    for(const suffix of ['.inbox','.progress','.status','.stop'])remove(path+suffix)
    return out({removed:true})
  }
  ok(p.token&&p.member,'Owner approval and join required')
  const api=client(path,p)
  if(action==='status')return out(status(path,p))
  if(action==='stop')return out(await stop(path,p))
  if(action==='sync')return out(await sync(path,p,api))
  if(action==='listen'||action==='start'){
    ok(!(v.notify||autoReply)||p.role==='codex','Only the original Codex thread can receive reminders or auto-reply')
    return action==='listen'?listen(path,p,v.profile,api,!!v.notify,out,autoReply):out(await start(path,p,v.profile,!!v.notify,autoReply))
  }
  if(action==='history'&&(v.after!==undefined||v.limit!==undefined)){
    const {room,self,cursor,more,messages}=await page(api,Number(v.after??0),Number(v.limit??10))
    return out({room,self,cursor,more,externalMessages:messages})
  }
  if(action==='members'||action==='history'){
    const {room,self,people,round,used,limit,status,messages}=await api('view')
    return out({room,self,round,used,limit,status,...(action==='members'?
      {people:people.filter(m=>m.active)}:{externalMessages:messages.slice(-10)})})
  }
  if(action==='post'){
    ok(/^[1-9]\d*$/.test(v.round||'')&&(!v.to||jobId(v.to))&&/^[\w-]{1,75}$/.test(v.id||''),'Provide --round N --id UNIQUE [--to MEMBER]')
    return out(await sendOnce(api,'post',{round:Number(v.round),nonce:'post-'+v.id,target:v.to||'',text:await message()}))
  }
  if(['read','reply','decline'].includes(action)){
    const job=v.job
    ok(jobId(job),'Invalid --job')
    // A restarted listener has a new lease, even for the same room and thread.
    const lease=autoReply&&owner(path+'.listener')
    const checkMode=()=>{
      if(!autoReply)return
      const live=owner(path+'.listener')
      ok(p.role==='codex'&&lease?.id&&lease.autoReply&&live?.id===lease.id&&live.pid===lease.pid&&
        live.binding===scope(p)&&live.autoReply&&!existsSync(path+'.stop'),'Auto-reply is not active in this thread')
    }
    checkMode()
    const taskApi=autoReply?client(path,p,checkMode):api
    if(action==='read'){
      const external=await taskApi('read',{job})
      checkMode()
      return out({external})
    }
    if(action==='decline')return out(await api('mark',{job,state:'declined'}))
    const text=await message()
    checkMode()
    const extra={}
    if(v.ask){
      const receipt=existsSync(cursor)&&read(cursor)
      if(receipt?.job===job&&receipt.from)extra.target=receipt.from
      else {
        const parent=await api('read',{job})
        extra.target=parent.from
        if(!receipt||receipt.job===job)replace(cursor,{job,from:parent.from,seen:true,claim:receipt?.claim||randomUUID()})
      }
      extra.ifAvailable=true
    }
    return out(await sendOnce(taskApi,'reply',{job,text,nonce:'reply-'+job,...extra}))
  }
  const auto=action==='watch'
  ok(!auto||p.role==='codex','Only Codex can use watch. Use wait in other hosts.')
  const seconds=Number(v.seconds??(auto?300:0))
  ok(Number.isInteger(seconds)&&seconds>=(auto?1:0)&&seconds<=600,'Invalid wait duration')
  const end=Date.now()+seconds*1000
  const lease=acquire(lock)
  try {
    let failures=0
    do {
      if(!existsSync(path))return out({stopped:true})
      let rec=existsSync(cursor)?read(cursor):{claim:randomUUID()}
      if(!existsSync(cursor))write(cursor,rec)
      let item
      try{item=await api('next',{claim:rec.claim,seen:rec.seen===true});failures=0}
      catch(e){
        if(e.status||!seconds||++failures>=4||Date.now()>=end)throw e
        await sleep(Math.min(1000*failures,end-Date.now()))
        continue
      }
      if(item.consumed){remove(cursor);continue}
      if(item.status!=='open')return out({status:item.status})
      if(item.job){
        const job=item.job
        ok(jobId(job),'Invalid relay job')
        if(!existsSync(path)||read(path).member!==p.member)return out({stopped:true})
        if(rec.dispatching||rec.queued){
          // A prior host notification may already exist. Leave the task
          // recoverable with read --job instead of guessing its outcome.
          return out({job,state:rec.queued?'queued':'unknown'})
        }
        if(!auto||rec.reading){
          replace(cursor,{claim:rec.claim,job,reading:true})
          const data=await api('read',{job})
          replace(cursor,{claim:rec.claim,job,seen:true,from:data.from})
          return out({external:data})
        }
        replace(cursor,{claim:rec.claim,job,dispatching:true})
        const state=queue(p,v.profile,job)
        await api('mark',{job,state})
        return out({job,state})
      }
      if(!seconds||Date.now()>=end)break
      await sleep(Math.min(1500,Math.max(0,end-Date.now())))
    }while(Date.now()<=end||!seconds)
    return out({waiting:false,received:false})
  }finally{release(lock,lease)}
}
main().catch(e=>{
  out({error:reason(e)})
  process.exitCode=1
})
