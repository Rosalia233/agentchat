
(() => {
  'use strict';

  const canvas = document.getElementById('game');
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  const W = 696, H = 708;
  const $ = (id) => document.getElementById(id);

  // ── 素材 ─────────────────────────────────────────────
  const roomImg = new Image();
  const walkImg = new Image();
  const idleImg = new Image();
  roomImg.src = 'room.png';
  walkImg.src = 'sprite-walk.png';
  idleImg.src = 'sprite-idle.png';

  // 精灵表：166×220 每帧，2x 高清
  const FW = 166, FH = 220;
  const WALK_FRAMES = 6;
  const IDLE_FRAMES = 4;
  const SCALE = 0.75;                  // 显示为 124×165
  const DW = FW * SCALE;
  const DH = FH * SCALE;
  const FOOT = FH - 10;                // 脚底在帧内的位置
  const ROW = { down: 0, left: 1, right: 2, up: 3 };

  // ── 时间 ─────────────────────────────────────────────
  function hourNow() {
    const d = new Date();
    return d.getHours() + d.getMinutes() / 60;
  }
  function timeTheme() {
    const h = hourNow();
    if (h >= 5 && h < 8) return 'rgba(255,196,140,0.16)';
    if (h >= 8 && h < 11) return 'rgba(255,236,200,0.08)';
    if (h >= 11 && h < 16) return 'rgba(255,250,230,0.05)';
    if (h >= 16 && h < 19) return 'rgba(255,150,90,0.18)';
    if (h >= 19 && h < 22) return 'rgba(40,60,140,0.30)';
    return 'rgba(20,32,78,0.44)';
  }
  let themeTint = timeTheme();

  // ── 角色 ─────────────────────────────────────────────
  const girl = {
    x: 348, y: 610,
    dir: 'down',
    walk: 0, target: null, pending: null,
    animTime: 0, frameIndex: 0,
    idleFrame: 0, idleFrameAt: 0, nextBlinkAt: 2500 + Math.random() * 3000,
    idleTime: 0, autoPlan: null,
    pet: 0, happy: 0, mood: 'calm',
    speech: null
  };

  // ── 家具 ─────────────────────────────────────────────
  // rect: [x, y, w, h]  点击范围
  // stand: [x, y]       走过去站的位置
  const objects = [
    { id: 'bed', name: '床', rect: [20, 95, 195, 300], stand: [260, 460], mood: 'sleepy',
      lines: ['被子晒过太阳，暖烘烘的。', '她抱着鲸鱼抱枕，在床边坐了一会儿。', '床上铺着海浪纹的被子。', '她趴在床上，把脸埋进枕头里。'] },
    { id: 'window', name: '窗', rect: [270, 20, 240, 190], stand: [390, 300], mood: 'curious',
      lines: ['窗外是海，偶尔有鲸鱼游过去。', '她踮起脚，趴在窗台上看了好一会儿。', '今天的海很蓝。', '她把额头贴在凉凉的玻璃上。'] },
    { id: 'desk', name: '书桌', rect: [350, 65, 290, 260], stand: [400, 400], mood: 'curious',
      lines: ['桌上摊着一本讲深海的书。', '她把书翻到折了角的那一页。', '贝壳灯亮着，暖黄色。', '她拿起羽毛笔，又放下了。'] },
    { id: 'shelf', name: '书架', rect: [615, 30, 75, 340], stand: [600, 420], mood: 'curious',
      lines: ['最上层全是她捡回来的贝壳。', '她踮脚够了够，没够到。', '书脊上有一道细细的裂纹。'] },
    { id: 'wardrobe', name: '衣柜', rect: [575, 315, 110, 240], stand: [555, 570], mood: 'happy',
      lines: ['衣柜里一水儿的蓝白色裙子。', '她挑了一件，又放了回去。', '裙子上有淡淡的海盐味。'] },
    { id: 'tea', name: '茶桌', rect: [20, 450, 285, 200], stand: [340, 620], mood: 'happy',
      lines: ['茶还温着，有淡淡的海盐味。', '她端起杯子，抿了一小口。', '点心是刚烤好的。', '她掰了一小块点心，慢慢嚼。'] },
    { id: 'rug', name: '鲸鱼地毯', rect: [230, 310, 250, 180], stand: [355, 500], mood: 'happy',
      lines: ['她在鲸鱼地毯上打了个滚。', '地毯软软的，踩上去像踩在云上。', '她蹲下来，摸了摸地毯上的鲸鱼。'] },
    { id: 'whale-rug', name: '小鲸鱼地毯', rect: [480, 480, 170, 115], stand: [470, 600], mood: 'happy',
      lines: ['小鲸鱼地毯在冲她眨眼睛。', '她用脚尖描了描鲸鱼的尾巴。'] },
    { id: 'plant-l', name: '绿植', rect: [10, 325, 90, 120], stand: [120, 450], mood: 'calm',
      lines: ['叶子刚浇过水，亮亮的。', '她伸手拨了拨叶子。'] },
    { id: 'plant-r', name: '绿植', rect: [590, 545, 105, 125], stand: [575, 640], mood: 'calm',
      lines: ['叶子上停着一颗小水珠。', '她把水珠弹掉了。'] }
  ];

  for (const obj of objects) { if (ROOM_STORIES[obj.id]) obj.lines = ROOM_STORIES[obj.id]; }

  // 碰撞区
  const obstacles = [
    [18, 92, 200, 310],
    [348, 60, 295, 275],
    [612, 25, 80, 350],
    [572, 310, 118, 250],
    [18, 445, 290, 210],
    [8, 320, 95, 130],
    [585, 540, 110, 135]
  ];

  const scene = createRoomScene({ctx,objects});
  const FLOOR = { top: 210, bottom: 660, left: 40, right: 655 };
  function blocked(x, y) {
    if (x < FLOOR.left || x > FLOOR.right || y < FLOOR.top || y > FLOOR.bottom) return true;
    const r = 14;
    for (const [ox, oy, ow, oh] of (scene.ready && scene.enabled ? scene.obstacles : obstacles)) {
      if (x + r > ox && x - r < ox + ow && y > oy && y < oy + oh) return true;
    }
    return false;
  }

  // ── 粒子 ─────────────────────────────────────────────
  const hearts = [], sparkles = [], puffs = [], ripples = [], dust = [], fireflies = [];
  for (let i = 0; i < 24; i++) {
    dust.push({
      x: 150 + Math.random() * 450, y: 150 + Math.random() * 420,
      vx: (Math.random() - 0.5) * 5, vy: -1.5 - Math.random() * 4,
      life: 3 + Math.random() * 5
    });
  }
  for (let i = 0; i < 8; i++) {
    fireflies.push({
      x: 120 + Math.random() * 480, y: 260 + Math.random() * 280,
      phase: Math.random() * Math.PI * 2
    });
  }

  let affection = Number(localStorage.getItem('whale-room-affection') || 0) || 0;
  let hovered = null;
  let lastTime = performance.now();
  const keys = new Set();

  // ── 文案 ─────────────────────────────────────────────
  const PET_LOW = ['唔……', '（她愣了一下）', '（耳朵动了动）', '诶？'];
  const PET_HIGH = ['咕噜咕噜……', '呼哇～被摸到了。', '（她眯起眼睛蹭了蹭你的手）', '再摸一下也可以哦。', '（尾巴不自觉地摇起来）'];
  const TALK = ['今天的海很安静呢。', '你回来啦。', '我一直在这儿。', '刚才窗外有鲸鱼游过去。',
    '你要不要坐一会儿？', '（她想了想，又笑了）', '我不太会说话……但我在听。'];

  function tier() {
    if (affection < 5) return '还没熟';
    if (affection < 15) return '有点熟';
    if (affection < 30) return '亲近';
    if (affection < 60) return '黏人';
    return '离不开';
  }

  function setDialogue(text) {
    const box = $('dialogue');
    box.classList.remove('dim');
    box.innerHTML = '<span class="who">她</span>' + text;
  }
  function idleDialogue() {
    const box = $('dialogue');
    box.classList.add('dim');
    box.textContent = '点地板让她走过去；点她摸摸头；点床、书桌、衣柜可以互动。';
  }
  function updateMoodLine() {
    const m = { calm: '安静地待着', happy: '心情很好', curious: '有点好奇', sleepy: '有点困了' }[girl.mood] || '安静地待着';
    $('mood-line').textContent = tier() + ' · ' + m;
  }
  function updateClock() {
    const d = new Date();
    $('clock').textContent = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
  function say(text, life = 2.6) { girl.speech = { text, life, max: life }; }

  // ── 粒子生成 ─────────────────────────────────────────
  function spawnHearts(n) {
    for (let i = 0; i < n; i++) {
      hearts.push({
        x: girl.x + (Math.random() - 0.5) * 40,
        y: girl.y - 110,
        vx: (Math.random() - 0.5) * 26,
        vy: -32 - Math.random() * 26,
        life: 1.6 + Math.random() * 0.7,
        size: 3 + Math.floor(Math.random() * 3)
      });
    }
  }
  function spawnSparkles(x, y, n) {
    for (let i = 0; i < n; i++) {
      sparkles.push({
        x: x + (Math.random() - 0.5) * 66,
        y: y + (Math.random() - 0.5) * 46,
        vy: -20 - Math.random() * 22,
        life: 0.8 + Math.random() * 0.6,
        color: Math.random() > 0.5 ? '#ffffff' : '#ffe9a8'
      });
    }
  }
  function spawnPuff(x, y) {
    puffs.push({
      x: x + (Math.random() - 0.5) * 12, y,
      vx: (Math.random() - 0.5) * 20, vy: -6 - Math.random() * 8,
      life: 0.42, size: 2 + Math.random() * 2
    });
  }

  // ── 动作 ─────────────────────────────────────────────
  function petGirl() {
    life.action("happy", 4);
    girl.pet = 1.4; girl.happy = 2.4; girl.mood = 'happy';
    spawnHearts(7);
    affection++;
    localStorage.setItem('whale-room-affection', String(affection));
    $('affection').textContent = affection;
    updateMoodLine();
    const pool = affection < 10 ? PET_LOW : PET_HIGH;
    const line = pool[(Math.random() * pool.length) | 0];
    say(line); setDialogue(line);
  }
  function talkToHer() {
    life.action("wave", 4);
    const line = TALK[(Math.random() * TALK.length) | 0];
    girl.happy = 1.4; girl.mood = 'happy';
    say(line); setDialogue(line);
    spawnSparkles(girl.x, girl.y - 90, 6);
  }
  const navigator = createRoomNavigator({ floor: FLOOR, blocked });
  function setDestination(x,y) {
    girl.route=navigator.find(girl.x,girl.y,x,y);
    girl.target=girl.route.shift() || null;
  }
  function interact(obj) {
    girl.pending = obj;
    setDestination(obj.stand[0], obj.stand[1]);
    girl.autoPlan = null;
    setDialogue('（朝' + obj.name + '走过去…）');
  }
  function finishInteract(obj) {
    girl.pending = null;
    girl.happy = 1.5;
    girl.mood = obj.mood || 'calm';
    spawnSparkles(girl.x, girl.y - 100, 8);
    const line = obj.lines[(Math.random() * obj.lines.length) | 0];
    life.interact(obj, line);
    say(line); setDialogue(line);
    updateMoodLine();
  }

  // 自主行为
  const AUTO = objects.filter((o) => o.id !== 'shelf');
  function planAuto() {
    const chance = affection < 5 ? 0.35 : affection < 15 ? 0.55 : 0.8;
    if (Math.random() > chance) {
      girl.autoPlan = { type: 'idle', until: performance.now() + 4000 + Math.random() * 4000 };
      return;
    }
    const needs = life.state;
    const wanted = needs.energy < 30 ? 'bed' : needs.hunger > 65 ? 'tea' : null;
    const spot = AUTO.find(o => o.id === wanted) || AUTO[(Math.random() * AUTO.length) | 0];
    girl.autoPlan = { type: 'walk', until: performance.now() + 12000 };
    setDestination(spot.stand[0], spot.stand[1]);
    girl.pending = { ...spot, _auto: true };
  }

  // ── 移动 ─────────────────────────────────────────────
  function moveToward(dt) {
    if (!girl.target) { girl.walk = 0; return; }
    if(girl.outfit==='pajamas'){girl.outfit='day';spawnPuff(girl.x,girl.y);}
    const dx = girl.target.x - girl.x;
    const dy = girl.target.y - girl.y;
    const d = Math.hypot(dx, dy);
    if (d < 4) {
      girl.x=girl.target.x; girl.y=girl.target.y;
      if (girl.route?.length) { girl.target=girl.route.shift(); return; }
      girl.target = null; girl.walk = 0;
      if (girl.pending) {
        const p = girl.pending;
        girl.pending = null;
        finishInteract(p);
      }
      return;
    }
    const speed = 105;
    const nx = (dx / d) * speed * dt;
    const ny = (dy / d) * speed * dt;
    let moved = false;
    if (!blocked(girl.x + nx, girl.y)) { girl.x += nx; moved = true; }
    if (!blocked(girl.x, girl.y + ny)) { girl.y += ny; moved = true; }
    if (!moved) { girl.target = null; girl.walk = 0; return; }
    girl.dir = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up');
    girl.walk += dt * 10;
    if (Math.random() < dt * 4) spawnPuff(girl.x, girl.y);
  }

  // ── 更新 ─────────────────────────────────────────────
  function update(dt) {
    bed.update(dt);
    life.update(dt);
    girl.pet = Math.max(0, girl.pet - dt);
    girl.happy = Math.max(0, girl.happy - dt);

    // 走路动画
    girl.animTime += dt;
    if (girl.animTime >= 0.11) {
      girl.animTime = 0;
      girl.frameIndex = (girl.frameIndex + 1) % WALK_FRAMES;
    }
    // 待机：呼吸 + 眨眼
    if (!girl.target) {
      girl.idleFrameAt += dt;
      if (girl.idleFrameAt > 1.5) {
        girl.idleFrameAt = 0;
        girl.idleFrame = girl.idleFrame === 0 ? 1 : 0;
      }
      if (performance.now() > girl.nextBlinkAt) {
        girl.idleFrame = 3;
        setTimeout(() => { if (!girl.target && girl.idleFrame === 3) girl.idleFrame = 0; }, 170);
        girl.nextBlinkAt = performance.now() + 3400 + Math.random() * 4200;
      }
    }

    if (!update._t || performance.now() - update._t > 10000) {
      update._t = performance.now();
      themeTint = timeTheme();
      updateClock();
    }

    // 自主
    if (!girl.target && !girl.held && !bed.active) {
      girl.idleTime += dt;
      if (girl.idleTime > 7 && !girl.autoPlan && girl.pet <= 0) { planAuto(); girl.idleTime = 0; }
    } else girl.idleTime = 0;
    if (girl.autoPlan && performance.now() > girl.autoPlan.until) girl.autoPlan = null;

    // 键盘
    let kx = 0, ky = 0;
    if (keys.has('ArrowLeft') || keys.has('a')) kx--;
    if (keys.has('ArrowRight') || keys.has('d')) kx++;
    if (keys.has('ArrowUp') || keys.has('w')) ky--;
    if (keys.has('ArrowDown') || keys.has('s')) ky++;
    if ((kx || ky) && !girl.held) {
      if(girl.outfit==='pajamas'){girl.outfit='day';spawnPuff(girl.x,girl.y);}
      girl.target = null; girl.route = []; girl.pending = null; girl.autoPlan = null;
      const len = Math.hypot(kx, ky) || 1;
      const nx = (kx / len) * 115 * dt;
      const ny = (ky / len) * 115 * dt;
      if (!blocked(girl.x + nx, girl.y)) girl.x += nx;
      if (!blocked(girl.x, girl.y + ny)) girl.y += ny;
      girl.dir = Math.abs(kx) > Math.abs(ky) ? (kx > 0 ? 'right' : 'left') : (ky > 0 ? 'down' : 'up');
      girl.walk += dt * 10;
      if (Math.random() < dt * 4) spawnPuff(girl.x, girl.y);
    } else if (!girl.held) moveToward(dt);

    // 气泡
    if (girl.speech) {
      girl.speech.life -= dt;
      if (girl.speech.life <= 0) girl.speech = null;
    }

    // 粒子
    for (let i = hearts.length - 1; i >= 0; i--) {
      const h = hearts[i];
      h.life -= dt; h.x += h.vx * dt; h.y += h.vy * dt;
      if (h.life <= 0) hearts.splice(i, 1);
    }
    for (let i = sparkles.length - 1; i >= 0; i--) {
      const s = sparkles[i];
      s.life -= dt; s.y += s.vy * dt;
      if (s.life <= 0) sparkles.splice(i, 1);
    }
    for (let i = puffs.length - 1; i >= 0; i--) {
      const p = puffs[i];
      p.life -= dt; p.x += p.vx * dt; p.y += p.vy * dt;
      if (p.life <= 0) puffs.splice(i, 1);
    }
    for (let i = ripples.length - 1; i >= 0; i--) {
      ripples[i].life -= dt;
      if (ripples[i].life <= 0) ripples.splice(i, 1);
    }
    for (const d of dust) {
      d.x += d.vx * dt; d.y += d.vy * dt; d.life -= dt;
      if (d.life <= 0) {
        d.x = 150 + Math.random() * 450;
        d.y = 200 + Math.random() * 400;
        d.life = 4 + Math.random() * 5;
      }
    }
  }

  // ── 绘制 ─────────────────────────────────────────────
  function drawHeart(x, y, size, alpha) {
    ctx.globalAlpha = alpha;
    ctx.fillStyle = '#ff8fb3';
    ctx.fillRect(x - size, y, size, size);
    ctx.fillRect(x, y, size, size);
    ctx.fillRect(x - size * 2, y + size, size * 5, size);
    ctx.fillRect(x - size, y + size * 2, size * 3, size);
    ctx.fillRect(x, y + size * 3, size, size);
    ctx.globalAlpha = 1;
  }

  function drawGirl() {
    if (!walkImg.complete || !idleImg.complete) return;
    const walking = girl.walk > 0;

    // 影子
    ctx.globalAlpha = (life.inBed || girl.lifted) ? 0 : 0.26;
    ctx.fillStyle = '#2e3f5e';
    ctx.beginPath();
    ctx.ellipse(girl.x, girl.y + 2, DW * 0.24, 9, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;

    const row = ROW[girl.dir] ?? 0;
    const sheet = walking ? walkImg : idleImg;
    const col = walking ? (girl.frameIndex % WALK_FRAMES) : (girl.idleFrame % IDLE_FRAMES);
    const dx = girl.x - DW / 2;
    const dy = girl.y - (FOOT / FH) * DH;

    ctx.save();
    if (girl.pet > 0) ctx.translate(Math.sin(performance.now() / 85) * 2.2, 0);
    if (!life.drawPose() && sheet.complete && sheet.naturalWidth) {
      ctx.drawImage(sheet, col * FW, row * FH, FW, FH,
        Math.round(dx), Math.round(dy), Math.round(DW), Math.round(DH));
    }
    ctx.restore();

    // 头顶气泡
    if (girl.speech) {
      const alpha = Math.min(1, girl.speech.life / 0.5);
      ctx.globalAlpha = alpha;
      ctx.font = '13px "Microsoft YaHei", sans-serif';
      const text = girl.speech.text;
      const tw = ctx.measureText(text).width;
      const bw = Math.min(300, tw + 24);
      const bx = Math.max(8, Math.min(W - bw - 8, life.anchor.x - bw / 2));
      const by = Math.max(6, bed.inBed ? bed.speechY : life.anchor.y - (life.inBed ? 110 : DH) - 36);
      ctx.fillStyle = 'rgba(20,30,50,0.9)';
      ctx.beginPath();
      const r = 8;
      ctx.moveTo(bx + r, by);
      ctx.lineTo(bx + bw - r, by);
      ctx.quadraticCurveTo(bx + bw, by, bx + bw, by + r);
      ctx.lineTo(bx + bw, by + 26 - r);
      ctx.quadraticCurveTo(bx + bw, by + 26, bx + bw - r, by + 26);
      ctx.lineTo(bx + bw / 2 + 6, by + 26);
      ctx.lineTo(bx + bw / 2, by + 32);
      ctx.lineTo(bx + bw / 2 - 6, by + 26);
      ctx.lineTo(bx + r, by + 26);
      ctx.quadraticCurveTo(bx, by + 26, bx, by + 26 - r);
      ctx.lineTo(bx, by + r);
      ctx.quadraticCurveTo(bx, by, bx + r, by);
      ctx.fill();
      ctx.fillStyle = '#e8f2ff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, bx + bw / 2, by + 13);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.globalAlpha = 1;
    }
  }

  function drawAtmosphere() {
    const h = hourNow();
    const day = h >= 7 && h < 18;
    if (day) {
      const g = ctx.createLinearGradient(300, 60, 520, 480);
      g.addColorStop(0, 'rgba(255,248,220,0.16)');
      g.addColorStop(1, 'rgba(255,248,220,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(300, 80); ctx.lineTo(430, 80);
      ctx.lineTo(560, 480); ctx.lineTo(330, 480);
      ctx.closePath(); ctx.fill();
    }
    ctx.fillStyle = '#fff8dc';
    for (const d of dust) {
      ctx.globalAlpha = Math.max(0, Math.min(0.5, d.life / 8)) * (day ? 0.5 : 0.2);
      ctx.fillRect(d.x | 0, d.y | 0, 2, 2);
    }
    ctx.globalAlpha = 1;
    if (h >= 19 || h < 5) {
      for (const f of fireflies) {
        f.phase += 0.016;
        const x = f.x + Math.sin(f.phase) * 18;
        const y = f.y + Math.cos(f.phase * 0.7) * 14;
        ctx.globalAlpha = Math.max(0, 0.4 + Math.sin(f.phase * 2) * 0.35);
        ctx.fillStyle = '#ffe9a0';
        ctx.beginPath();
        ctx.arc(x, y, 2.4, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    }
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    scene.hideBed=bed.rendering;
    if (scene.ready && scene.enabled) {
      scene.drawBackground();scene.drawBack();scene.drawBeforeCharacter({y:life.anchor.y,furniture:life.inBed?'bed':null});
    } else if (roomImg.complete && roomImg.naturalWidth) {
      ctx.drawImage(roomImg, 0, 0, W, H);
    } else {
      ctx.fillStyle = '#d9eaf9';
      ctx.fillRect(0, 0, W, H);
    }

    if(bed.rendering){bed.drawBack();if(!bed.inBed)bed.drawQuilt();}
    drawAtmosphere();
    if (!drag.dragging) drawGirl();
    if (scene.ready && scene.enabled) scene.drawAfterCharacter({y:life.anchor.y,furniture:life.inBed?'bed':null});
    else life.drawFront();
    if(bed.rendering&&bed.inBed)bed.drawQuilt();
    if (drag.dragging) drawGirl();

    for (const p of puffs) {
      ctx.globalAlpha = Math.max(0, p.life * 1.4);
      ctx.fillStyle = '#e8dcc4';
      ctx.fillRect(p.x | 0, p.y | 0, Math.max(1, p.size | 0), Math.max(1, p.size | 0));
      ctx.globalAlpha = 1;
    }
    for (const r of ripples) {
      const t = 1 - r.life / r.max;
      ctx.globalAlpha = (1 - t) * 0.7;
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(r.x, r.y, 6 + t * 22, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    for (const h of hearts) drawHeart(h.x, h.y, h.size, Math.max(0, h.life / 2.3));
    for (const s of sparkles) {
      ctx.globalAlpha = Math.max(0, s.life);
      ctx.fillStyle = s.color;
      ctx.fillRect(s.x | 0, s.y | 0, 2, 2);
      ctx.globalAlpha = 1;
    }

    if (themeTint) {
      ctx.fillStyle = themeTint;
      ctx.fillRect(0, 0, W, H);
    }

    if (hovered && !girl.target) {
      const [x, y, w, h] = hovered.rect;
      ctx.strokeStyle = 'rgba(255,255,255,.5)';
      ctx.lineWidth = 2;
      ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);
      ctx.fillStyle = 'rgba(255,255,255,.06)';
      ctx.fillRect(x, y, w, h);
    }
    drag.drawIndicator(ctx);
  }

  function loop(now) {
    const dt = Math.min(0.05, (now - lastTime) / 1000);
    lastTime = now;
    update(dt);
    draw();
    requestAnimationFrame(loop);
  }
  const life = createRoomLife({ girl, objects, ctx, say, setDialogue });
  const bed = createBedRoutine({girl,life,scene,objects,ctx,say,setDialogue});
  life.bedRoutine=bed;
  life.requestBed=()=>interact(objects.find(obj=>obj.id==='bed')); 
  const drag = createRoomDrag({ canvas, girl, life, point:canvasPoint, hitGirl, onTap, navigator, pet:petGirl, say:text=>{say(text);setDialogue(text);},
    land(x,y){spawnPuff(x,y);spawnSparkles(x,y-15,6);}
  });
  requestAnimationFrame(loop);

  // ── 输入 ─────────────────────────────────────────────
  window.addEventListener('keydown', (e) => {
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    if (['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','w','a','s','d'].includes(e.key)) {
      keys.add(e.key);
      e.preventDefault();
    }
  });
  window.addEventListener('keyup', (e) => keys.delete(e.key));

  function canvasPoint(event) {
    const rect = canvas.getBoundingClientRect();
    const cx = event.touches ? event.touches[0].clientX : event.clientX;
    const cy = event.touches ? event.touches[0].clientY : event.clientY;
    return {
      x: ((cx - rect.left) / rect.width) * W,
      y: ((cy - rect.top) / rect.height) * H
    };
  }
  function hitObject(x, y) {
    for (let i = objects.length - 1; i >= 0; i--) {
      const [ox, oy, ow, oh] = objects[i].rect;
      if (x >= ox && x <= ox + ow && y >= oy && y <= oy + oh) return objects[i];
    }
    return null;
  }
  function hitGirl(x, y) {
    if(bed.inBed){const a=bed.anchor;return x>a.x-80&&x<a.x+80&&y>a.y-170&&y<a.y+10;}
    if (life.inBed) { const a=life.anchor; return x>a.x-80 && x<a.x+80 && y>a.y-110 && y<a.y; }
    return x > girl.x - DW * 0.55 && x < girl.x + DW * 0.55
      && y > girl.y - DH * 1.02 && y < girl.y + 12;
  }
  function onTap(x, y) {
    if (hitGirl(x, y)) { petGirl(); return; }
    const obj = hitObject(x, y);
    if (obj) { interact(obj); return; }
    if (!blocked(x, y)) {
      ripples.push({ x, y, life: 0.55, max: 0.55 });
      setDestination(x,y);
      girl.pending = null;
      girl.autoPlan = null;
      idleDialogue();
    }
  }
  canvas.addEventListener('mousemove', (e) => {
    if (drag.active) return;
    const p = canvasPoint(e);
    const obj = hitObject(p.x, p.y);
    hovered = obj;
    const label = $('hover-label');
    if (obj && !hitGirl(p.x, p.y)) {
      label.textContent = obj.name;
      label.classList.add('show');
      canvas.style.cursor = 'pointer';
    } else {
      label.classList.remove('show');
      canvas.style.cursor = hitGirl(p.x, p.y) ? 'grab' : 'pointer';
    }
  });
  canvas.addEventListener('mouseleave', () => {
    hovered = null;
    $('hover-label').classList.remove('show');
  });

  if(location.protocol==='file:')$('room-platform-back').style.display='none';
  window.addEventListener('blur',()=>keys.clear());
  $('room-style-btn').onclick = () => scene.toggle();
  $('pet-btn').onclick = petGirl;
  $('talk-btn').onclick = talkToHer;

  // 调试接口
  window.__whale = {
    get girl() { return girl; },
    get life() { return life; },
    get objects() { return objects; },
    navigator, interact, update, scene, drag, blocked, bed,
    setPose(pose, x, y, extra = {}) { Object.assign(girl, { pose, x, y, ...extra }); }
  };

  $('affection').textContent = affection;
  updateMoodLine();
  updateClock();
  idleDialogue();
})();
