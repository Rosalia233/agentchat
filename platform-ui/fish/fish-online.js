(() => {
  const box=document.getElementById('fish-online'),count=document.getElementById('fish-online-count');
  const token=localStorage.getItem('agent-chat-token')||localStorage.getItem('qqa-platform-token');
  if(!box||!token){if(box)box.hidden=true;return;}
  const clientId=crypto.randomUUID(),headers={'content-type':'application/json',authorization:'Bearer '+token};let running=false;
  async function refresh(){if(running||document.visibilityState!=='visible')return;running=true;try{const options={method:'POST',headers,body:JSON.stringify({clientId}),signal:AbortSignal.timeout(8000)};const beat=await fetch('/api/fish-online/heartbeat',options);if(!beat.ok)return;const response=await fetch('/api/fish-online',{headers,signal:AbortSignal.timeout(8000)});if(!response.ok)return;const d=await response.json();count.textContent=String(Math.max(0,Math.floor(Number(d.people)||0)));box.classList.toggle('solo',d.people<2);}catch{}finally{running=false;}}
  refresh();setInterval(refresh,30000);document.addEventListener('visibilitychange',refresh);
  window.addEventListener('pagehide',()=>fetch('/api/fish-online/leave',{method:'POST',headers,body:JSON.stringify({clientId}),keepalive:true}).catch(()=>{}));
})();
