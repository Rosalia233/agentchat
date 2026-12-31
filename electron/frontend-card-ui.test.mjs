import test from 'node:test';
import {parseCharacterPng} from '../src/local-characters/character-card.js';
import assert from 'node:assert/strict';
import { openWorkspace } from './edge-workspace-fixture.mjs';

const BOT_ID = 'card_' + 'a'.repeat(32);

async function mountFrontendCard(t, width, theme) {
  const { js } = await openWorkspace(t, width, theme, width === 360 ? 780 : 800);
  await js(`
    const original = window.fetch;
    window.cardApiCalls = [];
    window.frontendUiState = true;
    const htmlCardReplace = [
      '<style>',
      '.st-box{padding:12px;border-radius:10px;border:1px solid var(--ac-border);background:var(--ac-surface);}',
      '.st-title{font-weight:700;margin-bottom:8px;color:var(--ac-accent);}',
      '.st-acts{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;}',
      '.st-btn{padding:6px 10px;border-radius:8px;border:1px solid var(--ac-border);background:transparent;color:var(--ac-text);}',
      '</style>',
      '<div class="st-box">',
      '  <div class="st-title">{{char}} · 状态面板</div>',
      '  <div class="st-val">$1</div>',
      '  <div class="st-acts">',
      '    <button id="btn-set" class="st-btn" onclick="triggerSlash(\\'/setinput 递给她一杯热茶\\')">填入动作</button>',
      '    <button id="btn-send" class="st-btn" onclick="TavernHelper.triggerSlash(\\'/send 继续探索星图\\')">直接发送</button>',
      '  </div>',
      '  <div id="sec-probe"></div>',
      '</div>',
      '<script>',
      '(function(){',
      '  let docBlocked=false, lsBlocked=false;',
      '  try{ void Reflect.get(window,"parent").document.title; }catch(e){ docBlocked=true; }',
      '  try{ void Reflect.get(window,"parent").localStorage.length; }catch(e){ lsBlocked=true; }',
      '  const msg = (docBlocked && lsBlocked) ? "SANDBOX_OK" : "SANDBOX_LEAK";',
      '  document.getElementById("sec-probe").textContent = msg;',
      '  const firstOpen = !localStorage.getItem("wizard_step");',
      '  if(firstOpen){for(let hp=95;hp>=92;hp--)replaceVariables({stat_data:{hp}});}',
      '  localStorage.setItem("wizard_step", "3");',
      '  window.TavernHelper.generateRaw({ ordered_prompts: [{ role: "user", content: "生成防反剑士技能树" }] }).then(r => { window.__rawGenOut = r; }).catch(() => {});',
      '  window.triggerSlash("/setinput " + msg + ":" + TavernHelper.getCurrentMessageId() + ":递给她一杯热茶");',
      '  setTimeout(() => { if (firstOpen && TavernHelper.getCurrentMessageId() === 0 && !window.__sentOnce && document.getElementById("sec-probe")) { window.__sentOnce = 1; window.TavernHelper.triggerSlash("/send 继续探索星图"); } }, 220);',
      '})();',
      '<\\/script>'
    ].join('');
    const sampleBot = {
      id: ${JSON.stringify(BOT_ID)},
      updatedAt: Date.now(),
      name: '星河前端卡',
      spec: 'chara_card_v3',
      bookSize: 0,
      kbId: '',
      model: 'local',
      endpoint: '',
      userName: '旅人',
      forceZh: false,
      storyGuide: false,
      frontendUi: true,
      regexCount: 1,
      regexScripts: [
        {
          id: 'rx-1',
          scriptName: '状态栏美化',
          findRegex: '/<st>([\\\\s\\\\S]*?)<\\\\/st>/gi',
          replaceString: htmlCardReplace,
          trimStrings: [],
          placement: [2],
          disabled: false,
          markdownOnly: true,
          promptOnly: false,
        }
      ],
      greetings: ['星河望向星空。<st>HP: 100 / 心情: 期待</st>'],
      greetingsCount: 1,
      greetingIndex: 0,
      messages: [
        { role: 'assistant', content: '星河望向星空。<st>HP: 100 / 心情: 期待</st>' }
      ],
      gallery: [],
      description: '前端卡测试',
      personality: '温柔',
      scenario: '天文台',
    };
    window.fetch = async (input, init = {}) => {
      const url = new URL(input.url || input, location.href);
      const p = url.pathname;
      if (p.includes('/characters/overview')) {
        return Response.json({ ok: true, bots: [{ ...sampleBot, frontendUi: window.frontendUiState }], models: [{ id: 'local', name: '本地测试模型' }] });
      }
      if (p.includes('/characters/detail')) {
        return Response.json({ ok: true, models: [{ id: 'local', name: '本地测试模型' }], bot: { ...sampleBot, frontendUi: window.frontendUiState } });
      }
      if (p.includes('/characters/model')) {
        const body = JSON.parse(init.body || '{}');
        window.cardApiCalls.push({ action: 'model', body });
        if (body.frontendUi !== undefined) window.frontendUiState = Boolean(body.frontendUi);
        return Response.json({ ok: true, frontendUi: window.frontendUiState, model: 'local', endpoint: '' });
      }
      if (p.includes('/characters/chat')) {
        const body = JSON.parse(init.body || '{}');
        window.cardApiCalls.push({ action: 'chat', body });
        if (body.setVariables) return Response.json({ok:true,variables:body.setVariables});
        if (body.rawGenerate === true) {
          return Response.json({ ok: true, text: '防反剑士技能树：格挡反击 / 剑气震荡' });
        }
        const nextMsgs = [
          ...sampleBot.messages,
          { role: 'user', content: body.text },
          { role: 'assistant', content: '收到你的指令！<st>HP: 98 / 心情: 开心</st>' },
        ];
        sampleBot.messages = nextMsgs;
        return Response.json({ ok: true, messages: nextMsgs, more: false });
      }
      return original(input, init);
    };
    window.nap = ms => new Promise(r => setTimeout(r, ms));
    let opener = document.querySelector('[data-open-characters]');
    if (!opener) {
      opener = document.createElement('button');
      opener.setAttribute('data-open-characters', '');
      document.body.append(opener);
    }
    opener.click();
  `);
  await js(`
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      if (document.querySelector('#ac-characters iframe.ac-card-sandbox') && window.cardApiCalls.some(c => c.action === 'chat' && c.body?.text)) break;
      await nap(80);
    }
    await nap(150);
  `);
  return js;
}

for (const [width, theme] of [[1280, 'dark'], [360, 'light']]) {
  test(`Edge ${width} (${theme}) frontend card renders in strict sandbox iframe, isolates parent, bridges triggerSlash & falls back to plain text`, async (t) => {
    const js = await mountFrontendCard(t, width, theme);

    // 1. Verify sandboxed iframe attributes, auto-resize, zero horizontal overflow, sandbox isolation, /setinput & /send
    const state = await js(`
      const dlg = document.querySelector('#ac-characters');
      const frame = dlg?.querySelector('iframe.ac-card-sandbox');
      const inputVal = dlg?.querySelector('[data-text]')?.value || '';
      const chatCalls = window.cardApiCalls.filter(c => c.action === 'chat');
      const overflow = Math.max(0, document.documentElement.scrollWidth - innerWidth);
      return {
        hasFrame: Boolean(frame),
        sandboxAttr: frame?.getAttribute('sandbox') || '',
        hasSameOrigin: (frame?.getAttribute('sandbox') || '').includes('allow-same-origin'),
        height: frame ? parseInt(getComputedStyle(frame).height, 10) : 0,
        inputVal,
        chatTexts: chatCalls.map(c => c.body?.text || ''),
        overflow,
      };
    `);
    assert.equal(state.hasFrame, true, 'sandboxed iframe should be rendered');
    assert.equal(state.sandboxAttr, 'allow-scripts', 'iframe must only allow-scripts');
    assert.equal(state.hasSameOrigin, false, 'iframe must NEVER include allow-same-origin');
    assert.ok(state.height >= 44 && state.height <= 1600, `iframe height should be auto-resized cleanly, got ${state.height}`);
    assert.equal(state.overflow, 0, 'no horizontal overflow');
    assert.match(state.inputVal, /^SANDBOX_OK:\d+:递给她一杯热茶$/, 'iframe must be isolated from parent DOM/localStorage and bridge triggerSlash(/setinput)');
    assert.ok(state.chatTexts.some(x => x.includes('继续探索星图')), 'TavernHelper.triggerSlash(/send) must submit chat message');

    const writes=await js("return window.cardApiCalls.filter(c=>c.body?.setVariables).map(c=>[c.body.expectedSessionId,c.body.setVariables.hp])");
    assert.deepEqual(writes,[['s_main',92]],'rapid full snapshots should persist just the final value');
    // 2. Verify interactive /setinput and /send via postMessage from the iframe (simulate clicking inside iframe? No — cross-origin iframe cannot be queried by parent! Instead verify via a test trigger or real pointer click at iframe coordinates!)
    // Since sandbox="allow-scripts" has an opaque origin, even parent JS cannot reach frame.contentDocument — which itself proves isolation!
    // Let's double check parent cannot read frame.contentDocument, then test toggling frontendUi off -> plain text fallback.
    const parentBlocked = await js(`
      const frame = document.querySelector('#ac-characters iframe.ac-card-sandbox');
      try { return Boolean(frame.contentDocument?.body?.innerHTML); } catch { return false; }
    `);
    assert.equal(parentBlocked, false, 'parent cannot directly access opaque-origin sandbox contentDocument');

    // 3. Toggle frontendUi off -> iframe removed, plain text shown, and backend notified
    const fallback = await js(`
      const cb = document.querySelector('#ac-characters [data-frontend-ui]');
      cb.checked = false;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
      await nap(120);
      const dlg = document.querySelector('#ac-characters');
      return {
        frameCount: dlg.querySelectorAll('iframe.ac-card-sandbox').length,
        hasRawTag: dlg.querySelector('[data-messages]')?.textContent?.includes('<st>HP: 100') || false,
        modelCalls: window.cardApiCalls.filter(c => c.action === 'model'),
      };
    `);
    assert.equal(fallback.frameCount, 0, 'turning off frontendUi must remove sandbox iframes');
    assert.equal(fallback.hasRawTag, true, 'plain text fallback must display raw content');
    assert.equal(fallback.modelCalls.at(-1)?.body?.frontendUi, false, 'model endpoint should persist frontendUi: false');

    // 4. Toggle frontendUi back on -> iframe restored + hover preview popover check
    const restored = await js(`
      const cb = document.querySelector('#ac-characters [data-frontend-ui]');
      cb.checked = true;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
      const row = document.querySelector('#ac-characters [data-toggle-preview="frontendUi"]');
      row?.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
      const pop = document.querySelector('#ac-characters .ac-toggle-preview-pop');
      const popVisible = Boolean(pop && !pop.hidden && pop.textContent.includes('关闭效果') && pop.textContent.includes('开启效果'));
      row?.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
      await nap(200);
      return { count: document.querySelectorAll('#ac-characters iframe.ac-card-sandbox').length, popVisible, popClosed: Boolean(pop?.hidden) };
    `);
    assert.ok(restored.count >= 2, `re-enabling frontendUi must restore sandbox iframes for assistant messages, got ${restored.count}`);
    assert.equal(restored.popVisible, true, 'hovering toggle row should show before/after comparison preview popover');
    assert.equal(restored.popClosed, true, 'leaving toggle row should hide comparison preview popover');

    // 5. Fullscreen Game Mode (zero-reload in-place!), cardStorage persistence, generateRaw bridge & seamless hot-swap
    const fsResult = await js(`
      const wrapsBefore = [...document.querySelectorAll('#ac-characters .ac-card-sandbox-wrap')];
      const targetWrap = wrapsBefore.at(-1);
      const origToken = targetWrap?.dataset?.sandboxToken || '';
      const origIframe = targetWrap?.querySelector('iframe.ac-card-sandbox');
      const fsBtn = targetWrap?.querySelector('.ac-sandbox-fs-btn');
      if (!fsBtn) return { hasBtn: false };
      fsBtn.click();
      await nap(120);
      const hudTop = document.querySelector('[data-game-fs-overlay]');
      const hudForm = document.querySelector('[data-fs-form]');
      const sameIframeOnEnter = targetWrap.classList.contains('is-fullscreen-inplace') && targetWrap.querySelector('iframe.ac-card-sandbox') === origIframe;
      const fsSandbox = origIframe?.getAttribute('sandbox') || '';
      const fsOverflow = Math.max(0, document.documentElement.scrollWidth - innerWidth);
      // Exit fullscreen and confirm ZERO iframe reload (exact same DOM node & token!)
      hudTop?.querySelector('[data-fs-exit]')?.click();
      await nap(80);
      const sameIframeOnExit = !targetWrap.classList.contains('is-fullscreen-inplace') && targetWrap.querySelector('iframe.ac-card-sandbox') === origIframe && targetWrap.dataset.sandboxToken === origToken;
      // Re-enter fullscreen and send a turn from bottom HUD bar -> seamless hot-swap to new frame
      fsBtn.click();
      await nap(100);
      const beforeChats = window.cardApiCalls.filter(c => c.action === 'chat' && !c.body?.rawGenerate).length;
      const hudForm2 = document.querySelector('[data-fs-form]');
      const inp = hudForm2?.querySelector('[data-fs-input]');
      inp.value = '全屏推进下一幕';
      hudForm2.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        const activeWrap = document.querySelector('#ac-characters .ac-card-sandbox-wrap.is-fullscreen-inplace');
        const nowToken = activeWrap?.dataset?.sandboxToken || '';
        if (window.cardApiCalls.filter(c => c.action === 'chat' && !c.body?.rawGenerate).length > beforeChats && nowToken && nowToken !== origToken) break;
        await nap(60);
      }
      const afterToken = document.querySelector('#ac-characters .ac-card-sandbox-wrap.is-fullscreen-inplace')?.dataset?.sandboxToken || '';
      document.querySelector('[data-game-fs-overlay] [data-fs-exit]')?.click();
      await nap(80);
      const cardStoreRaw = localStorage.getItem('ac_card_store_' + ${JSON.stringify(BOT_ID)}) || '';
      const rawGenCalls = window.cardApiCalls.filter(c => c.action === 'chat' && c.body?.rawGenerate === true);
      return {
        hasBtn: true,
        opened: Boolean(hudTop && hudForm),
        sameIframeOnEnter,
        sameIframeOnExit,
        fsSandbox,
        swapped: Boolean(origToken && afterToken && afterToken !== origToken),
        sentText: window.cardApiCalls.filter(c => c.action === 'chat' && !c.body?.rawGenerate).at(-1)?.body?.text || '',
        rawGenCount: rawGenCalls.length,
        cardStoreSaved: cardStoreRaw.includes('"wizard_step":"3"'),
        fsOverflow,
        closedAfterExit: !document.querySelector('[data-game-fs-overlay]'),
      };
    `);
    assert.equal(fsResult.hasBtn, true, 'frontend card should have fullscreen button');
    assert.equal(fsResult.opened, true, 'fullscreen HUD should open');
    assert.equal(fsResult.sameIframeOnEnter, true, 'entering fullscreen must reuse exact same iframe without reloading');
    assert.equal(fsResult.sameIframeOnExit, true, 'exiting fullscreen must reuse exact same iframe without losing progress');
    assert.equal(fsResult.fsSandbox, 'allow-scripts', 'fullscreen iframe must keep strict sandbox="allow-scripts"');
    assert.equal(fsResult.swapped, true, 'fullscreen stage must seamlessly hot-swap to the newly generated frame');
    assert.match(fsResult.sentText, /全屏推进下一幕/, 'fullscreen HUD form must submit user action');
    assert.ok(fsResult.rawGenCount >= 1, 'TavernHelper.generateRaw must bridge to backend rawGenerate');
    assert.equal(fsResult.cardStoreSaved, true, 'in-sandbox localStorage must persist per-card across reloads');
    assert.equal(fsResult.fsOverflow, 0, 'fullscreen game mode must have zero horizontal overflow');
    assert.equal(fsResult.closedAfterExit, true, 'exit button must cleanly close fullscreen overlay');

    // Use a real File and canvas, then verify the exact transport payload with the desktop reader.
    const png = await js(`
      const origFetch=window.fetch;
      let sent='';
      window.fetch=async(url,opts)=>{
        if(String(url).includes('/characters/import')){
          sent=JSON.parse(opts.body).png;
          return Response.json({ok:false,error:'fixture captured'},{status:400});
        }
        return origFetch(url,opts);
      };
      const picker=document.querySelector('#ac-characters .ac-card-drop input');
      if(!picker?.accept.includes('.json'))return '';
      const files=new DataTransfer();
      const json={spec:'chara_card_v${width===360?3:2}',data:{name:'星夜',first_mes:'山顶',alternate_greetings:['湖边'],
        character_book:{entries:[{keys:['moon'],content:'满月'}]}}};
      files.items.add(new File([JSON.stringify(json)],'星夜.json',{type:'application/json'}));
      picker.files=files.files;
      picker.dispatchEvent(new Event('change',{bubbles:true}));
      const end=Date.now()+3000;
      while(!sent&&Date.now()<end)await nap(40);
      window.fetch=origFetch;
      return sent;
    `);
    assert.ok(png,'JSON picker should send a readable card');
    const {card,avatar}=parseCharacterPng(png);
    assert.equal(card.spec,width===360?'chara_card_v3':'chara_card_v2');
    assert.equal(card.name,'星夜');
    assert.deepEqual(card.alternate_greetings,['湖边']);
    assert.equal(card.character_book.entries[0].content,'满月');
    assert.ok(avatar.includes('IDAT')&&!avatar.includes('iTXt'));

    // 6. Private-chat keep-alive: returning to main list & reopening frontend card must preserve exact same iframe (zero reload)
    const keepAlive = await js(`
      document.querySelector('#ac-characters [data-close]')?.click();
      await nap(120);
      // Disable auto-send for keep-alive check so iframe stays on its current frame
      const origChatFetch = window.fetch;
      window.ACCharacterFriends.open(${JSON.stringify(BOT_ID)});
      const dl1 = Date.now() + 2500;
      while (Date.now() < dl1) {
        if (document.querySelector('#ac-characters.card-private iframe.ac-card-sandbox')) break;
        await nap(60);
      }
      await nap(450);
      const firstIframe = document.querySelector('#ac-characters.card-private iframe.ac-card-sandbox');
      const firstToken = document.querySelector('#ac-characters.card-private .ac-card-sandbox-wrap')?.dataset?.sandboxToken || '';
      // Click the actual 返回 button (exercises mobile non-history.back() stash path on 360px!)
      document.querySelector('#ac-characters.card-private [data-close]')?.click();
      await nap(180);
      const hiddenWhileStashed = !document.querySelector('#ac-characters.card-private[open]');
      const chatOpenWhileStashed = document.body.classList.contains('chat-open');
      window.ACCharacterFriends.open(${JSON.stringify(BOT_ID)});
      await nap(180);
      const secondIframe = document.querySelector('#ac-characters.card-private iframe.ac-card-sandbox');
      const secondToken = document.querySelector('#ac-characters.card-private .ac-card-sandbox-wrap')?.dataset?.sandboxToken || '';
      return {
        hasFirst: Boolean(firstIframe),
        hiddenWhileStashed,
        chatOpenWhileStashed,
        sameIframe: Boolean(firstIframe && secondIframe && firstIframe === secondIframe),
        sameToken: Boolean(firstToken && firstToken === secondToken),
      };
    `);
    assert.equal(keepAlive.hasFirst, true, 'private frontend card should render iframe');
    assert.equal(keepAlive.hiddenWhileStashed, true, 'stashed dialog should not be open while on main list');
    if (width < 760) assert.equal(keepAlive.chatOpenWhileStashed, false, 'returning to main list must clear body.chat-open on mobile');
    assert.equal(keepAlive.sameIframe, true, 'reopening private frontend card must keep exact same iframe without reloading');
    assert.equal(keepAlive.sameToken, true, 'reopening private frontend card must keep exact same sandbox token');
  });
}
