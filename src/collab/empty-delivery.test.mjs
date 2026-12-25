import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {evaluateDeliveryGate,shouldAllowEmptyDeliveryChanges,hasCurrentVerification,isIncompleteDelivery} from './delivery-gate.js';

test('report missing outputs instead of accusing the first four existing inputs',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ac-empty-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const inputs=['api.js','store.js','service.js','test.js'];
 for(const f of inputs)fs.writeFileSync(path.join(root,f),'// existing');
 const gate=evaluateDeliveryGate({workspaceDir:root,plannedFiles:[...inputs,'docs/API.md','scripts/verify.mjs','../outside.mjs']});
 assert.equal(gate.ok,false);assert.equal(gate.code,'empty_changes');
 assert.match(gate.summary,/docs\/API.md/);assert.match(gate.summary,/scripts\/verify.mjs/);
 assert.doesNotMatch(gate.summary,/api.js|outside.mjs/);
});
test('planned verification accepts observed success only, not a mixed implementation request',()=>{
 const check=(instruction,hadPassingTest=true,finalText='测试通过')=>shouldAllowEmptyDeliveryChanges({task:{instruction},plannedFiles:['src/app.js'],memberRole:'worker',hadPassingTest,finalText});
 assert.equal(check('复测已有接口'),true);
 assert.equal(check('复测已有接口',false),false);
 assert.equal(check('复测已有接口并补齐文档'),false);
 assert.equal(check('运行测试并修复失败项'),false);
 assert.equal(check('复验已有接口',true,'未完成，不得判定通过'),false);
 assert.equal(isIncompleteDelivery('## #82 本轮收尾结论：**未完成，不得判定通过**'),true);
 assert.equal(isIncompleteDelivery('全部完成'),false);
});
test('only this attempt and fresh results satisfy verification',()=>{
 const key='node --test src/a.test.mjs',seen=new Set([key]),r={exitCode:0},m=new Map([[key,r]]);
 assert.equal(hasCurrentVerification(m,seen,[key]),true);
 assert.equal(hasCurrentVerification(m,new Set()),false);
 assert.equal(hasCurrentVerification(m,seen,[key,'npm test']),false);
 for(const flag of ['stale','blocked','timedOut'])assert.equal(hasCurrentVerification(new Map([[key,{...r,[flag]:true}]]),seen),false);
 for(const name of ['node --check src/a.js','node .collab-scratch/verify-final.mjs','__collab_inline_node_eval__'])assert.equal(hasCurrentVerification(new Map([[name,r]]),new Set([name])),false);
});
test('confirmation of incomplete work cannot get rework exemption',()=>{
 assert.equal(shouldAllowEmptyDeliveryChanges({task:{isRework:true},memberRole:'worker',hadPassingTest:true,finalText:'本轮没有完成验证客户端'}),false);
});