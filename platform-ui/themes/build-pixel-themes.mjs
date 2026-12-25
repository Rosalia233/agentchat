import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THEMES_DIR = path.dirname(fileURLToPath(import.meta.url));
const PIXEL_DIR = path.join(THEMES_DIR, 'pixel');
const ART_DIR = path.join(THEMES_DIR, 'art');
const MARKET_DIR = path.join(THEMES_DIR, 'market');

fs.mkdirSync(PIXEL_DIR, { recursive: true });
fs.mkdirSync(ART_DIR, { recursive: true });
fs.mkdirSync(MARKET_DIR, { recursive: true });

const SOURCE_WHALE_LIGHT = 'D:\\deepseek\\theme-pixel-enhanced\\冬日安睡-像素融合版\\雪融鲸帽-像素生活.json';
const SOURCE_WHALE_DARK = 'D:\\deepseek\\theme-pixel-enhanced\\冬日安睡-像素融合版\\蓝鲸夜航-像素生活.json';

function extractCssVarDataUri(css, varName) {
  const re = new RegExp(`${varName}\\s*:\\s*url\\(["']?(data:image\\/[^)"'\\s]+)["']?\\)`, 'i');
  const m = String(css || '').match(re);
  return m ? m[1] : '';
}

function readLegacyWhaleAssets() {
  let lightWall = '', lightChar = '', darkWall = '', darkChar = '';
  try {
    const j1 = JSON.parse(fs.readFileSync(SOURCE_WHALE_LIGHT, 'utf8'));
    lightWall = extractCssVarDataUri(j1.css, '--sleep-wall') || extractCssVarDataUri(j1.css, '--snow-full');
    lightChar = extractCssVarDataUri(j1.css, '--px-character') || extractCssVarDataUri(j1.css, '--snow-face');
  } catch (e) {
    console.warn('Warning: could not read light whale source:', e.message);
  }
  try {
    const j2 = JSON.parse(fs.readFileSync(SOURCE_WHALE_DARK, 'utf8'));
    darkWall = extractCssVarDataUri(j2.css, '--sleep-wall') || lightWall;
    darkChar = extractCssVarDataUri(j2.css, '--px-character') || lightChar;
  } catch (e) {
    console.warn('Warning: could not read dark whale source:', e.message);
  }
  return { lightWall, lightChar, darkWall, darkChar };
}

function makeFrameSvg({ outer, mid, inner, dot, star }) {
  // 48x48 crisp 9-slice SVG (slices at 16px) with scalloped edge & pixel corner rosettes
  const corner = (x, y) => `
    <rect x="${x}" y="${y}" width="16" height="16" fill="${inner}"/>
    <rect x="${x}" y="${y}" width="16" height="2" fill="${outer}"/>
    <rect x="${x}" y="${y + 14}" width="16" height="2" fill="${mid}"/>
    <rect x="${x}" y="${y}" width="2" height="16" fill="${outer}"/>
    <rect x="${x + 14}" y="${y}" width="2" height="16" fill="${mid}"/>
    <rect x="${x + 4}" y="${y + 4}" width="8" height="8" fill="${mid}" fill-opacity="0.24"/>
    <rect x="${x + 6}" y="${y + 4}" width="4" height="2" fill="${dot}"/>
    <rect x="${x + 6}" y="${y + 10}" width="4" height="2" fill="${dot}"/>
    <rect x="${x + 4}" y="${y + 6}" width="2" height="4" fill="${dot}"/>
    <rect x="${x + 10}" y="${y + 6}" width="2" height="4" fill="${dot}"/>
    <rect x="${x + 7}" y="${y + 7}" width="2" height="2" fill="${star}"/>
  `;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" shape-rendering="crispEdges">
    <rect width="48" height="48" fill="${inner}"/>
    <!-- top & bottom stitched border -->
    <rect x="16" y="0" width="16" height="2" fill="${outer}"/>
    <rect x="16" y="4" width="4" height="2" fill="${mid}"/><rect x="24" y="4" width="4" height="2" fill="${mid}"/>
    <rect x="20" y="7" width="2" height="2" fill="${star}"/><rect x="28" y="7" width="2" height="2" fill="${dot}"/>
    <rect x="16" y="46" width="16" height="2" fill="${outer}"/>
    <rect x="16" y="42" width="4" height="2" fill="${mid}"/><rect x="24" y="42" width="4" height="2" fill="${mid}"/>
    <rect x="20" y="39" width="2" height="2" fill="${star}"/><rect x="28" y="39" width="2" height="2" fill="${dot}"/>
    <!-- left & right stitched border -->
    <rect x="0" y="16" width="2" height="16" fill="${outer}"/>
    <rect x="4" y="16" width="2" height="4" fill="${mid}"/><rect x="4" y="24" width="2" height="4" fill="${mid}"/>
    <rect x="7" y="20" width="2" height="2" fill="${star}"/><rect x="7" y="28" width="2" height="2" fill="${dot}"/>
    <rect x="46" y="16" width="2" height="16" fill="${outer}"/>
    <rect x="42" y="16" width="2" height="4" fill="${mid}"/><rect x="42" y="24" width="2" height="4" fill="${mid}"/>
    <rect x="39" y="20" width="2" height="2" fill="${star}"/><rect x="39" y="28" width="2" height="2" fill="${dot}"/>
    ${corner(0, 0)}
    ${corner(32, 0)}
    ${corner(0, 32)}
    ${corner(32, 32)}
  </svg>`;
}

function makeTrimSvg({ line, bow, bowHi, pearl, star }) {
  // 96x22 pixel lace trim with miniature ribbon bows, hanging pearl drops & gold stars
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 22" shape-rendering="crispEdges">
    <rect x="0" y="4" width="96" height="2" fill="${line}" fill-opacity="0.45"/>
    <rect x="0" y="6" width="96" height="1" fill="${pearl}" fill-opacity="0.7"/>
    <!-- Left bow + hanging pearl charm -->
    <rect x="12" y="2" width="4" height="4" fill="${bow}"/>
    <rect x="20" y="2" width="4" height="4" fill="${bow}"/>
    <rect x="16" y="3" width="4" height="4" fill="${bowHi}"/>
    <rect x="14" y="6" width="2" height="4" fill="${bow}"/>
    <rect x="20" y="6" width="2" height="4" fill="${bow}"/>
    <rect x="17" y="9" width="2" height="2" fill="${line}"/>
    <rect x="16" y="11" width="4" height="4" fill="${pearl}"/>
    <rect x="17" y="12" width="2" height="2" fill="#ffffff" fill-opacity="0.85"/>
    <!-- Center sparkle star -->
    <rect x="46" y="7" width="2" height="6" fill="${star}"/>
    <rect x="44" y="9" width="6" height="2" fill="${star}"/>
    <rect x="46" y="9" width="2" height="2" fill="#ffffff"/>
    <!-- Right mini bow + bead -->
    <rect x="68" y="2" width="4" height="4" fill="${bow}"/>
    <rect x="76" y="2" width="4" height="4" fill="${bow}"/>
    <rect x="72" y="3" width="4" height="4" fill="${bowHi}"/>
    <rect x="73" y="9" width="2" height="2" fill="${line}"/>
    <rect x="72" y="11" width="4" height="4" fill="${pearl}"/>
    <rect x="73" y="12" width="2" height="2" fill="#ffffff" fill-opacity="0.85"/>
  </svg>`;
}

function makePatternSvg({ speck, star, opacity = 0.28 }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 180" shape-rendering="crispEdges">
    <g fill-opacity="${opacity}">
      <rect x="26" y="24" width="2" height="6" fill="${star}"/><rect x="24" y="26" width="6" height="2" fill="${star}"/>
      <rect x="116" y="42" width="2" height="2" fill="${speck}"/>
      <rect x="184" y="28" width="2" height="6" fill="${speck}"/><rect x="182" y="30" width="6" height="2" fill="${speck}"/>
      <rect x="64" y="94" width="2" height="2" fill="${star}"/>
      <rect x="148" y="110" width="2" height="6" fill="${star}"/><rect x="146" y="112" width="6" height="2" fill="${star}"/>
      <rect x="40" y="148" width="2" height="2" fill="${speck}"/>
      <rect x="196" y="152" width="2" height="2" fill="${speck}"/>
    </g>
  </svg>`;
}

function makePetSvg(themeId) {
  if (themeId === 'sakura-cat') {
    // Sleeping curled sakura pixel kitty
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 26" shape-rendering="crispEdges">
      <rect x="8" y="8" width="4" height="4" fill="#e984a8"/><rect x="20" y="8" width="4" height="4" fill="#e984a8"/>
      <rect x="9" y="9" width="2" height="2" fill="#ffd9e6"/><rect x="21" y="9" width="2" height="2" fill="#ffd9e6"/>
      <rect x="8" y="12" width="18" height="10" fill="#fff7fa"/>
      <rect x="6" y="14" width="22" height="7" fill="#ffd9e6"/>
      <rect x="8" y="13" width="18" height="8" fill="#fffafc"/>
      <rect x="10" y="16" width="3" height="1" fill="#704056"/><rect x="17" y="16" width="3" height="1" fill="#704056"/>
      <rect x="14" y="18" width="2" height="1" fill="#f080a4"/>
      <rect x="26" y="17" width="6" height="3" fill="#e984a8"/><rect x="30" y="15" width="3" height="3" fill="#ffd9e6"/>
    </svg>`;
  }
  if (themeId === 'matcha-study') {
    // Cozy cream kitten with tiny green leaf sprout on head
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 26" shape-rendering="crispEdges">
      <rect x="15" y="3" width="2" height="5" fill="#4aa078"/><rect x="17" y="2" width="5" height="3" fill="#63be92"/>
      <rect x="8" y="8" width="4" height="4" fill="#e5d7be"/><rect x="20" y="8" width="4" height="4" fill="#e5d7be"/>
      <rect x="7" y="12" width="20" height="10" fill="#fffaf0"/>
      <rect x="10" y="16" width="3" height="1" fill="#465e50"/><rect x="17" y="16" width="3" height="1" fill="#465e50"/>
      <rect x="14" y="18" width="2" height="1" fill="#d99482"/>
      <rect x="27" y="17" width="5" height="3" fill="#e5d7be"/>
    </svg>`;
  }
  if (themeId === 'amber-cafe') {
    // Sleepy little amber owl / cafe cat with warm scarf
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 26" shape-rendering="crispEdges">
      <rect x="9" y="6" width="4" height="4" fill="#b96d3b"/><rect x="21" y="6" width="4" height="4" fill="#b96d3b"/>
      <rect x="9" y="9" width="16" height="13" fill="#d48952"/>
      <rect x="11" y="12" width="12" height="8" fill="#f5d5b5"/>
      <rect x="12" y="14" width="3" height="2" fill="#3a2315"/><rect x="19" y="14" width="3" height="2" fill="#3a2315"/>
      <rect x="16" y="16" width="2" height="2" fill="#e59c38"/>
      <rect x="8" y="20" width="18" height="3" fill="#8b3b2e"/>
    </svg>`;
  }
  // Winter whale & Night whale: tiny pixel whale puffing water droplet
  const body = themeId === 'night-whale' ? '#70b7ff' : '#7ea8e8';
  const belly = themeId === 'night-whale' ? '#d4ebff' : '#eef5ff';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 26" shape-rendering="crispEdges">
    <rect x="14" y="3" width="2" height="3" fill="#9bd2ff"/>
    <rect x="11" y="2" width="2" height="2" fill="#cfeaff"/><rect x="17" y="2" width="2" height="2" fill="#cfeaff"/>
    <rect x="6" y="8" width="18" height="11" fill="${body}"/>
    <rect x="4" y="11" width="22" height="7" fill="${body}"/>
    <rect x="6" y="16" width="18" height="4" fill="${belly}"/>
    <rect x="26" y="13" width="4" height="3" fill="${body}"/>
    <rect x="29" y="10" width="3" height="3" fill="${body}"/><rect x="29" y="16" width="3" height="3" fill="${body}"/>
    <rect x="9" y="13" width="2" height="2" fill="#1e2a4a"/>
    <rect x="11" y="15" width="3" height="1" fill="#f39bb5"/>
  </svg>`;
}

function makeStageSvg(themeId) {
  // Compact 152x58 pixel-art sidebar vignette: steaming mug/teapot on left + cozy mascot/treats on right
  if (themeId === 'sakura-cat') {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 152 58" shape-rendering="crispEdges">
      <!-- Steam wisps -->
      <rect x="22" y="6" width="2" height="4" fill="#f4b6cb"/><rect x="28" y="4" width="2" height="6" fill="#f4b6cb"/>
      <!-- Strawberry milk teacup -->
      <rect x="14" y="24" width="22" height="16" fill="#fffdfd"/><rect x="14" y="24" width="22" height="3" fill="#d9698f"/>
      <rect x="16" y="27" width="18" height="11" fill="#ffd9e7"/>
      <rect x="36" y="27" width="5" height="9" fill="#d9698f"/><rect x="36" y="29" width="3" height="5" fill="#fffdfd"/>
      <rect x="10" y="42" width="30" height="3" fill="#e9b4c8"/>
      <!-- Tiny macaron plate -->
      <rect x="54" y="34" width="14" height="4" fill="#f6a7c1"/><rect x="54" y="38" width="14" height="2" fill="#fff0f5"/><rect x="54" y="40" width="14" height="3" fill="#f6a7c1"/>
      <rect x="50" y="43" width="22" height="2" fill="#d8a2b9"/>
      <!-- Pixel Chibi Xiaoyou Cat Ears Mascot -->
      <rect x="102" y="10" width="6" height="6" fill="#f29ebb"/><rect x="122" y="10" width="6" height="6" fill="#f29ebb"/>
      <rect x="104" y="12" width="2" height="4" fill="#ffeaf2"/><rect x="124" y="12" width="2" height="4" fill="#ffeaf2"/>
      <rect x="100" y="14" width="30" height="18" fill="#f6a9c4"/>
      <rect x="104" y="20" width="22" height="12" fill="#fff2ec"/>
      <rect x="108" y="24" width="3" height="3" fill="#d94f7a"/><rect x="119" y="24" width="3" height="3" fill="#4e94ea"/>
      <rect x="106" y="28" width="3" height="2" fill="#f9a7b8"/><rect x="121" y="28" width="3" height="2" fill="#f9a7b8"/>
      <rect x="102" y="32" width="26" height="14" fill="#fffdf8"/><rect x="102" y="44" width="26" height="4" fill="#525a6e"/>
      <rect x="14" y="50" width="124" height="2" fill="#e7bdd0" fill-opacity="0.5"/>
    </svg>`;
  }
  if (themeId === 'matcha-study') {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 152 58" shape-rendering="crispEdges">
      <rect x="20" y="8" width="2" height="5" fill="#9bcbb3"/><rect x="26" y="6" width="2" height="6" fill="#9bcbb3"/>
      <!-- Ceramic matcha mug & wooden saucer -->
      <rect x="12" y="24" width="22" height="16" fill="#fffdf8"/><rect x="12" y="24" width="22" height="3" fill="#3f9b7d"/>
      <rect x="14" y="27" width="18" height="10" fill="#bce3cb"/>
      <rect x="34" y="27" width="5" height="9" fill="#3f9b7d"/><rect x="34" y="29" width="3" height="5" fill="#fffdf8"/>
      <rect x="8" y="42" width="30" height="3" fill="#c9ae8c"/>
      <!-- Open notebook & pen -->
      <rect x="52" y="32" width="24" height="12" fill="#fffdf6"/><rect x="63" y="32" width="2" height="12" fill="#b7cbbd"/>
      <rect x="55" y="35" width="6" height="2" fill="#89aa97"/><rect x="67" y="35" width="6" height="2" fill="#89aa97"/>
      <!-- Little potted sprout + curled cream kitten -->
      <rect x="106" y="22" width="10" height="14" fill="#c88d65"/><rect x="104" y="20" width="14" height="4" fill="#b47b56"/>
      <rect x="110" y="10" width="2" height="10" fill="#3f9b7d"/><rect x="104" y="10" width="6" height="4" fill="#6bc499"/><rect x="112" y="12" width="6" height="4" fill="#6bc499"/>
      <rect x="122" y="28" width="18" height="12" fill="#fff7e6"/><rect x="122" y="24" width="4" height="4" fill="#e5cfa8"/><rect x="134" y="24" width="4" height="4" fill="#e5cfa8"/>
      <rect x="126" y="32" width="2" height="2" fill="#465e50"/><rect x="133" y="32" width="2" height="2" fill="#465e50"/>
      <rect x="12" y="49" width="128" height="2" fill="#a8cbb8" fill-opacity="0.5"/>
    </svg>`;
  }
  if (themeId === 'amber-cafe') {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 152 58" shape-rendering="crispEdges">
      <rect x="22" y="7" width="2" height="5" fill="#e59e62"/><rect x="28" y="5" width="2" height="6" fill="#e59e62"/>
      <!-- Espresso mug -->
      <rect x="14" y="23" width="22" height="16" fill="#d98c4a"/><rect x="16" y="25" width="18" height="4" fill="#f7dfc2"/>
      <rect x="36" y="26" width="5" height="9" fill="#b36d35"/><rect x="10" y="41" width="30" height="3" fill="#6b4b38"/>
      <!-- Glowing brass desk lamp -->
      <rect x="64" y="12" width="16" height="10" fill="#f4b767"/><rect x="66" y="14" width="12" height="6" fill="#ffe9ba"/>
      <rect x="71" y="22" width="2" height="18" fill="#a67a52"/><rect x="64" y="40" width="16" height="3" fill="#8b623f"/>
      <!-- Stacked books & cozy sleepy calico -->
      <rect x="102" y="36" width="24" height="5" fill="#7c4738"/><rect x="105" y="31" width="20" height="5" fill="#3a4c6b"/>
      <rect x="116" y="19" width="18" height="12" fill="#f4dcc1"/><rect x="116" y="15" width="4" height="4" fill="#d88246"/><rect x="128" y="15" width="4" height="4" fill="#4a3832"/>
      <rect x="120" y="24" width="3" height="1" fill="#3b2618"/><rect x="127" y="24" width="3" height="1" fill="#3b2618"/>
      <rect x="12" y="49" width="128" height="2" fill="#8a6242" fill-opacity="0.45"/>
    </svg>`;
  }
  return '';
}

const legacy = readLegacyWhaleAssets();

const THEME_DEFS = [
  {
    id: 'winter-whale',
    marketFilename: '雪绒鲸帽-精修扩展版.json',
    name: '雪绒鲸帽 · 冬日茶会',
    mode: 'light',
    accent: '#46569b',
    tag: '浅色 · 原画扩展',
    note: '保留雪绒鲸帽冬日安睡卧室与小鲸鱼茶会像素花边，融合 Airy 极简单行操作栏、连续气泡聚合与自适应 SVG 图标。',
    tagline: '冬日茶会 · 慢慢聊',
    palette: {
      sidebarBg: 'rgba(239, 240, 251, 0.90)',
      canvasBg: '#f5f6fc',
      profileBg: '#e8ebfa',
      profileEnd: '#fff8fc',
      scallop: '#f4f6fd',
      border: '#cdd6ee',
      bubbleIn: 'rgba(255, 255, 255, 0.90)',
      bubbleOut: 'linear-gradient(145deg, #5768b3, #46569b)',
      frame: { outer: '#6d83c6', mid: '#a5b7e5', inner: '#f3f5fc', dot: '#869ce0', star: '#e8b954' },
      trim: { line: '#8ea2d8', bow: '#758fd0', bowHi: '#b4c5f2', pearl: '#fffdf7', star: '#e8b954' },
      pattern: { speck: '#9eb2e2', star: '#e8b954', opacity: 0.34 },
    },
    wallDataUri: legacy.lightWall,
    stageDataUri: legacy.lightChar,
    wallRel: '/themes/art/winter-whale-wall.png',
  },
  {
    id: 'night-whale',
    marketFilename: '蓝鲸夜航-精修扩展版.json',
    name: '蓝鲸夜航 · 深海星夜',
    mode: 'dark',
    accent: '#59a6ff',
    tag: '深色 · 原画扩展',
    note: '静谧深海蓝鲸安睡夜晚，搭配暖金像素星点、深海霓蓝气泡与低干扰护眼层次。',
    tagline: '蓝鲸夜航 · 静静陪着你',
    palette: {
      sidebarBg: 'rgba(15, 22, 36, 0.92)',
      canvasBg: '#0d1422',
      profileBg: '#121d33',
      profileEnd: '#0f1829',
      scallop: '#111a2d',
      border: '#243554',
      bubbleIn: 'rgba(22, 32, 50, 0.88)',
      bubbleOut: 'linear-gradient(145deg, #2d558a, #21406b)',
      frame: { outer: '#4b73b5', mid: '#2f4e84', inner: '#111a2d', dot: '#74a8f2', star: '#f0c56e' },
      trim: { line: '#4d73b2', bow: '#5984cc', bowHi: '#90b9f7', pearl: '#e7f1ff', star: '#f0c56e' },
      pattern: { speck: '#7ca7ea', star: '#f0c56e', opacity: 0.30 },
    },
    wallDataUri: legacy.darkWall,
    stageDataUri: legacy.darkChar,
    wallRel: '/themes/art/night-whale-wall.png',
  },
  {
    id: 'sakura-cat',
    marketFilename: '樱茶猫窝-小柚像素茶会.json',
    name: '樱茶猫窝 · 小柚茶会',
    mode: 'light',
    accent: '#d9698f',
    tag: '浅色 · 小柚同款',
    note: '以小柚为灵感的浅樱暖茶像素茶会主题：草莓牛奶像素茶席、猫爪花边与右下角樱花安睡卧室。',
    tagline: '樱茶猫窝 · 等你回来',
    palette: {
      sidebarBg: 'rgba(253, 244, 248, 0.90)',
      canvasBg: '#fdf6f9',
      profileBg: '#fbeaf1',
      profileEnd: '#fffafd',
      scallop: '#fdf5f9',
      border: '#efc8d7',
      bubbleIn: 'rgba(255, 255, 255, 0.90)',
      bubbleOut: 'linear-gradient(145deg, #e57da0, #d9698f)',
      frame: { outer: '#d67e9d', mid: '#f2b8cd', inner: '#fef6f9', dot: '#e993b2', star: '#f2c36b' },
      trim: { line: '#e398b3', bow: '#d9698f', bowHi: '#f8c3d6', pearl: '#fffafd', star: '#f2c36b' },
      pattern: { speck: '#ebb4c8', star: '#f2c36b', opacity: 0.36 },
    },
    wallArtSrc: path.join(ART_DIR, 'sakura-teatime-corner.jpg'),
    wallRel: '/themes/art/sakura-teatime-corner.jpg',
  },
  {
    id: 'matcha-study',
    marketFilename: '抹茶书房-午后晴窗.json',
    name: '抹茶书房 · 午后晴窗',
    mode: 'light',
    accent: '#3f9b7d',
    tag: '浅色 · 清新书桌',
    note: '午后蕾丝窗帘与热抹茶配像素芽猫，浅青瓷像素边框搭配清新护眼书房角落插画。',
    tagline: '抹茶书房 · 午后慢慢聊',
    palette: {
      sidebarBg: 'rgba(241, 248, 244, 0.90)',
      canvasBg: '#f3f8f5',
      profileBg: '#e4f2ea',
      profileEnd: '#fafdfb',
      scallop: '#f2f8f4',
      border: '#bfe0cd',
      bubbleIn: 'rgba(255, 255, 255, 0.90)',
      bubbleOut: 'linear-gradient(145deg, #4cb08f, #3f9b7d)',
      frame: { outer: '#5aa987', mid: '#a8dac2', inner: '#f4faf6', dot: '#73be9e', star: '#e8b954' },
      trim: { line: '#74bc9d', bow: '#4a9e7b', bowHi: '#9ad8bc', pearl: '#fffdf7', star: '#e8b954' },
      pattern: { speck: '#9cd2b9', star: '#e8b954', opacity: 0.34 },
    },
    wallArtSrc: path.join(ART_DIR, 'matcha-study-corner.jpg'),
    wallRel: '/themes/art/matcha-study-corner.jpg',
  },
  {
    id: 'amber-cafe',
    marketFilename: '暖灯夜读-深夜咖啡.json',
    name: '暖灯夜读 · 深夜咖啡',
    mode: 'dark',
    accent: '#e0803a',
    tag: '深色 · 暖夜咖啡',
    note: '深夜黄铜台灯与雨夜咖啡馆角落，配可可像素边框与暖琥珀气泡，柔和护眼。',
    tagline: '深夜咖啡 · 暖灯微亮',
    palette: {
      sidebarBg: 'rgba(22, 19, 19, 0.92)',
      canvasBg: '#141214',
      profileBg: '#211b19',
      profileEnd: '#191516',
      scallop: '#171415',
      border: '#3c2e28',
      bubbleIn: 'rgba(30, 26, 26, 0.90)',
      bubbleOut: 'linear-gradient(145deg, #a65c29, #7d431d)',
      frame: { outer: '#a8693d', mid: '#63412b', inner: '#171415', dot: '#d98a4e', star: '#f4c675' },
      trim: { line: '#9c6239', bow: '#c97a40', bowHi: '#f0b17c', pearl: '#ffe8d0', star: '#f4c675' },
      pattern: { speck: '#b97b4c', star: '#f4c675', opacity: 0.28 },
    },
    wallArtSrc: path.join(ART_DIR, 'amber-cafe-corner.jpg'),
    wallRel: '/themes/art/amber-cafe-corner.jpg',
  },
];

function dataUriFromFile(filePath, mime) {
  if (!filePath || !fs.existsSync(filePath)) return '';
  const buf = fs.readFileSync(filePath);
  return `data:${mime};base64,${buf.toString('base64')}`;
}

function writeDataUriToFile(dataUri, outFile) {
  const m = String(dataUri || '').match(/^data:([^;]+);base64,(.+)$/);
  if (!m) return false;
  fs.writeFileSync(outFile, Buffer.from(m[2], 'base64'));
  return true;
}

const registry = [];

for (const def of THEME_DEFS) {
  const frameSvg = makeFrameSvg(def.palette.frame);
  const trimSvg = makeTrimSvg(def.palette.trim);
  const patSvg = makePatternSvg(def.palette.pattern);
  const petSvg = makePetSvg(def.id);
  const stageSvg = makeStageSvg(def.id);

  const frameFile = path.join(PIXEL_DIR, `frame-${def.id}.svg`);
  const trimFile = path.join(PIXEL_DIR, `trim-${def.id}.svg`);
  const patFile = path.join(PIXEL_DIR, `pattern-${def.id}.svg`);
  const petFile = path.join(PIXEL_DIR, `pet-${def.id}.svg`);
  fs.writeFileSync(frameFile, frameSvg, 'utf8');
  fs.writeFileSync(trimFile, trimSvg, 'utf8');
  fs.writeFileSync(patFile, patSvg, 'utf8');
  fs.writeFileSync(petFile, petSvg, 'utf8');

  let stageRel = `/themes/pixel/stage-${def.id}.svg`;
  let stageUri = '';
  if (stageSvg) {
    const stageFile = path.join(PIXEL_DIR, `stage-${def.id}.svg`);
    fs.writeFileSync(stageFile, stageSvg, 'utf8');
    stageUri = 'data:image/svg+xml;base64,' + Buffer.from(stageSvg, 'utf8').toString('base64');
  } else if (def.stageDataUri) {
    const ext = def.stageDataUri.includes('image/png') ? 'png' : 'webp';
    stageRel = `/themes/art/stage-${def.id}.${ext}`;
    writeDataUriToFile(def.stageDataUri, path.join(ART_DIR, `stage-${def.id}.${ext}`));
    stageUri = def.stageDataUri;
  }

  let wallRel = def.wallRel;
  let wallUri = '';
  if (def.wallDataUri) {
    const ext = def.wallDataUri.includes('image/png') ? 'png' : (def.wallDataUri.includes('image/webp') ? 'webp' : 'jpg');
    wallRel = `/themes/art/wall-${def.id}.${ext}`;
    writeDataUriToFile(def.wallDataUri, path.join(ART_DIR, `wall-${def.id}.${ext}`));
    wallUri = def.wallDataUri;
  } else if (def.wallArtSrc && fs.existsSync(def.wallArtSrc)) {
    wallUri = dataUriFromFile(def.wallArtSrc, 'image/jpeg');
  }

  registry.push({
    id: def.id,
    name: def.name,
    mode: def.mode,
    accent: def.accent,
    tag: def.tag,
    tagline: def.tagline,
    palette: def.palette,
    assets: {
      frame: `/themes/pixel/frame-${def.id}.svg`,
      trim: `/themes/pixel/trim-${def.id}.svg`,
      pattern: `/themes/pixel/pattern-${def.id}.svg`,
      pet: `/themes/pixel/pet-${def.id}.svg`,
      stage: stageRel,
      wall: wallRel,
    },
  });

  // Standalone Market JSON theme export
  const svgUri = (s) => 'data:image/svg+xml;base64,' + Buffer.from(s, 'utf8').toString('base64');
  const sel = def.mode === 'dark' ? ':root[data-theme="dark"]' : ':root[data-theme="light"]';
  const marketCss = [
    `${sel}{--accent:${def.accent};--px-frame:url("${svgUri(frameSvg)}");--px-trim:url("${svgUri(trimSvg)}");--px-pattern:url("${svgUri(patSvg)}");--px-pet:url("${svgUri(petSvg)}");--px-stage:url("${stageUri}");--px-wall:url("${wallUri}");--px-sidebar-bg:${def.palette.sidebarBg};--px-canvas-bg:${def.palette.canvasBg};--px-profile-bg:${def.palette.profileBg};--px-profile-end:${def.palette.profileEnd};--px-scallop:${def.palette.scallop};--px-border:${def.palette.border};--px-bubble-in:${def.palette.bubbleIn};--px-bubble-out:${def.palette.bubbleOut};}`,
    `${sel} .sidebar{background-color:var(--px-sidebar-bg);background-image:var(--px-pattern);background-size:220px 180px;border-right:2px solid var(--px-border);backdrop-filter:none;-webkit-backdrop-filter:none;}`,
    `${sel} .profile{position:relative;padding:16px 14px 86px;background-color:var(--px-profile-bg);background-image:radial-gradient(circle at 11px 100%,var(--px-scallop) 10px,transparent 11px),linear-gradient(135deg,var(--px-profile-bg),var(--px-profile-end));background-size:22px 13px,auto;background-repeat:repeat-x,no-repeat;background-position:bottom,center;border-bottom:1px solid var(--px-border);}`,
    `${sel} .profile::before{content:"${def.tagline}";position:absolute;left:16px;bottom:18px;font-size:11.5px;color:var(--accent);font-weight:600;pointer-events:none;}`,
    `${sel} .profile::after{content:"";position:absolute;right:14px;bottom:14px;width:136px;height:56px;background:var(--px-stage) right center/contain no-repeat;will-change:transform;transform:translateZ(0);pointer-events:none;}`,
    `${sel} .conversation{background:var(--px-canvas-bg);border:10px solid transparent;border-image:var(--px-frame) 16/10px/0 round;}`,
    `${sel} .chat-header{padding-right:58px;padding-bottom:20px;border-bottom:0;background-image:var(--px-trim);background-position:left bottom;background-size:96px 20px;background-repeat:repeat-x;backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);}`,
    `${sel} .chat-header::after{content:"";position:absolute;right:12px;bottom:12px;width:36px;height:26px;background:var(--px-pet) center/contain no-repeat;pointer-events:none;}`,
    `${sel}:not(.has-wallpaper) .messages{position:relative;isolation:isolate;background-color:var(--px-canvas-bg);background-image:var(--px-pattern);background-size:220px 180px;overscroll-behavior:contain;}`,
    `${sel}:not(.has-wallpaper) .messages::before{content:"";position:fixed;right:18px;bottom:108px;width:min(54vw,660px);aspect-ratio:3/2;pointer-events:none;z-index:-1;background:var(--px-wall) right bottom/cover no-repeat;opacity:.82;transform:translateZ(0);will-change:transform;-webkit-mask-image:linear-gradient(to right,transparent 0%,#000 38%),linear-gradient(to bottom,transparent 0%,#000 42%);-webkit-mask-composite:source-in;mask-image:linear-gradient(to right,transparent 0%,#000 38%),linear-gradient(to bottom,transparent 0%,#000 42%);mask-composite:intersect;}`,
    `${sel} #chat{transition:opacity .14s cubic-bezier(.22,1,.36,1),transform .16s cubic-bezier(.22,1,.36,1);}`,
    `${sel} #chat.chat-switching{opacity:.48;transform:translate3d(0,5px,0);}`,
    `${sel} .conversation-item,${sel} .reaction-chip,${sel} .reaction-add,${sel} .space-like{transition-property:transform,opacity,background-color,border-color,color;}`,
    `${sel} .composer-area{padding-top:24px;border-top:0;background-image:var(--px-trim);background-position:left top;background-size:96px 20px;background-repeat:repeat-x;}`,
    `${sel} .bubble{background:var(--px-bubble-in);backdrop-filter:none;-webkit-backdrop-filter:none;}`,
    `${sel} .mine .bubble{background:var(--px-bubble-out);color:#fff;}`,
  ].join('\n');

  const marketObj = {
    name: def.name,
    mode: def.mode,
    accent: def.accent,
    note: def.note,
    vars: {
      '--accent': def.accent,
      '--line': def.palette.border,
    },
    css: marketCss,
  };
  const outMarket = path.join(MARKET_DIR, def.marketFilename);
  fs.writeFileSync(outMarket, JSON.stringify(marketObj), 'utf8');
  console.log(`Built ${def.marketFilename} (${(fs.statSync(outMarket).size / 1024).toFixed(1)} KB)`);
}

const outReg = path.join(THEMES_DIR, 'pixel-themes.json');
fs.writeFileSync(outReg, JSON.stringify(registry, null, 2), 'utf8');
console.log(`Saved registry -> ${outReg} (${registry.length} themes)`);
