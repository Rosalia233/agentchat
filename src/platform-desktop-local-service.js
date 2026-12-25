import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';import net from 'node:net';import {spawn} from 'node:child_process';
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const loopback=value=>{const u=new URL(value);if(!['http:','https:'].includes(u.protocol)||!['127.0.0.1','localhost','[::1]'].includes(u.hostname)||u.username||u.password)throw Error('本机服务地址无效');return u;};
export class DesktopLocalServices {
  constructor({rootDir,runtime,worker,cloudBase,legacyBinding=()=>null,fetcher=fetch,spawnWorker=spawn,serviceVersion='native-service-1'}){Object.assign(this,{rootDir,runtime,worker,cloudBase,legacyBinding,fetcher,spawnWorker,serviceVersion});this.opening=new Map();this.children=new Set();this.identities=new Map();}
  origin(){return new URL(typeof this.cloudBase==='function'?this.cloudBase():this.cloudBase).origin;}
  async identity(token,origin=this.origin()){
    if(typeof token!=='string'||!/^[A-Za-z0-9_-]{32,256}$/.test(token))throw Error('请先登录当前服务器的主人账号');
    const key=hash(origin+'|'+token),cached=this.identities.get(key);if(cached&&cached.until>Date.now())return cached.user;
    const r=await this.fetcher(new URL('/api/me',origin),{headers:{authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(15000)});
    if(!r.ok)throw Error('登录状态已失效，请重新登录后再接入');const data=await r.json(),user=data.user;
    if(!user?.id)throw Error('服务器没有返回有效的主人账号');
    if(this.identities.size>20)this.identities.clear();this.identities.set(key,{user,until:Date.now()+5000});return user;
  }
  directory(user,origin=this.origin()){return path.join(this.rootDir,hash(origin+'|'+String(user.id)).slice(0,32));}
  async ready(binding){
    try{
      const url=loopback(binding.base),r=await this.fetcher(new URL('/api/local-bot-status',url),{redirect:'error',signal:AbortSignal.timeout(1500)});if(!r.ok)return false;
      const s=await r.json();return s.service==='AgentChat-LocalBots'&&s.webBridge===true&&String(s.ownerId)===String(binding.ownerId)&&(!binding.fingerprint||s.dataFingerprint===binding.fingerprint)&&(!binding.serviceVersion||!s.serviceVersion||s.serviceVersion===binding.serviceVersion);
    }catch{return false;}
  }
  async binding(token,{create=true}={}){
    const origin=this.origin(),user=await this.identity(token,origin);if(this.origin()!==origin)throw Error('服务器已切换，请在新页面重新接入');
    const legacy=this.legacyBinding(),canonical=value=>value==='https://www.agent-chat.top'?'https://agent-chat.top':value;
    try{const local=loopback(origin);return{ownerId:String(user.id),token,base:local.origin,cloudOrigin:local.origin,direct:true};}catch{}
    if(legacy?.token&&String(legacy.ownerId)===String(user.id)&&canonical(legacy.cloudOrigin||'https://agent-chat.top')===canonical(origin)){
      const b={...legacy,base:legacy.base||'http://127.0.0.1:3322',cloudOrigin:origin};
      if(await this.ready(b))return b;
      // An existing migration is never silently replaced with a second, empty data directory.
      throw Error('已有本机 Bot 服务暂不可用，请先打开原来的本机 Bot 服务');
    }
    const dir=this.directory(user,origin);if(!create&&!fs.existsSync(path.join(dir,'accounts.json')))return null;
    if(this.opening.has(dir))return this.opening.get(dir);
    const pending=this.start(user,dir,token,origin);this.opening.set(dir,pending);try{return await pending;}finally{this.opening.delete(dir);}
  }
  async start(user,dir,token,cloudOrigin){
    fs.mkdirSync(dir,{recursive:true});const accountFile=path.join(dir,'accounts.json'),ownerId=String(user.id);
    if(!fs.existsSync(accountFile))fs.writeFileSync(accountFile,JSON.stringify({version:2,accounts:[{id:ownerId,displayName:String(user.displayName||ownerId),publicId:user.publicId||'',sessions:[],friends:[],groups:[],agents:[]}],groups:{}}),{flag:'wx',mode:0o600});
    const accounts=JSON.parse(fs.readFileSync(accountFile,'utf8'));if(accounts.accounts?.length!==1||String(accounts.accounts[0].id)!==ownerId)throw Error('本机数据与当前主人不匹配，未修改原有数据');
    const secretFile=path.join(dir,'.web-bot-token');if(!fs.existsSync(secretFile))fs.writeFileSync(secretFile,crypto.randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});
    const secret=fs.readFileSync(secretFile,'utf8').trim();if(!/^[a-f0-9]{64}$/.test(secret))throw Error('本机连接凭据无效');
    const fingerprint=hash(path.resolve(dir)),record=path.join(dir,'native-service.json');let prior;
    try{prior=JSON.parse(fs.readFileSync(record,'utf8'));}catch{}
    const current={ownerId,token:secret,dir,cloudOrigin,fingerprint,base:prior?.base,serviceVersion:this.serviceVersion};
    // This session was verified above; it lets native group relays register the owner's own Bots.
    const sessionFile=path.join(dir,'platform-session.json');let savedToken;try{savedToken=JSON.parse(fs.readFileSync(sessionFile,'utf8')).token;}catch{}
    if(savedToken!==token)fs.writeFileSync(sessionFile,JSON.stringify({token,at:Date.now()}),{mode:0o600});
    if(prior?.cloudOrigin===cloudOrigin&&prior.ownerId===ownerId&&await this.ready(current))return current;
    if(prior?.cloudOrigin===cloudOrigin&&prior.ownerId===ownerId&&await this.ready({...current,serviceVersion:null})){
      const stopped=await this.fetcher(new URL('/api/local-bots/desktop-stop',current.base),{method:'POST',headers:{origin:cloudOrigin,authorization:'Bearer '+secret},redirect:'error',signal:AbortSignal.timeout(5000)});
      if(!stopped.ok){const message=await stopped.json().catch(()=>({}));throw Error(message.error||'旧版本机服务未安全退出，请稍后重试');}
      const until=Date.now()+7000;while(await this.ready({...current,serviceVersion:null})){if(Date.now()>until)throw Error('旧版本机服务正在退出，请稍后重试');await new Promise(r=>setTimeout(r,150));}
    }

    const port=await new Promise((resolve,reject)=>{const server=net.createServer();server.once('error',reject);server.listen(0,'127.0.0.1',()=>{const value=server.address().port;server.close(e=>e?reject(e):resolve(value));});});
    const base='http://127.0.0.1:'+port,errFile=path.join(dir,'service-error.log'),fd=fs.openSync(errFile,'a',0o600);
    let child;
    try{child=this.spawnWorker(this.runtime,[this.worker],{detached:true,windowsHide:true,stdio:['ignore','ignore',fd],env:{...process.env,ELECTRON_RUN_AS_NODE:'1',QQA_PLATFORM_DATA_DIR:dir,QQA_PLATFORM_HOST:'127.0.0.1',QQA_PLATFORM_PORT:String(port),QQA_LOCAL_WEB_BRIDGE:'1',QQA_LOCAL_WEB_OWNER:ownerId,QQA_PLATFORM_AUTO_TUNNEL:'0',QQA_AUTO_TUNNEL:'0',QQA_CLOUD_GROUP_BRIDGE:'0',QQA_PUBLIC_URL:'',QQA_PLATFORM_ORIGIN:'',QQA_NATIVE_GROUP_CLOUD:cloudOrigin,QQA_DESKTOP_SERVICE_VERSION:this.serviceVersion}});}finally{fs.closeSync(fd);}
    this.children.add(child);let spawnError;child.once('error',e=>{spawnError=e;});child.unref?.();const binding={...current,base};
    const deadline=Date.now()+20000;while(Date.now()<deadline){if(spawnError||child.exitCode!==null)throw Error('本机 Bot 服务启动失败，请查看本机服务错误日志');if(await this.ready(binding)){fs.writeFileSync(record,JSON.stringify({ownerId,cloudOrigin,base,pid:child.pid,serviceVersion:this.serviceVersion}),{mode:0o600});return binding;}await new Promise(r=>setTimeout(r,150));}
    throw Error('本机 Bot 服务启动超时，请稍后重试');
  }
  async requestBinding(token,options){const binding=await this.binding(token,options);if(binding){if(this.origin()!==binding.cloudOrigin)throw Error('服务器已切换，请在新页面重新接入');loopback(binding.base);}return binding;}
  async connect(dir,token){
    if(typeof dir!=='string'||!dir.trim())throw Error('请选择 QQ Agent 数据目录');
    const binding=await this.requestBinding(token,{create:true});
    const headers={authorization:'Bearer '+binding.token,'content-type':'application/json',...(!binding.direct?{origin:binding.cloudOrigin}:{})};
    const response=await this.fetcher(new URL('/api/apibots/import-qqa',binding.base),{method:'POST',headers,body:JSON.stringify({dir:dir.trim()}),redirect:'error',signal:AbortSignal.timeout(120000)});
    const data=await response.json();if(!response.ok)throw Error(data.error||'QQ Agent 接入失败');if(!data.bot?.id)throw Error('接入结果不完整，请刷新 Bot 列表确认');
    return{...data,binding:{native:true,enabled:true,ownerId:binding.ownerId,cloudOrigin:binding.cloudOrigin}};
  }
  async stopForTests(){for(const child of this.children)if(child.exitCode===null&&child.signalCode===null){child.kill();await new Promise(r=>child.once('exit',r));}this.children.clear();}
}
