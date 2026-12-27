import {request as http} from 'node:http'
import {request as https} from 'node:https'
import {readFileSync} from 'node:fs'
import {isIP} from 'node:net'
import {connect as tlsConnect,checkServerIdentity} from 'node:tls'
import {X509Certificate,createHash} from 'node:crypto'
import {resolve} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'

const digest=raw=>createHash('sha256').update(raw).digest('hex')
const mismatch=()=>Object.assign(Error('Relay certificate pin mismatch'),{code:'PIN_MISMATCH'})

// The first TLS handshake obtains ONLY the public certificate. No HTTP request,
// credentials or application data are sent until the out-of-band pin matches.
// Authenticated calls always validate the full chain and hostname as well.
export async function trust(url,{ca,pin}){
  if(pin===undefined)return ca?{ca:resolve(ca)}:{}
  const u=new URL(endpoint(url))
  if(ca||u.protocol!=='https:'||!/^[a-f0-9]{64}$/i.test(pin))throw Error('Use either --ca or an HTTPS --pin SHA256_HEX')
  const host=u.hostname.replace(/^\[|\]$/g,'')
  const pem=await new Promise((done,fail)=>{
    const socket=tlsConnect({host,port:Number(u.port||443),servername:isIP(host)?undefined:host,rejectUnauthorized:false})
    const timer=setTimeout(()=>socket.destroy(Object.assign(Error('Certificate timeout'),{code:'ETIMEDOUT'})),6500)
    socket.once('error',fail)
    socket.once('close',()=>{clearTimeout(timer);fail(Error('No certificate'))})
    socket.once('secureConnect',()=>{
      const raw=socket.getPeerCertificate()?.raw
      socket.destroy()
      if(!raw||digest(raw)!==pin.toLowerCase())return fail(mismatch())
      done(new X509Certificate(raw).toString())
    })
  })
  return {pin:pin.toLowerCase(),pem}
}

export function endpoint(url) {
  const u=new URL(url)
  if(u.username||u.password||u.search||u.hash||u.pathname!=='/'||
     !(u.protocol==='https:'||u.protocol==='http:'&&u.hostname==='127.0.0.1'))
    throw Error('Use an HTTPS origin or http://127.0.0.1:PORT on the relay computer.')
  return u.origin
}

export function connect({url,ca,pin,pem,room,token},beforeSend) {
  const origin=endpoint(url)
  if((pin||pem)&&(!pin||!pem||ca||!origin.startsWith('https:')||digest(new X509Certificate(pem).raw)!==pin))throw mismatch()
  const root=ca?readFileSync(ca):pem
  const pinned=pin?{agent:false,checkServerIdentity:(host,cert)=>digest(cert.raw)===pin?checkServerIdentity(host,cert):mismatch()}:{}
  const send=origin.startsWith('https:')?https:http
  return async (op,fields={})=>{
    if(!/^[a-z]+$/.test(op))throw Error('Invalid operation')
    const payload=JSON.stringify({...fields,room})
    const signal=AbortSignal.timeout(6500)
    for(let attempt=0;;attempt++){
      beforeSend?.()
      const state={submitted:false}
      try{return await transmit(op,payload,signal,state)}
      catch(e){
        if(state.submitted||send!==https||attempt>=2||signal.aborted||
          !['ECONNRESET','EAI_AGAIN'].includes(e.code))throw e
        await sleep(250*2**attempt+Math.random()*150,undefined,{signal})
      }
    }
  }
  function transmit(op,payload,signal,state){
   return new Promise((resolve,reject)=>{
    const req=send(origin+'/api/'+op,{
      method:'POST',ca:root,...pinned,rejectUnauthorized:true,signal,
      headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})}
    },res=>{
      // Never forward credentials to a redirect destination.
      res.setEncoding('utf8')
      let body=''
      res.on('error',reject)
      res.on('data',chunk=>{
        body+=chunk
        if(body.length>3000000)res.destroy(Error('Response too large'))
      })
      res.on('end',()=>{
        if(res.statusCode!==200)return reject(Object.assign(Error('Relay HTTP '+res.statusCode),{status:res.statusCode}))
        try{resolve(JSON.parse(body))}catch{reject(Error('Expected JSON from relay'))}
      })
    })
    req.on('error',reject)
    // Do not queue a POST on a connecting socket. Once submitted, a lost
    // response is ambiguous and must never trigger a transport-level replay.
    const submit=()=>{
      if(req.destroyed)return
      // Stop may arrive during the TLS handshake or a retry delay.
      try{beforeSend?.()}catch(error){req.destroy();reject(error);return}
      state.submitted=true
      req.end(payload)
    }
    if(send===http)return submit()
    req.once('socket',socket=>{
      if(socket.authorized)return submit()
      socket.once('secureConnect',submit)
    })
   })
  }
}
