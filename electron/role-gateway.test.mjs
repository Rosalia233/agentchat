import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
for (const file of ['local-bots-web.js','local-bots-web.min.js']) {
  test(file + ' 手机与同步页不回写，电脑仍能登记', async () => {
    const script = fs.readFileSync(new URL('../platform-ui/'+file,import.meta.url),'utf8');
    async function run(userAgent,hostname,extra={},status={}) {
      let tick, writes=0;
      const storage={getItem:()=>JSON.stringify({ownerId:'1',token:'fixture',enabled:true,remoteBase:'https://example.invalid',...extra}),setItem(){}};
      const scope={fetch(){},addEventListener(){},history:{replaceState(){}},location:{hash:extra.fromLauncher?'#local-bots='+encodeURIComponent(JSON.stringify({token:'a'.repeat(64),ownerId:'1',remoteBase:'https://example.invalid'})):'',hostname},navigator:{userAgent},URLSearchParams,URL,
        document:{readyState:'loading',addEventListener(){}},localStorage:storage,sessionStorage:storage,
        state:{myId:'1'},setTimeout(){},setInterval(fn,ms){if(ms===120000)tick=fn},
        async api(path,opts){if(path==='/api/local-bot-status')return status;if(opts?.method==='POST')writes++;return {gateway:{url:'https://example.invalid',token:'fixture'}}},
        refreshApiBotContacts(){}};
      scope.window=scope;
      vm.runInNewContext(script,scope);
      tick();
      await scope.__adoptGatewayFromServer();
      tick();
      await new Promise(resolve => setImmediate(resolve));
      return writes;
    }
    assert.equal(await run('Android','example.invalid',{fromLauncher:true}),0);
    assert.equal(await run('Desktop','example.invalid'),0);
    assert.equal(await run('Desktop','localhost',{adopted:true}),0);
    assert.equal(await run('Desktop','localhost',{remoteBase:''}),0);
    assert.equal(await run('Desktop','localhost',{remoteBase:''},{publicOrigin:'https://example.invalid'}),2);
    assert.equal(await run('Desktop','example.invalid',{fromLauncher:true}),2);
  });
}
