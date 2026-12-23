import {request as http} from 'node:http'
import {request as https} from 'node:https'
import {readFileSync} from 'node:fs'

export function endpoint(url) {
  const u=new URL(url)
  if(u.username||u.password||u.search||u.hash||u.pathname!=='/'||
     !(u.protocol==='https:'||u.protocol==='http:'&&u.hostname==='127.0.0.1'))
    throw Error('Use an HTTPS origin or http://127.0.0.1:PORT on the relay computer.')
  return u.origin
}

export function connect({url,ca,room,token}) {
  const origin=endpoint(url)
  const root=ca?readFileSync(ca):undefined
  const send=origin.startsWith('https:')?https:http
  return (op,fields={})=>new Promise((resolve,reject)=>{
    if(!/^[a-z]+$/.test(op))throw Error('Invalid operation')
    const req=send(origin+'/api/'+op,{
      method:'POST',ca:root,rejectUnauthorized:true,signal:AbortSignal.timeout(6500),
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
    req.end(JSON.stringify({...fields,room}))
  })
}
