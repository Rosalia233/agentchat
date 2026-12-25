function createEconomyTransport({request,confirmed,storage,now=Date.now}){
  let inFlight=false,pending=null;
  try{pending=storage?.read()||null;}catch{}
  const remember=value=>{pending=value;try{storage?.write(value);}catch{}};
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  async function resolve(){
    const item=pending;if(!item)return null;
    let last;
    for(let attempt=0;attempt<2;attempt++){
      try{
        const receipt=await request('/api/fish-economy?requestId='+encodeURIComponent(item.requestId),{timeoutMs:5000});
        if(receipt.request?.committed){remember(null);confirmed(receipt);return{...receipt,message:'上次操作已完成，结果已重新同步。',recovered:true};}
        if(!receipt.request)throw Object.assign(Error('服务器尚未提供操作确认，请稍后重新同步。'),{retryable:true});
        if(now()-item.at>120000)throw Object.assign(Error('旧操作结果尚未确认，已停止自动重发，请先同步存档。'),{retryable:true});
        const result=await request('/api/fish-economy',{method:'POST',body:JSON.stringify(item.input),timeoutMs:8000});remember(null);confirmed(result);return result;
      }catch(error){last=error;if(!error.retryable){remember(null);throw error;}if(attempt===0)await wait(350);}
    }
    throw Object.assign(Error('网络暂未恢复，正在保留这次操作编号；恢复后会核对结果，无需重复点击。'),{retryable:true,cause:last});
  }
  async function recover(){if(inFlight||!pending)return null;inFlight=true;try{return await resolve();}finally{inFlight=false;}}
  async function send(input){
    const waitingSince=now();while(inFlight){if(now()-waitingSince>45000)throw Error('网络仍在恢复，本次新动作尚未执行。');await wait(80);}inFlight=true;
    try{
      if(pending){await resolve();throw Error('上一项操作已同步，请重新选择当前操作。');}
      const requestId=crypto.randomUUID();remember({at:now(),requestId,input:{...input,requestId}});
      try{const result=await request('/api/fish-economy',{method:'POST',body:JSON.stringify(pending.input),timeoutMs:8000});remember(null);return result;}
      catch(error){if(!error.retryable){remember(null);throw error;}return await resolve();}
    }finally{inFlight=false;}
  }
  return{send,recover,get busy(){return inFlight;},get pending(){return!!pending;}};
}
if(typeof module!=='undefined')module.exports=createEconomyTransport;
