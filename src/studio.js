// studio —— 她们自己的"作品"生成（2026-10-27，Nono："她们现在能干的事情太少了。
// 能不能比如让她们玩游戏做直播做视频之类的，比如椿花可以试试做asmr"）
// ═════════════════════════════════════════════════════════════════════════════
// 定位（Nono 选的方案）：**只做"她自己的内容"** —— 真的生成一段可听/可看的东西，
// 存进自己房间，聊天时能说"我录了段东西给你"，不接真实直播平台、不占带宽、不要账号。
//
// 两条产物线：
//   ① asmr / voice-clip：GPT-SoVITS 合成 → ffmpeg 做安静前置/尾音 → 一条音频作品
//   ② video：一张图（她房间里的收藏/自己房间的图）+ 音频 + ffmpeg 合成 → 带静止画面的短视频
//
// 目录结构（都在她自己的房间下面，不碰别处）：
//   sisters/<room>/作品/
//     ├── 2026-10-27-asmr-831.wav        成品音频
//     ├── 2026-10-27-video-412.mp4       成品视频
//     └── 作品目录.md                     作品清单（人可读，也供 roomDigest 注入）
//
// 设计原则：
//   · **动作是真的**：真调 TTS、真跑 ffmpeg、真写文件；失败就返回 null，绝不假装成功
//   · **不阻塞聊天**：生成一次 40~120s，只由 self-life 的安静时段调用，不在消息路径上
//   · **失败可诊断**：每步都写 ops-log；TTS 不可用时不重试（返回 null + 理由）
//   · **内容由她的卡决定**：脚本/台词从 persona 的口气和当日事件拼，不外部生成
// ═════════════════════════════════════════════════════════════════════════════
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** GPT-SoVITS 服务。
 *  TTS-ROUTE（2026-10-27 16:3x，Nono："我又清了一次笔记本内存 你看看"）
 *  桌面 CPU 合成 6.5s 语音要 41s；**笔记本 RTX4060 GPU 只要 10s（快 4 倍）**。
 *  现在优先走笔记本（192.168.137.1:9880，SSH 隧道 127.0.0.1:9882），
 *  不通再退回本机 :9880。两台都会自己判断，不会因为一边挂了就整个功能哑掉。
 */
export const TTS_CANDIDATES = [
  'http://127.0.0.1:9880',        // 本机（默认；笔记本隧道断开时这是唯一可用）
  'http://127.0.0.1:9882'         // 笔记本 GPU（SSH 隧道开着时更快，可选）
];
export const TTS_DEFAULT = TTS_CANDIDATES[0];

/** 桌面本机 TTS 按需拉起（ON-DEMAND-TTS）。
 *  2026-10-27 黑屏实锤：TTS 常驻吃 2.7~4G 内存，16G 机器只剩几百兆 → 系统黑屏。
 *  改成和 voice-tts 插件同一套做法：用时才起、起完等就绪；不用不占内存。
 *  （不做自动退出——由 sentinel 的 tts-idle 逻辑或手动清；这里只管"要时能起来"）
 */
let __ttsBooting = null;
export async function ensureLocalTts({ root = 'D:/deepseek/GPT-SoVITS', pythonPath = 'D:/deepseek/GPT-SoVITS/venv/Scripts/python.exe', port = 9880, waitMs = 120000 } = {}) {
  // 先探活
  try {
    const r = await fetch(`http://127.0.0.1:${port}/docs`, { signal: AbortSignal.timeout(2000) });
    if (r.ok) return true;
  } catch { /* 没起 */ }
  if (__ttsBooting) return __ttsBooting;
  __ttsBooting = (async () => {
    try {
      if (!fs.existsSync(pythonPath)) return false;
      const { spawn } = await import('node:child_process');
      const p = spawn(pythonPath, ['run_tts_sf.py', '-a', '127.0.0.1', '-p', String(port), '-c', 'GPT_SoVITS/configs/tts_infer.yaml'], {
        cwd: root, detached: true, stdio: 'ignore', windowsHide: true,
        env: { ...process.env, OMP_NUM_THREADS: '4' }
      });
      p.unref();
      const t0 = Date.now();
      while (Date.now() - t0 < waitMs) {
        await new Promise((r) => setTimeout(r, 2000));
        try {
          const r = await fetch(`http://127.0.0.1:${port}/docs`, { signal: AbortSignal.timeout(1500) });
          if (r.ok) return true;
        } catch { /* 还在加载 */ }
      }
      return false;
    } finally { __ttsBooting = null; }
  })();
  return __ttsBooting;
}

/** 探活：返回第一个能应答 /docs 的 TTS 服务；都不可用返回 null。 */
export async function pickTtsServer(timeoutMs = 1200) {
  for (const base of TTS_CANDIDATES) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      const r = await fetch(`${base}/docs`, { signal: ctrl.signal });
      clearTimeout(t);
      if (r.ok) return base;
    } catch { /* 试下一个 */ }
  }
  return null;
}
/** ffmpeg：优先用 imageio-ffmpeg 的二进制，没有再退回 PATH / Python311 自带。 */
const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FFMPEG_CANDIDATES = [
  'D:/Program Files/Python311/Lib/site-packages/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe',
  'D:/Program Files/Python311/ffmpeg.exe',
  'ffmpeg'
];
/** 三姊妹的音色配置（与 voice-final.json 同源；这里只取 ref/prompt）。 */
// VOICE-REF-ROUTE（2026-10-27 16:4x）：参考音频路径**跟着 TTS 服务走**——
// 笔记本的服务读不到桌面的 D:/，必须用笔记本自己的 F:/GPT-SoVITS/voice-assets。
// 每个 TTS 端点一份 ref 前缀；synthToWav 按选中的服务换路径。
const VOICE = {
  小柚: { file: 'xiaoyou-c1.wav', prompt: '哥哥你回来啦！饭我热好了——一起吃吧。', speed: 1.0 },
  桐子: { file: 'kotone-k1.wav', prompt: '哼，这么晚才回来。饭在锅里，自己盛。……怎么，还想我喂你？', speed: 1.0 },
  椿花: { file: 'chunhua-c1.wav', prompt: '……嗯。我知道了。别站那么近。', speed: 0.92 }
};
/** TTS 端点 → 参考音频根目录。 */
const VOICE_ROOTS = {
  'http://127.0.0.1:9882': 'F:/GPT-SoVITS/voice-assets/design',   // 笔记本（SSH 隧道）
  'http://127.0.0.1:9880': 'D:/deepseek/voice-assets/design'       // 本机
};
/** 按端点取参考音频绝对路径。 */
export function refAudioFor(botName, base) {
  const v = VOICE[String(botName || '').trim()];
  if (!v) return null;
  const root = VOICE_ROOTS[base] || VOICE_ROOTS['http://127.0.0.1:9880'];
  return `${root}/${v.file}`;
}

export function ffmpegPath() {
  for (const p of FFMPEG_CANDIDATES) {
    try { if (p === 'ffmpeg' || fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  return 'ffmpeg';
}

export function workDir(room) { return path.join(room, '作品'); }

/** 作品目录（人可读清单）。每次生成后重写；roomDigest 会读它。 */
export function indexPath(room) { return path.join(workDir(room), '作品目录.md'); }

/** 她已发布的作品清单（按时间倒序，最多 limit 条）。 */
export function listWorks(room, limit = 12) {
  try {
    const dir = workDir(room);
    return fs.readdirSync(dir)
      // WORKS-CLEAN（2026-10-27 17:2x）：过滤掉中间产物（.tmp-intro/.tmp-outro/.tmpv）——
      // 这些是合成过程中的临时 wav，不该出现在"我的作品"里（实测作品目录被它们占满）。
      .filter((f) => /\.(wav|mp3|mp4|webm|ogg)$/i.test(f) && !/^\./.test(f) && !/^_/.test(f))
      .map((f) => {
        const full = path.join(dir, f);
        const st = fs.statSync(full);
        return { file: f, full, size: st.size, at: st.mtimeMs };
      })
      .sort((a, b) => b.at - a.at)
      .slice(0, limit);
  } catch { return []; }
}

/**
 * 取一张能当封面的图。
 * 顺序：她房间的收藏/ → 房间根 → **selfie-cache（她自己的自拍，来自各实例的 selfie-cache 目录）**
 * → images 目录的 draw-*.png。都是她自己的图（不是网图），可以当自己的作品封面。
 */
export function findCoverImage(room, dataDir = '') {
  const dirs = [path.join(room, '收藏'), room];
  // 从 room 反推 app 根：…/resources/app/sisters/<roomId>
  try {
    const appRoot = path.resolve(room, '..', '..');        // resources/app
    const qqRoot = path.resolve(appRoot, '..', '..');      // QQ Agent
    const dd = dataDir || process.env.QQ_AGENT_DATA_DIR || path.join(qqRoot, 'data');
    dirs.push(path.join(dd, 'selfie-cache'));
    dirs.push(path.join(dd, 'images'));
  } catch { /* 推不出来就只用房间目录 */ }
  for (const d of dirs) {
    try {
      const hit = fs.readdirSync(d)
        .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
        .map((f) => ({ f, mt: fs.statSync(path.join(d, f)).mtimeMs }))
        .sort((a, b) => b.mt - a.mt)[0];
      if (hit) return path.join(d, hit.f);
    } catch { /* 没这个目录就继续 */ }
  }
  return null;
}

// ── 文本 → 语音 ────────────────────────────────────────────────────────────
/**
 * 调 GPT-SoVITS 合成一条音频。**不走 voice-tts 插件**（那是消息路径），直接打 HTTP。
 * 失败抛异常（调用方决定怎么记）。
 */
export async function synthToWav({ botName, text, outFile, server = '', timeoutMs = 300000 }) {
  const v = VOICE[String(botName || '').trim()];
  if (!v) throw new Error(`没有 ${botName} 的音色配置`);
  let base = server || await pickTtsServer();
  if (!base) {
    // ON-DEMAND：都不在线 → 本机按需拉起（约 40~90 秒），再选一次
    const ok = await ensureLocalTts();
    if (ok) base = 'http://127.0.0.1:9880';
  }
  if (!base) throw new Error('TTS 服务不可用（笔记本隧道与本机 9880 都不通，且拉起失败）');
  const refPath = refAudioFor(botName, base);
  if (!refPath) throw new Error(`没有 ${botName} 的参考音频映射`);
  const body = JSON.stringify({
    text: String(text || '').slice(0, 2000), text_lang: 'zh',
    ref_audio_path: refPath, prompt_text: v.prompt, prompt_lang: 'zh',
    text_split_method: 'cut5', batch_size: 1, media_type: 'wav', streaming_mode: false,
    top_k: 8, top_p: 1, temperature: 0.45,
    speed_factor: Number(v.speed) || 1.0,
    seed: 42, repetition_penalty: 1.35
  });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let buf;
  try {
    const res = await fetch(`${base}/tts`, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body, signal: ctrl.signal });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error(`TTS HTTP ${res.status}: ${t.slice(0, 160)}`);
    }
    buf = Buffer.from(await res.arrayBuffer());
    if (!buf || buf.length < 5000) throw new Error(`TTS 音频过小（${buf ? buf.length : 0} 字节）`);
  } finally { clearTimeout(timer); }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, buf);
  return outFile;
}

/** 跑一个子进程并收集 stdout/stderr（用于调用 python 引擎）。 */
export function runProcess(cmd, args, { timeoutMs = 600000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout?.on('data', (d) => { if (out.length < 200000) out += String(d); });
    p.stderr?.on('data', (d) => { if (err.length < 200000) err += String(d); });
    const timer = setTimeout(() => { try { p.kill(); } catch { /* ignore */ } reject(new Error('子进程超时')); }, timeoutMs);
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`exit=${code}: ${err.slice(-400)}`));
      resolve({ stdout: out, stderr: err });
    });
  });
}

/** 跑 ffmpeg；失败抛异常（带 stderr 尾部）。 */
export function runFfmpeg(args, { timeoutMs = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr?.on('data', (d) => { if (err.length < 20000) err += String(d); });
    const timer = setTimeout(() => { try { p.kill(); } catch { /* ignore */ } reject(new Error('ffmpeg 超时')); }, timeoutMs);
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`ffmpeg exit=${code}: ${err.slice(-400)}`));
      resolve(true);
    });
  });
}

// ── ASMR：少人声 + 多触发音（掏耳型） ───────────────────────────────────────
// TRIGGER-ASMR（2026-10-27 16:2x，Nono："asmr的话先试试看做少人声多触发音掏耳类型的"）
//
// 参考 B 站/YouTube 掏耳 ASMR 的通用结构（不是某个具体视频）：
//   开场 1 句人声 → 洗耳/擦耳 → 停顿 → 掏耳/刮耳 → 停顿 → 敲击 → 收尾 1-2 句人声
//   人声总占比 ~10-15%，中间全是触发音。
//
// 为什么用 ffmpeg 合成而不是抓网上的 ASMR：真抓有版权问题；而"触发音"本质就是
// 噪声的频谱 + 包络 + 节奏，合成得出来，还能精确控制每段时长和停顿。
const ASMR_SCRIPTS = {
  小柚: [
    ['……哥。', '躺下吧。', '头给我。'],
    ['……嗯，就这样。', '别动。'],
    ['……好了。', '睡吧。', '我在。']
  ],
  桐子: [
    ['喂。', '过来。', '头给我。'],
    ['……别乱动。'],
    ['……行了。', '睡吧。']
  ],
  椿花: [
    ['……哥。', '躺下，闭眼睛。'],
    ['……嗯。', '我轻轻的。'],
    ['……睡吧。', '我守着。']
  ]
};

/** 从她的性格池里挑一段台本（同一天同一角色稳定：用日期做种子）。
 *  TRIGGER-ASMR 后每套只有 2~3 句引导词——人声只在开头和结尾，中间全是触发音。 */
export function pickAsmrScript(botName, now = Date.now()) {
  const pool = ASMR_SCRIPTS[String(botName || '').trim()];
  if (!pool || !pool.length) return null;
  const d = new Date(now);
  const seed = d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
  return pool[seed % pool.length];
}

/** 触发音段：类型 / 时长（秒）。数值按掏耳 ASMR 的听感调。
 *  wash  = 洗耳/擦耳：粉噪 200~3000Hz，缓起伏（湿巾摩擦）
 *  scrape= 掏耳/刮耳：白噪 800~6000Hz，3Hz 颗粒调制（耳勺刮擦）
 *  tap   = 敲击/轻拍：全频短包络（指尖点耳廓）
 *  pause = 真停顿（让耳朵"喘口气"，ASMR 里停顿和声音一样重要） */
const TRIGGER_SEGMENTS = [
  { kind: 'wash',   dur: 16 },
  { kind: 'pause',  dur: 1.2 },
  { kind: 'scrape', dur: 20 },
  { kind: 'pause',  dur: 1.2 },
  { kind: 'tap',    dur: 14 },
  { kind: 'wash',   dur: 10 }
];

/**
 * 生成触发音的音源定义 + filter 链。
 * 返回 { inputs: [...ffmpeg 输入参数], chains: [...filter], totalDur }
 * 每段单独一个 anoisesrc 源，最后 amix。
 */
export function buildTriggerLayers(segments = TRIGGER_SEGMENTS) {
  const inputs = [];
  const chains = [];
  const starts = [];      // 每段相对 0 的起始秒（由 makeAsmr 再整体加 trigStart）
  let t = 0;
  let idx = 0;
  for (const seg of segments) {
    if (seg.kind === 'pause') { t += Number(seg.dur) || 0; continue; }
    const dur = Math.max(0.5, Number(seg.dur) || 1);
    const startSec = t;
    t += dur;
    let src, chain;
    if (seg.kind === 'wash') {
      src = `anoisesrc=color=pink:duration=${dur}:amplitude=0.20:sample_rate=44100`;
      chain = `highpass=f=200,lowpass=f=3000,` +
              `volume='0.78+0.22*sin(2*PI*0.14*t)':eval=frame,` +
              `afade=t=in:st=0:d=0.8,afade=t=out:st=${(dur - 0.8).toFixed(2)}:d=0.8`;
    } else if (seg.kind === 'scrape') {
      src = `anoisesrc=color=white:duration=${dur}:amplitude=0.15:sample_rate=44100`;
      chain = `highpass=f=800,lowpass=f=6000,` +
              `volume='if(gt(sin(2*PI*3.2*t),0.15),0.95,0.22)':eval=frame,` +
              `afade=t=in:st=0:d=0.3,afade=t=out:st=${(dur - 0.8).toFixed(2)}:d=0.8`;
    } else {
      src = `anoisesrc=color=white:duration=${dur}:amplitude=0.11:sample_rate=44100`;
      chain = `highpass=f=120,lowpass=f=8000,` +
              `volume='if(lt(mod(t,1.7),0.08),1.0,0.05)':eval=frame,` +
              `afade=t=in:st=0:d=0.2,afade=t=out:st=${(dur - 0.6).toFixed(2)}:d=0.6`;
    }
    inputs.push('-f', 'lavfi', '-i', src);
    chains.push(chain);
    starts.push(startSec);
    idx += 1;
  }
  return { inputs, chains, starts, totalDur: t, count: idx };
}

// ── 产物：ASMR 音频（触发音型：少人声 + 多音效）────────────────────────────
/**
 * 生成一条**触发音 ASMR**：人声只做开场/收尾引导，中间是合成的洗耳/掏耳/敲击音。
 *
 * 结构（时间轴）：
 *   0s        人声开场（2~3 短句，约 8~12s）
 *   +0.8s     触发音开始（洗耳 16s → 停 1.2s → 掏耳 20s → 停 1.2s → 敲击 14s → 擦耳 10s）
 *   结尾      人声收尾（1~2 句）
 *
 * @returns {Promise<{ok:boolean, file?:string, title?:string, seconds?:number, error?:string}>}
 */
export async function makeAsmr({ botName, room, now = Date.now(), server = '', log = null, minutes = 3, program = 'ear_cleaning' }) {
  try {
    const stamp = new Date(now);
    const day = `${stamp.getFullYear()}-${String(stamp.getMonth() + 1).padStart(2, '0')}-${String(stamp.getDate()).padStart(2, '0')}`;
    const dir = workDir(room);
    fs.mkdirSync(dir, { recursive: true });
    const finalFile = path.join(dir, `${day}-asmr-${Math.floor(Math.random() * 900 + 100)}.wav`);

    // REAL-SAMPLE（2026-10-28，Nono："不要生成声音了 用参考声音来优化算了"）：
    // 不再合成。tools/asmr_sampler.py 把真实参考音频切成一颗颗「擦点」，
    // 用参考实测的节奏统计重排成长轨——音色/空间感是原声，不存在合成失真。
    // 旧的合成引擎 tools/asmr_engine.py 保留作后备（参考音频缺失时用）。
    const py = 'D:/Program Files/Python311/python.exe';
    const sampler = path.join(APP_ROOT, 'tools', 'asmr_sampler.py');
    const engine = fs.existsSync(sampler) ? sampler : path.join(APP_ROOT, 'tools', 'asmr_engine.py');
    if (!fs.existsSync(engine)) return { ok: false, error: `ASMR 引擎缺失：${engine}` };
    log?.(`[studio] ${botName} ASMR：${path.basename(engine)}（${program}, ${minutes} 分钟, 双耳）…`);
    const r = await runProcess(py, [
      engine, '--out', finalFile, '--program', program, '--minutes', String(minutes),
      '--seed', String(Math.floor(now / 86400000) % 100000)
    ], { timeoutMs: 900000 });
    let meta = {};
    try { meta = JSON.parse((r.stdout || '').trim().split(String.fromCharCode(10)).pop() || '{}'); } catch { meta = {}; }
    if (!meta.ok || !fs.existsSync(finalFile)) {
      return { ok: false, error: `ASMR 引擎失败：${(r.stderr || r.stdout || '').slice(-200)}` };
    }
    const seconds = Number(meta.seconds) || 0;
    const progName = ({
      ear_cleaning: '采耳', ear_deep: '采耳·深入', trigger_mix: '触发音',
      trigger_finger: '指腹磨麦', finger_hires: '指腹搓麦',
      ear_lick: '舔耳空腔', slow_scrape: '慢刮'
    })[program] || '采耳';
    const title = `ASMR·${progName}·${botName}`;
    appendIndex(room, { day, kind: 'asmr', title, file: path.basename(finalFile), seconds });
    return { ok: true, file: finalFile, title, seconds, meta };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e).slice(0, 300) };
  }
}

// ── 产物：带静止画面的短视频 ───────────────────────────────────────────────
/**
 * 生成一条"配图短视频"：一张封面图 + 一段语音 + 轻微推镜 + 淡入淡出。
 * 视频 = 单图 Ken-Burns（zoompan），音频 = TTS，时长对齐音频。
 */
export async function makeVideo({ botName, room, now = Date.now(), server = '', log = null, cover = null, audioFile = null }) {
  try {
    const img = cover || findCoverImage(room);
    if (!img) return { ok: false, error: '房间里没有可用作封面的图' };
    const dir = workDir(room);
    fs.mkdirSync(dir, { recursive: true });

    // VIDEO-REUSE-ASMR（2026-10-27 17:1x）：视频**直接复用已生成的 ASMR 音频**，
    // 不再单独合成一段短语音——TS 现在每套台本只有 2~3 句引导词（3 秒），
    // 单独合成会导致视频只有 2.58 秒（实测报错）。有传 audioFile 就用它；
    // 没传就找当天最新的一条 asmr wav；都没有才现场生成一条完整 ASMR。
    let wav = audioFile;
    if (!wav || !fs.existsSync(wav)) {
      const today = (() => { const d = new Date(now); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; })();
      const candidates = listWorks(room, 30).filter((w) => /\.wav$/i.test(w.file) && w.file.startsWith(today));
      if (candidates.length) wav = candidates[0].full;
    }
    if (!wav) {
      log?.(`[studio] ${botName} 视频：没有现成音频 → 先做一条 ASMR…`);
      const a = await makeAsmr({ botName, room, now, server, log });
      if (!a.ok) return a;
      wav = a.file;
    }
    const secs = await probeSeconds(wav);
    if (!secs || secs < 5) return { ok: false, error: `音频时长异常：${secs}s` };

    const stamp = new Date(now);
    const day = `${stamp.getFullYear()}-${String(stamp.getMonth() + 1).padStart(2, '0')}-${String(stamp.getDate()).padStart(2, '0')}`;
    const finalFile = path.join(dir, `${day}-video-${Math.floor(Math.random() * 900 + 100)}.mp4`);
    const frames = Math.ceil(secs * 25);
    log?.(`[studio] ${botName} 视频：封面 + ${secs.toFixed(1)}s 音频 → 合成…`);
    await runFfmpeg([
      '-y',
      '-loop', '1', '-i', img,
      '-i', wav,
      '-filter_complex',
      `[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,`
      + `zoompan=z='min(zoom+0.0008,1.06)':d=${frames}:s=1080x1920:fps=25,`
      + `format=yuv420p,fade=t=in:st=0:d=1,fade=t=out:st=${Math.max(0, secs - 1.2).toFixed(2)}:d=1.2[v]`,
      '-map', '[v]', '-map', '1:a',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-c:a', 'aac', '-b:a', '128k',
      '-shortest', '-movflags', '+faststart', finalFile
    ], { timeoutMs: 900000 });
    const title = `视频·ASMR·${botName}`;
    appendIndex(room, { day, kind: 'video', title, file: path.basename(finalFile), seconds: secs });
    return { ok: true, file: finalFile, title, seconds: secs };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e).slice(0, 300) };
  }
}

/** 读音频/视频时长（秒）。失败返回 0。 */
export function probeSeconds(file) {
  return new Promise((resolve) => {
    const p = spawn(ffmpegPath(), ['-i', file], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr?.on('data', (d) => { err += String(d); });
    p.on('exit', () => {
      const m = /Duration:\s*(\d+):(\d+):(\d+\.?\d*)/.exec(err);
      resolve(m ? (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) : 0);
    });
    p.on('error', () => resolve(0));
  });
}

/** 追加/重写作品目录（人可读，也给 roomDigest 注入用）。 */
export function appendIndex(room, { day, kind, title, file, seconds = 0 }) {
  try {
    const works = listWorks(room, 40);
    const lines = [
      '# 我的作品',
      '',
      '> 这些是我自己做的（真录的、真合成的）。聊天时可以提，别念文件名。',
      '',
      ...works.map((w) => {
        const d = new Date(w.at);
        const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        const isVideo = /\.(mp4|webm)$/i.test(w.file);
        return `- ${ds}｜${isVideo ? '视频' : '音频'}｜${w.file}${seconds ? `｜${Math.round(seconds)} 秒` : ''}`;
      })
    ];
    fs.mkdirSync(workDir(room), { recursive: true });
    fs.writeFileSync(indexPath(room), lines.join('\n') + '\n', 'utf8');
    return true;
  } catch (e) { console.warn('[studio] 作品索引写盘失败：', e?.message || e); return false; }
}

/** 给 roomDigest 用：她最近的作品（最多 3 条，一行一条）。 */
export function recentWorksForDigest(room, { max = 3, maxAgeDays = 14, now = Date.now() } = {}) {
  try {
    const works = listWorks(room, 20)
      .filter((w) => now - w.at < maxAgeDays * 86400000)
      .slice(0, max);
    if (!works.length) return '';
    return works.map((w) => {
      const d = new Date(w.at);
      const ds = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const isVideo = /\.(mp4|webm)$/i.test(w.file);
      return `${ds} ${isVideo ? '录了段视频' : '录了段音频'}`;
    }).join('；');
  } catch { return ''; }
}
