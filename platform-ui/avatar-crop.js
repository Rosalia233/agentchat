// Keep the source upload intact; save the selected square as a separate PNG.
async function uploadAvatar(file) {
  const source = URL.createObjectURL(file);
  const image = new Image(); image.src = source;
  try { await image.decode(); } catch { URL.revokeObjectURL(source); throw new Error('图片无法读取'); }
  const dialog = document.createElement('dialog'); dialog.className = 'avatar-crop-dialog';
  dialog.innerHTML = '<h2>裁切头像</h2><p>拖动图片调整位置，滑动缩放。原图会完整保留。</p><canvas width="320" height="320" style="width:100%;max-width:320px;touch-action:none;border:1px solid #789bea;cursor:grab"></canvas><label>缩放<input type="range" min="1" max="5" value="1" step="0.01"></label><div class="confirm-actions"><button type="button" data-cancel>取消</button><button type="button" class="primary" data-save>使用此区域</button></div>';
  document.body.append(dialog); dialog.showModal();
  const canvas = dialog.querySelector('canvas'), ctx = canvas.getContext('2d'), zoom = dialog.querySelector('input');
  const base = 320 / Math.min(image.naturalWidth, image.naturalHeight);
  let x = (320 - image.naturalWidth * base) / 2, y = (320 - image.naturalHeight * base) / 2, scale = base, drag;
  function draw() {
    x = Math.min(0, Math.max(320 - image.naturalWidth * scale, x));
    y = Math.min(0, Math.max(320 - image.naturalHeight * scale, y));
    ctx.clearRect(0, 0, 320, 320); ctx.drawImage(image, x, y, image.naturalWidth * scale, image.naturalHeight * scale);
  }
  draw();
  zoom.oninput = () => { const next = base * Number(zoom.value), ratio = next / scale; x = 160 - (160 - x) * ratio; y = 160 - (160 - y) * ratio; scale = next; draw(); };
  canvas.onpointerdown = e => { drag = { x: e.clientX, y: e.clientY }; canvas.setPointerCapture(e.pointerId); };
  canvas.onpointermove = e => { if (!drag) return; const ratio = 320 / canvas.getBoundingClientRect().width; x += (e.clientX - drag.x) * ratio; y += (e.clientY - drag.y) * ratio; drag = { x:e.clientX, y:e.clientY }; draw(); };
  canvas.onpointerup = canvas.onpointercancel = () => { drag = null; };
  try {
    const accepted = await new Promise(resolve => {
      dialog.querySelector('[data-save]').onclick = () => resolve(true);
      dialog.querySelector('[data-cancel]').onclick = () => resolve(false);
      dialog.oncancel = e => { e.preventDefault(); resolve(false); };
    });
    if (!accepted) return null;
    const size = Math.max(1, Math.floor(320 / scale));
    const output = document.createElement('canvas'); output.width = output.height = size;
    output.getContext('2d').drawImage(image, -x / scale, -y / scale, size, size, 0, 0, size, size);
    const blob = await new Promise(resolve => output.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('裁切失败');
    show('status', '正在保存头像…');
    const cropped = await uploadFile(new File([blob], 'avatar-crop.png', { type:'image/png' }), { avatarCrop: true });
    show('status', '');
    return { ...cropped };
  } finally { dialog.close(); dialog.remove(); URL.revokeObjectURL(source); }
}
