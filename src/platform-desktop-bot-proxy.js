import crypto from 'node:crypto';

function localModelProvisioning(candidate, method, input) {
  if(method!=='POST' || !['/api/apibots','/api/apibots/local-models'].includes(candidate.pathname))return false;
  if(!input.deviceModel)return false;
  if(typeof input.bodyBase64!=='string'||input.bodyBase64.length>1500000)throw Error('本机模型配置无效');
  let data, url;
  try {
    data=JSON.parse(Buffer.from(input.bodyBase64,'base64').toString('utf8'));
    url=new URL(data.baseUrl);
  } catch { throw Error('请检查本机模型地址'); }
  if(!['http:','https:'].includes(url.protocol)||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||
      url.username||url.password||url.search||url.hash||data.localProfile||data.qqaDir)throw Error('请使用本机算力页显示的模型接口地址');
  return true;
}
export class DesktopBotProxy {
  constructor({services,fetcher=fetch}){this.services=services;this.fetcher=fetcher;this.requests=new Map();this.streams=new Map();}
  async request(client,input){
    const method=String(input?.method||'GET').toUpperCase(),requestId=String(input?.requestId||'');
    if(!/^[\w-]{1,80}$/.test(requestId)||!['GET','POST','PATCH','DELETE','HEAD'].includes(method))throw Error('本机请求格式无效');
    const key=client.id+':'+requestId;if(this.requests.has(key))throw Error('本机请求重复');
    const candidate=new URL(String(input.path||''),'http://local.invalid');
    if(candidate.origin!=='http://local.invalid'||!/^\/(?:api\/(?:apibots|media|files|stickers)|media|files|stickers)(?:\/|$)/.test(candidate.pathname)||candidate.pathname==='/api/apibots/import-qqa')throw Error('此本机连接仅开放 Bot 与私有媒体接口');
    const controller=new AbortController();this.requests.set(key,controller);let streaming=false;
    try{
      const create=localModelProvisioning(candidate,method,input);
      const binding=await this.services.requestBinding(input.token,{create});
      if(!binding){
        if(method==='GET'&&candidate.pathname==='/api/apibots')return {ok:true,status:200,headers:{'content-type':'application/json'},bodyBase64:Buffer.from('{"bots":[]}').toString('base64')};
        throw Error('本机助手服务未就绪，请在 AI 指挥舱重新连接');
      }
      if(controller.signal.aborted)throw new DOMException('Aborted','AbortError');
      const headers={authorization:'Bearer '+binding.token,...(!binding.direct?{origin:binding.cloudOrigin}:{})};
      for(const name of ['content-type','accept','range'])if(typeof input.headers?.[name]==='string')headers[name]=input.headers[name];
      if(input.bodyBase64!==undefined&&typeof input.bodyBase64!=='string')throw Error('本机请求内容格式无效');
      if(input.bodyBase64?.length>Math.ceil(64*1024*1024/3)*4)throw Error('本机请求内容过大');
      const body=input.bodyBase64?Buffer.from(input.bodyBase64,'base64'):undefined;if(body?.length>64*1024*1024)throw Error('本机请求内容过大');
      const response=await this.fetcher(new URL(candidate.pathname+candidate.search,binding.base),{method,headers,...(!['GET','HEAD'].includes(method)&&body?{body}:{}),redirect:'error',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(300000)])});
      const responseHeaders=Object.fromEntries(response.headers);delete responseHeaders['content-encoding'];delete responseHeaders['content-length'];
      const result={ok:true,status:response.status,headers:responseHeaders};
      if(response.headers.get('content-type')?.includes('text/event-stream')&&response.body){
        const streamId=crypto.randomUUID();streaming=true;const entry={client,key,controller,response,timer:setTimeout(()=>this.cancel(client,requestId),15000)};entry.timer.unref?.();this.streams.set(streamId,entry);return{...result,streamId,requestId};
      }
      const chunks=[];let size=0;for await(const part of response.body||[]){size+=part.length;if(size>128*1024*1024)throw Error('本机响应过大，请分批读取');chunks.push(part);}
      return{...result,bodyBase64:Buffer.concat(chunks).toString('base64')};
    }finally{if(!streaming)this.requests.delete(key);}
  }
  async start(client,streamId){
    const entry=this.streams.get(streamId);if(!entry||entry.client.id!==client.id||entry.started)return false;entry.started=true;clearTimeout(entry.timer);
    try{for await(const bytes of entry.response.body){if(entry.controller.signal.aborted)break;entry.client.send({id:streamId,chunk:Buffer.from(bytes).toString('base64')});}entry.client.send({id:streamId,done:true});}
    catch{entry.client.send({id:streamId,error:'本机回复连接已中断'});}
    finally{this.streams.delete(streamId);this.requests.delete(entry.key);}return true;
  }
  cancel(client,requestId){const key=client.id+':'+requestId;this.requests.get(key)?.abort();this.requests.delete(key);for(const[id,entry]of this.streams)if(entry.key===key){clearTimeout(entry.timer);this.streams.delete(id);}return true;}
  disconnect(client){for(const key of this.requests.keys())if(key.startsWith(client.id+':'))this.cancel(client,key.slice(String(client.id).length+1));}
}
