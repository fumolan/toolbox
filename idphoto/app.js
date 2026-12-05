// 证件照生成（GitHub Pages 版）
// 流程：拍照 / 相册 → MediaPipe 人像分割抠图 → 人脸关键点自动对齐（眼睛摆平 + 定位 + 定大小）
//      → 手动修边（擦除 / 恢复）→ 底色 / 规格 / 服装层（内置贴片或上传的衣服照片）→ 导出
// 全部在本页完成，照片不上传。
import { FilesetResolver, ImageSegmenter, FaceDetector } from './vendor/vision_bundle.mjs';

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const nextFrame = () => new Promise(r => requestAnimationFrame(r));
const DEBUG = new URLSearchParams(location.search).has('debug'); // ?debug=1 画出对齐 / 清除参考线

/* ---------- 常量 ---------- */

const SIZES = [
  { id: '1in', label: '一寸 25×35mm', w: 295, h: 413, mm: [25, 35] },
  { id: '2s', label: '小二寸 33×48mm', w: 390, h: 567, mm: [33, 48] },
  { id: '2in', label: '二寸 35×49mm', w: 413, h: 579, mm: [35, 49] },
];

const BGS = [
  { id: 'white', label: '白底', css: '#ffffff' },
  { id: 'blue', label: '蓝底', css: '#438edb' },
  { id: 'gblue', label: '渐变蓝', css: ['#66abe8', '#2e6fc4'], grad: true },
  { id: 'red', label: '红底', css: '#bf2a2a' },
  { id: 'gray', label: '浅灰', css: '#e9ebee' },
];

// 内置服装贴片：assets/ 下预抠好的透明 webp。
// anchor = 贴片内「肩线」高度占贴片高的比例（只在没识别出领口几何时用作兜底）；
// stretchFrom = 该比例以上保比例、以下拉伸补高
// fill = V 领开口的补色（西装领口是开的，用衬衫色补底，不再依赖人自己穿什么）
// 下面三项用于「整件外套」的全身图贴片：
//   width = 基础宽度（占照片宽度的 %）。整件外套要按真实比例画，否则外套相对头会小一半、领口比脖子还窄
//   knot  = 摆放锚点用领口前缘（领带结上方）对到颈根，而不是肩线
const OUTFITS = [
  { id: 'suit', gender: 'm', label: '西装', variants: [
    { label: '藏蓝', file: 'suit_m_navy.webp', fill: '#f6f6f6', width: 209, knot: true },
    { label: '深灰', file: 'suit_m_gray.webp', fill: '#f6f6f6', width: 209, knot: true },
  ] },
  // 男装「衬衫·浅蓝」已下架：那张贴片的衣身在原始文件里透明度就是 0（当初预抠时连衣身一起去掉了），
  // 只剩褶皱和轮廓，叠在人身上就是一件「隐形衬衫」。补一张干净的衬衫素材后可按 width / knot 的写法加回
  { id: 'polo', gender: 'm', label: '短袖', variants: [
    { label: '白', file: 'polo_m_white.webp', anchor: 0.09, stretchFrom: 0.55, width: 145 }, // 整件上衣按真实肩宽画
  ] },
  { id: 'sweater', gender: 'm', label: '毛衣', variants: [
    { label: '深灰', file: 'sweater_m_gray.webp', anchor: 0.02, stretchFrom: 0.5 },
  ] },
  { id: 'suit-f', gender: 'f', label: '西装', variants: [
    // 女西装是裁到腰部的大图（不是整件外套的全身图），宽度按真人肩宽折算约为 139%；
    // 用 209% 会放得只剩领子，低分辨率贴片的边缘瑕疵也会被放大
    { label: '藏蓝', file: 'suit_f_navy.webp', anchor: 0.06, stretchFrom: 0.55, fill: '#f6f6f6', width: 139 },
    { label: '酒红', file: 'suit_f_wine.webp', anchor: 0.08, stretchFrom: 0.55, fill: '#f6f6f6', width: 139 },
  ] },
  { id: 'shirt-f', gender: 'f', label: '衬衫', variants: [
    // 素材是缎面打光的：大面积镜面高光，入库时把高光压暗（softLight）
    { label: '白', file: 'shirt_f_white.webp', anchor: 0.05, stretchFrom: 0.55, softLight: true },
  ] },
  { id: 'polo-f', gender: 'f', label: '短袖', variants: [
    { label: '白', file: 'polo_f_white.webp', anchor: 0.08, stretchFrom: 0.55 },
  ] },
  { id: 'sweater-f', gender: 'f', label: '毛衣', variants: [
    { label: '酒红', file: 'sweater_f_wine.webp', anchor: 0.02, stretchFrom: 0.5 },
  ] },
];
const NONE_OUTFIT = { id: 'none', label: '不换装' };
const CUSTOM_OUTFIT = { id: 'custom', label: '上传衣服' };

// 证件照模板：双眼连线中点放在高度的 EYE_Y 处，瞳距放大到宽度的 IPD 倍
const EYE_Y = 0.40;
const IPD = 0.245;
const MAX_ROLL = 25 * Math.PI / 180; // 自动摆正头部的最大角度
const MAX_EDGE = 1600;               // 处理用照片的最长边
const STORE_KEY = 'toolboxIdPhotoState';

/* ---------- 状态 ---------- */

const DEFAULT_PREFS = {
  gender: 'm', outfit: 'none', variantIdx: 0, size: '1in', bg: 'blue',
  shoulder: 0, outfitW: 115,        // 肩线相对自动位置的偏移（%）/ 内置服装宽度（%）
  clothCutout: true, clothTol: 24,  // 上传的衣服照片：自动抠底 + 容差
  brush: 3.5,                       // 修边笔刷大小（占照片长边的 %）
  cut: true,                        // 内置服装：领口以下截掉人像躯干（长发勿裁则关闭）
};
const prefs = { ...DEFAULT_PREFS };

let zoom = 1, dx = 0, dy = 0, rot = 0;   // 人像层微调（rot 是在自动摆正之上的额外角度）
let photoCanvas = null;                   // 原图（降采样 + EXIF 转正，可能已绕眼位旋转摆正）
let maskedCanvas = null;                  // 抠掉背景后的图（分割失败时 = photoCanvas）
let personRev = 0;                        // 人像层版本号：笔刷 / 撤销后深色便服清除缓存失效
let auto = null;                          // 自动对齐参数 {scale, ex, ey, mouthX, mouthY}（原图坐标系）
let activeLayer = 'person';               // 预览手势作用对象：'person' | 'cloth' | 'erase' | 'restore'

// 上传的衣服照片层：盖在人像上，可拖动 / 双指缩放旋转
const cloth = { img: null, cutCanvas: null, hasAlpha: false, scale: 1, rot: 0, dx: 0, dy: 0 };

let facing = 'user';
let stream = null;
let segmenter = null, faceDetector = null, modelPromise = null;

const outfitsFor = (g) => OUTFITS.filter(o => o.gender === g);
const currentOutfit = () =>
  prefs.outfit === 'none' || prefs.outfit === 'custom' ? null : outfitsFor(prefs.gender).find(o => o.id === prefs.outfit) || null;
const currentVariant = () => {
  const o = currentOutfit();
  return o ? o.variants[Math.min(prefs.variantIdx, o.variants.length - 1)] : null;
};
const isBrush = () => activeLayer === 'erase' || activeLayer === 'restore';

/* ---------- 小工具 ---------- */

function show(msg, cls) {
  const s = $('status');
  s.textContent = msg;
  s.className = 'ed-status ' + (cls || '');
  const h = $('homeStatus'); // 编辑器不可见时（如示例加载失败）同步到首页状态行
  if (h) { h.textContent = msg; h.className = 'status ' + (cls || ''); }
}

function showView(name) {
  for (const sec of document.querySelectorAll('.view')) {
    sec.hidden = sec.id !== 'view' + name;
  }
  window.scrollTo(0, 0);
}

function busy(on, msg) {
  $('busy').classList.toggle('on', !!on);
  if (msg) $('busyMsg').textContent = msg;
}

let saveTimer = null;
function savePrefs() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(prefs)); } catch (e) { /* 私密模式忽略 */ }
  }, 300);
}

function flash(btn, text) {
  if (!btn.dataset.label) btn.dataset.label = btn.textContent;
  btn.textContent = text;
  setTimeout(() => { btn.textContent = btn.dataset.label; }, 1200);
}

/* ---------- 照片载入（降采样 + EXIF 转正） ---------- */

async function loadPhotoCanvas(source) {
  const bmp = await createImageBitmap(source, { imageOrientation: 'from-image' });
  const scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close && bmp.close();
  photoCanvas = c;
}

/* ---------- 模型：人像分割 + 人脸检测（vendor 内置，懒加载一次） ---------- */

const SEG_MODEL = './vendor/selfie_segmenter.tflite';
const FACE_MODEL = './vendor/blaze_face_short_range.tflite';

async function fetchBuf(path) {
  const r = await fetch(path);
  if (!r.ok) throw new Error(`${path} 加载失败（HTTP ${r.status}）`);
  return new Uint8Array(await r.arrayBuffer());
}

function ensureModels() {
  if (!modelPromise) {
    modelPromise = (async () => {
      const fileset = await FilesetResolver.forVisionTasks('./vendor');
      const [segBuf, faceBuf] = await Promise.all([fetchBuf(SEG_MODEL), fetchBuf(FACE_MODEL)]);
      segmenter = await ImageSegmenter.createFromOptions(fileset, {
        baseOptions: { modelAssetBuffer: segBuf },
        runningMode: 'IMAGE',
        outputConfidenceMasks: true,
      });
      faceDetector = await FaceDetector.createFromOptions(fileset, {
        baseOptions: { modelAssetBuffer: faceBuf },
        runningMode: 'IMAGE',
        minFaceDetectionConfidence: 0.35,
      });
    })();
    modelPromise.catch(() => { modelPromise = null; }); // 失败后允许重试
  }
  return modelPromise;
}

/* ---------- 多类人像分割：头发 / 皮肤 / 衣服 ---------- */

// 「便服清除」要分清头发、脖子和人原来的衣服。只按颜色和连通性分并不可靠：深棕头发的暖色度与晒黑的皮肤重合，
// 黑发又和深色上衣同色，贴着头发的衣服还会被毛发连通性连带标成毛发（都实测遇到过）。
// MediaPipe 的多类人像分割直接给出每个像素属于哪一类，有它时以它为准。
// 模型 16MB：选了内置服装才加载；每张照片在原图坐标上只跑一次，结果随人像一起变换，拖动 / 缩放不用重跑。
// 没就绪或加载失败时退回按颜色 + 连通性的判定
const ML_MODEL = './vendor/selfie_multiclass_256x256.tflite';
const ML_LOADING_MSG = '正在加载衣物识别模型（约 16MB，仅首次）…';
const ML_FAILED_MSG = '衣物识别模型没能加载，已改按颜色清理原衣服（效果稍差）—— 网络恢复后刷新页面可重试';
let mlSeg = null, mlMasks = null, mlJob = null, mlFailed = false, mlRev = 0, photoRev = 0, mlPrevStatus = null;

function ensureMlMasks() {
  if (!photoCanvas || mlMasks || mlJob || mlFailed) return mlJob;
  const rev = photoRev;
  const job = (async () => {
    await null; // 先让出一次：模型已加载时后面的推理是同步跑完的，finally 里的收尾不能抢在本函数返回之前执行
    try {
      if (!mlSeg) {
        // 首次要下载模型，期间页面照常出图（按颜色判定的结果），就绪后自动重画。状态行说一声，免得用户以为是最终效果
        const s = $('status');
        mlPrevStatus = { text: s.textContent, cls: s.className.replace('ed-status', '').trim() };
        show(ML_LOADING_MSG);
        mlSeg = await ImageSegmenter.createFromOptions(await FilesetResolver.forVisionTasks('./vendor'), {
          baseOptions: { modelAssetBuffer: await fetchBuf(ML_MODEL) },
          runningMode: 'IMAGE',
          outputConfidenceMasks: true,
        });
      }
      // 原图缩到长边 384 再送入：模型内部固定缩到 256，结果再放大回输入尺寸；小图省内存、读取也快
      const k = 384 / Math.max(photoCanvas.width, photoCanvas.height);
      const sc = document.createElement('canvas');
      sc.width = Math.max(1, Math.round(photoCanvas.width * k));
      sc.height = Math.max(1, Math.round(photoCanvas.height * k));
      sc.getContext('2d').drawImage(photoCanvas, 0, 0, sc.width, sc.height);
      const f = mlSeg.segment(sc).confidenceMasks.map(m => m.getAsFloat32Array());
      const n = sc.width * sc.height;
      const toCanvas = (val) => { // 置信度写进灰度画布，之后可以像图片一样做变换
        const c = document.createElement('canvas');
        c.width = sc.width; c.height = sc.height;
        const im = c.getContext('2d').createImageData(sc.width, sc.height);
        for (let i = 0; i < n; i++) {
          im.data[i * 4] = im.data[i * 4 + 1] = im.data[i * 4 + 2] = Math.max(0, Math.min(255, Math.round(val(i) * 255)));
          im.data[i * 4 + 3] = 255;
        }
        c.getContext('2d').putImageData(im, 0, 0);
        return c;
      };
      // 类别顺序：0 背景，1 头发，2 身体皮肤，3 脸部皮肤，4 衣服，5 其它
      const masks = { hair: toCanvas(i => f[1][i]), skin: toCanvas(i => f[2][i] + f[3][i]), clothes: toCanvas(i => f[4][i]) };
      if (rev !== photoRev) return; // 跑的过程中换了照片：结果作废
      mlMasks = masks;
      mlRev++;
      neckCleanCache = null; // 清除结果重算
      scheduleRender();
      // 状态行还停着「加载中」才恢复原提示：中间用户若做了别的操作，状态行已被新提示占用，不去覆盖
      if (mlPrevStatus && $('status').textContent === ML_LOADING_MSG) show(mlPrevStatus.text, mlPrevStatus.cls);
      mlPrevStatus = null;
    } catch (e) {
      mlFailed = true; // 加载 / 推理失败：不再重试，一直用按颜色 + 连通性的判定
      if (rev === photoRev) show(ML_FAILED_MSG, 'error');
    } finally {
      if (mlJob === job) mlJob = null;
      if (rev !== photoRev) ensureMlMasks(); // 跑的过程中换了照片：为现在的照片重新发起
    }
  })();
  mlJob = job;
  return job;
}

/* ---------- 人像分割 → alpha 蒙版 ---------- */

async function applySegmentation() {
  const res = segmenter.segment(photoCanvas);
  try {
    const mask = res.confidenceMasks && res.confidenceMasks[0];
    if (!mask) throw new Error('分割结果为空');
    const mw = mask.width, mh = mask.height;
    const conf = mask.getAsFloat32Array();
    const sc = document.createElement('canvas');
    sc.width = mw; sc.height = mh;
    const sctx = sc.getContext('2d');
    const img = sctx.createImageData(mw, mh);
    for (let i = 0; i < mw * mh; i++) {
      // smoothstep(0.42→0.62)：置信度 ≥0.62 完全实心、≤0.42 全透明，中间窄带过渡
      let t = (conf[i] - 0.42) / (0.62 - 0.42);
      t = Math.min(1, Math.max(0, t));
      img.data[i * 4 + 3] = Math.round(t * t * (3 - 2 * t) * 255);
    }
    // 去孤立噪点：蒙版只有 256×256，几个像素的孤岛放大后就是脸上的一颗黑点
    const bin = new Uint8Array(mw * mh), seen = new Uint8Array(mw * mh);
    for (let i = 0; i < bin.length; i++) bin[i] = img.data[i * 4 + 3] >= 40 ? 1 : 0;
    for (let i = 0; i < bin.length; i++) {
      if (!bin[i] || seen[i]) continue;
      const island = [], stack = [i];
      seen[i] = 1;
      while (stack.length) {
        const p = stack.pop(), x = p % mw, y = (p / mw) | 0;
        island.push(p);
        if (x > 0 && bin[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack.push(p - 1); }
        if (x < mw - 1 && bin[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack.push(p + 1); }
        if (y > 0 && bin[p - mw] && !seen[p - mw]) { seen[p - mw] = 1; stack.push(p - mw); }
        if (y < mh - 1 && bin[p + mw] && !seen[p + mw]) { seen[p + mw] = 1; stack.push(p + mw); }
      }
      if (island.length <= 4) for (const p of island) img.data[p * 4 + 3] = 0;
    }
    sctx.putImageData(img, 0, 0);
    // 用蒙版 alpha 裁剪原图（小蒙版平滑放大到全尺寸，发丝边缘不发硬）
    const out = document.createElement('canvas');
    out.width = photoCanvas.width;
    out.height = photoCanvas.height;
    const mctx = out.getContext('2d');
    mctx.drawImage(photoCanvas, 0, 0);
    mctx.globalCompositeOperation = 'destination-in';
    mctx.imageSmoothingQuality = 'high';
    mctx.drawImage(sc, 0, 0, out.width, out.height);
    maskedCanvas = out;
  } finally {
    res.close && res.close();
  }
}

/* ---------- 人脸检测 → 自动对齐参数 ---------- */

function detectFace() {
  const phW = photoCanvas.width, phH = photoCanvas.height;
  let best = null, bestScore = 0;
  try {
    const res = faceDetector.detect(photoCanvas);
    for (const d of res.detections || []) {
      const score = d.categories && d.categories[0] ? d.categories[0].score : 0;
      if (score > bestScore && d.keypoints && d.keypoints.length >= 2) { best = d; bestScore = score; }
    }
  } catch (e) { /* 检测失败走居中兜底 */ }

  if (best) {
    const [k0, k1] = best.keypoints;
    // keypoints 是归一化坐标；眼睛基本水平，x 按宽、y 按高还原成像素
    const dist = Math.hypot((k1.x - k0.x) * phW, (k1.y - k0.y) * phH);
    if (dist >= 8) {
      auto = {
        scale: (SIZES[0].w * IPD) / dist, // 以一寸宽度为基准，切换尺寸时按比例同样适用
        ex: ((k0.x + k1.x) / 2) * phW,
        ey: ((k0.y + k1.y) / 2) * phH,
        roll: clamp(Math.atan2((k1.y - k0.y) * phH, (k1.x - k0.x) * phW), -MAX_ROLL, MAX_ROLL),
        mouthX: null, mouthY: null,
      };
      const km = best.keypoints[3]; // 嘴中心（关键点序：双眼 / 鼻尖 / 嘴 / 双耳），用于推算服装位置
      if (km) { auto.mouthX = km.x * phW; auto.mouthY = km.y * phH; }
      return true;
    }
  }
  // 兜底：按「cover 铺满 + 眼睛猜在 40% 高度」居中放置
  auto = {
    scale: Math.max(phW ? SIZES[0].w / phW : 1, SIZES[0].h / phH),
    ex: phW / 2, ey: phH * 0.40, roll: 0, mouthX: null, mouthY: null,
  };
  return false;
}

// 把照片绕中心旋转，使双眼连线水平（歪头的自拍也能出端正的证件照）。
// 直接烘焙进画布而不是绘制时旋转：不会露出照片边角，后续修边坐标也更简单。
function levelPhoto() {
  const roll = auto.roll;
  if (Math.abs(roll) < 0.5 * Math.PI / 180) return;
  const W = photoCanvas.width, H = photoCanvas.height;
  const c = Math.cos(roll), s = Math.sin(roll);
  const NW = Math.ceil(Math.abs(W * c) + Math.abs(H * s));
  const NH = Math.ceil(Math.abs(W * s) + Math.abs(H * c));
  const spin = (src) => {
    const cv = document.createElement('canvas');
    cv.width = NW; cv.height = NH;
    const ctx = cv.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.save(); // 画完必须还原：这个画布之后还要被修边笔刷直接写入，不能留着旋转矩阵
    ctx.translate(NW / 2, NH / 2);
    ctx.rotate(-roll);
    ctx.drawImage(src, -W / 2, -H / 2);
    ctx.restore();
    return cv;
  };
  photoCanvas = spin(photoCanvas);
  maskedCanvas = spin(maskedCanvas);

  // 关键点坐标跟着旋转（绕原图中心）
  const ex0 = auto.ex, ey0 = auto.ey, mx0 = auto.mouthX, my0 = auto.mouthY;
  const mapX = (x, y) => (x - W / 2) * c + (y - H / 2) * s + NW / 2;
  const mapY = (x, y) => -(x - W / 2) * s + (y - H / 2) * c + NH / 2;
  auto.ex = mapX(ex0, ey0);
  auto.ey = mapY(ex0, ey0);
  if (mx0 != null) { auto.mouthX = mapX(mx0, my0); auto.mouthY = mapY(mx0, my0); }
  auto.roll = 0;
}

/* ---------- 人像 → 输出坐标：颈部锚点与肩线 ---------- */

// 「颈根」锚点 = 嘴中心在输出图上的位置（跟随拖动 / 缩放 / 旋转）。
// 服装层以它为基准摆放，所以无论怎么调整人像，衣服都跟着头部走。
function neckPoint(W, H) {
  const s = auto.scale * zoom, a = rot * Math.PI / 180;
  let vx = 0, vy = 1.1 * IPD * W * zoom; // 无嘴关键点：按眼-嘴经验距离
  if (auto.mouthX != null) { vx = (auto.mouthX - auto.ex) * s; vy = (auto.mouthY - auto.ey) * s; }
  return {
    x: W / 2 + dx + vx * Math.cos(a) - vy * Math.sin(a),
    y: EYE_Y * H + dy + vx * Math.sin(a) + vy * Math.cos(a),
  };
}

// 内置服装的肩线：嘴下约 0.85 个瞳距（≈ 下巴 + 颈根），再加用户微调
function autoShoulderY(W, H) {
  const n = neckPoint(W, H);
  return clamp(n.y + 0.85 * IPD * W * zoom + prefs.shoulder / 100 * H, H * 0.45, H * 0.9);
}

// 输出坐标 → 原图像素坐标（修边时把笔画落回蒙版）
function exportToPhoto(X, Y, W, H) {
  const s = auto.scale * zoom, a = rot * Math.PI / 180;
  const ux = X - (W / 2 + dx), uy = Y - (EYE_Y * H + dy);
  return [
    auto.ex + (ux * Math.cos(a) + uy * Math.sin(a)) / s,
    auto.ey + (-ux * Math.sin(a) + uy * Math.cos(a)) / s,
  ];
}

/* ---------- 手动修边：擦除 / 恢复（直接改 maskedCanvas 的 alpha） ---------- */

let brushPos = null;          // 笔刷位置（输出坐标），仅预览画圈
let strokePrev = null, strokeBox = null;
const undoStack = [];         // 每笔画只存受影响区域：{ data: ImageData, x, y }
const brushCanvas = document.createElement('canvas');
const snapCanvas = document.createElement('canvas');

const brushR = () => Math.max(6, prefs.brush / 100 * Math.max(photoCanvas.width, photoCanvas.height));

function drawBrushDot(ctx, x, y, r) {
  const g = ctx.createRadialGradient(x, y, r * 0.55, x, y, r); // 中心实、边缘渐隐
  g.addColorStop(0, 'rgba(0,0,0,1)');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}

function paintAt(px, py, erase) {
  const mctx = maskedCanvas.getContext('2d');
  const r = brushR();
  const x0 = Math.floor(px - r - 1), y0 = Math.floor(py - r - 1), sz = Math.ceil(2 * r) + 3;
  if (erase) {
    mctx.save();
    mctx.globalCompositeOperation = 'destination-out';
    drawBrushDot(mctx, px, py, r);
    mctx.restore();
  } else {
    // 恢复：从原图取笔画范围内的像素，按笔刷形状贴回蒙版
    const sx = Math.max(0, x0), sy = Math.max(0, y0);
    const ex = Math.min(photoCanvas.width, x0 + sz), ey = Math.min(photoCanvas.height, y0 + sz);
    if (ex <= sx || ey <= sy) return;
    brushCanvas.width = sz; brushCanvas.height = sz;
    const bctx = brushCanvas.getContext('2d');
    bctx.drawImage(photoCanvas, sx, sy, ex - sx, ey - sy, sx - x0, sy - y0, ex - sx, ey - sy);
    bctx.globalCompositeOperation = 'destination-in';
    drawBrushDot(bctx, px - x0, py - y0, r);
    mctx.drawImage(brushCanvas, x0, y0);
  }
  const bx = Math.max(0, x0), by = Math.max(0, y0);
  const bx2 = Math.min(maskedCanvas.width, x0 + sz), by2 = Math.min(maskedCanvas.height, y0 + sz);
  strokeBox = strokeBox
    ? [Math.min(strokeBox[0], bx), Math.min(strokeBox[1], by), Math.max(strokeBox[2], bx2), Math.max(strokeBox[3], by2)]
    : [bx, by, bx2, by2];
}

function beginStroke() {
  snapCanvas.width = maskedCanvas.width; // 落笔前整幅留底，收笔时只截取画过的区域
  snapCanvas.height = maskedCanvas.height;
  snapCanvas.getContext('2d').drawImage(maskedCanvas, 0, 0);
  strokeBox = null;
}

function endStroke() {
  if (strokeBox) {
    const [x, y, x2, y2] = strokeBox;
    undoStack.push({ data: snapCanvas.getContext('2d').getImageData(x, y, x2 - x, y2 - y), x, y });
    if (undoStack.length > 20) undoStack.shift();
  }
  snapCanvas.width = snapCanvas.height = 0; // 释放留底画布
  strokeBox = null;
  personRev++;
  syncUndoBtn();
}

function undoStroke() {
  const u = undoStack.pop();
  if (!u) return;
  maskedCanvas.getContext('2d').putImageData(u.data, u.x, u.y);
  personRev++;
  syncUndoBtn();
  scheduleRender();
}

function syncUndoBtn() {
  $('undoBtn').disabled = !undoStack.length;
}

/* ---------- 上传的衣服照片：纯色底自动抠图（四边取色 + 漫水 + 羽化） ---------- */

function floodCutout(srcCanvas, tol) {
  const W = srcCanvas.width, H = srcCanvas.height;
  const data = srcCanvas.getContext('2d').getImageData(0, 0, W, H).data;

  // 参考底色：四条边像素的平均色
  let sr = 0, sg = 0, sb = 0, cnt = 0;
  const sampleAt = (x, y) => {
    const i = (y * W + x) * 4;
    sr += data[i]; sg += data[i + 1]; sb += data[i + 2]; cnt++;
  };
  for (let x = 0; x < W; x += 2) { sampleAt(x, 0); sampleAt(x, H - 1); }
  for (let y = 0; y < H; y += 2) { sampleAt(0, y); sampleAt(W - 1, y); }
  sr /= cnt; sg /= cnt; sb /= cnt;

  const stepTol = tol, globTol = tol * 1.5;
  const dist2 = (r, g, b) => { const dr = r - sr, dg = g - sg, db = b - sb; return dr * dr + dg * dg + db * db; };
  const stepTol2 = stepTol * stepTol * 3, globTol2 = globTol * globTol * 3;

  const isBg = new Uint8Array(W * H);
  const queue = new Int32Array(W * H);
  let qh = 0, qt = 0;
  const push = (p) => { isBg[p] = 1; queue[qt++] = p; };
  for (let x = 0; x < W; x++) {
    if (dist2(data[x * 4], data[x * 4 + 1], data[x * 4 + 2]) <= globTol2) push(x);
    const p = (H - 1) * W + x;
    if (!isBg[p] && dist2(data[p * 4], data[p * 4 + 1], data[p * 4 + 2]) <= globTol2) push(p);
  }
  for (let y = 0; y < H; y++) {
    const p1 = y * W, p2 = y * W + W - 1;
    if (!isBg[p1] && dist2(data[p1 * 4], data[p1 * 4 + 1], data[p1 * 4 + 2]) <= globTol2) push(p1);
    if (!isBg[p2] && dist2(data[p2 * 4], data[p2 * 4 + 1], data[p2 * 4 + 2]) <= globTol2) push(p2);
  }
  // BFS 漫水：与上一个背景像素颜色连续、且整体仍贴近参考底色，才判为背景
  const near = (p, q) => {
    const a = p * 4, b = q * 4;
    const dr = data[a] - data[b], dg = data[a + 1] - data[b + 1], db = data[a + 2] - data[b + 2];
    return dr * dr + dg * dg + db * db <= stepTol2;
  };
  const nearGlob = (p) => dist2(data[p * 4], data[p * 4 + 1], data[p * 4 + 2]) <= globTol2;
  while (qh < qt) {
    const p = queue[qh++];
    const x = p % W, y = (p / W) | 0;
    if (x > 0 && !isBg[p - 1] && near(p, p - 1) && nearGlob(p - 1)) push(p - 1);
    if (x < W - 1 && !isBg[p + 1] && near(p, p + 1) && nearGlob(p + 1)) push(p + 1);
    if (y > 0 && !isBg[p - W] && near(p, p - W) && nearGlob(p - W)) push(p - W);
    if (y < H - 1 && !isBg[p + W] && near(p, p + W) && nearGlob(p + W)) push(p + W);
  }

  // alpha + 1px 盒模糊羽化
  const alpha = new Float32Array(W * H);
  for (let p = 0; p < W * H; p++) alpha[p] = isBg[p] ? 0 : 255;
  const blurred = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let s = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx >= 0 && xx < W && yy >= 0 && yy < H) { s += alpha[yy * W + xx]; n++; }
      }
      blurred[y * W + x] = s / n;
    }
  }
  const out = new ImageData(W, H);
  out.data.set(data);
  for (let p = 0; p < W * H; p++) out.data[p * 4 + 3] = blurred[p];
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  c.getContext('2d').putImageData(out, 0, 0);
  return c;
}

/* ---------- 上传的衣服照片：载入 / 抠图 ---------- */

function resetClothTransform() {
  cloth.scale = 1; cloth.rot = 0; cloth.dx = 0; cloth.dy = 0;
}

async function loadClothImage(file) {
  busy(true, '读取衣服照片…');
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, 1200 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale);
    c.height = Math.round(bmp.height * scale);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close && bmp.close();
    cloth.img = c;
    // 已带透明通道的 PNG/WebP 直接用，不需要抠底
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let transparent = 0, total = 0;
    for (let i = 3; i < d.length; i += 4 * 89) { total++; if (d[i] < 250) transparent++; }
    cloth.hasAlpha = transparent > total * 0.02;
    resetClothTransform();
  } catch (e) {
    busy(false);
    show('衣服照片读取失败：' + e.message, 'error');
    return;
  }
  await recutCloth(true);
}

async function recutCloth(fresh) {
  if (!cloth.img) return;
  if (cloth.hasAlpha || !prefs.clothCutout) {
    cloth.cutCanvas = cloth.img;
  } else {
    busy(true, '衣服抠图…');
    await nextFrame();
    cloth.cutCanvas = floodCutout(cloth.img, prefs.clothTol);
  }
  if (fresh) activeLayer = 'cloth'; // 换了新衣服图：手势默认先调衣服
  busy(false);
  syncUI();
  savePrefs();
}

/* ---------- 内置服装贴片 ---------- */

const imgCache = new Map();
const resolvedImgs = new Map();
const geoCache = new Map(); // 贴片 → 领口几何 {top, bottom, halfTop, cx}

// 贴片边缘处理。原素材的轮廓抠得并不干净：边缘带着一圈几像素宽的半透明渐变（Polo / 衬衫 / 毛衣多为 5~6 像素，
// 宽处十几像素），叠上去轮廓晕成一条模糊的带子。
// 现在分两步，对全部贴片一视同仁（不再区分 raw）：
//   ① 去污：半透明像素的颜色一律换成最近的不透明衣料像素的颜色（从衣料内侧一圈圈向外推）。
//     之前按「压在白底上」反推本色：底色不是白的地方（深色底上的整件外套）就推错了，所以那几张只能原样用；
//     不猜底色就没有这个问题
//   ② 收边：透明度只在 35%~65% 之间过渡，边缘收成 1~2 像素的抗锯齿边。
//     50% 分界线的位置不变，领口识别（透明度 < 50% 算洞）不受影响
// 这里只管半透明的边缘。成块的「不透明」残留管不了，也不该在这里管 —— 男式高领毛衣的领口洞里曾横着一条
// 模特的脖子 / 头发（抠图时没抠干净，以完全不透明的暖褐色留在图里），叠出来是脖子根一圈暗红棕的脏带。
// 那是素材缺陷，已离线修掉（见 `assets/demo/ATTRIBUTIONS.md`「服装贴片」）
function cleanSticker(img, softLight) {
  const W = img.naturalWidth, H = img.naturalHeight;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const im = ctx.getImageData(0, 0, W, H), d = im.data, n = W * H;
  const known = new Uint8Array(n); // 颜色已确定（不透明，或已从衣料推出来）的像素
  let frontier = [], soft = 0;
  for (let p = 0; p < n; p++) {
    if (d[p * 4 + 3] === 255) known[p] = 1;
    else if (d[p * 4 + 3] > 0) soft++;
  }
  if (!soft) return c;
  for (let p = 0; p < n; p++) {
    if (!known[p]) continue;
    const x = p % W;
    if ((x > 0 && d[(p - 1) * 4 + 3] > 0 && !known[p - 1]) || (x < W - 1 && d[(p + 1) * 4 + 3] > 0 && !known[p + 1]) ||
        (p >= W && d[(p - W) * 4 + 3] > 0 && !known[p - W]) || (p < n - W && d[(p + W) * 4 + 3] > 0 && !known[p + W])) frontier.push(p);
  }
  // 一圈圈向外推，最多 14 圈（素材里最宽的边缘渐变也就 10 来行）；取相邻已知像素的平均色，避免单向拉出色条
  const sr = new Float32Array(n), sg = new Float32Array(n), sb = new Float32Array(n), cnt = new Uint8Array(n);
  for (let pass = 0; pass < 14 && frontier.length; pass++) {
    const cand = []; // 这一圈收到颜色的未知像素
    for (const p of frontier) {
      const x = p % W;
      const push = (q) => {
        if (known[q] || d[q * 4 + 3] === 0) return;
        if (cnt[q]++ === 0) cand.push(q);
        sr[q] += d[p * 4]; sg[q] += d[p * 4 + 1]; sb[q] += d[p * 4 + 2];
      };
      if (x > 0) push(p - 1);
      if (x < W - 1) push(p + 1);
      if (p >= W) push(p - W);
      if (p < n - W) push(p + W);
    }
    for (const p of cand) {
      d[p * 4] = sr[p] / cnt[p]; d[p * 4 + 1] = sg[p] / cnt[p]; d[p * 4 + 2] = sb[p] / cnt[p];
      sr[p] = sg[p] = sb[p] = 0; cnt[p] = 0;
      known[p] = 1;
    }
    frontier = cand;
  }
  for (let p = 0; p < n; p++) {
    const a = d[p * 4 + 3];
    if (a === 0 || a === 255) continue;
    d[p * 4 + 3] = Math.round(Math.max(0, Math.min(1, (a / 255 - 0.35) / 0.3)) * 255);
  }
  // 高光压暗：过亮的白砍掉超出部分的一半，纯白不至于像塑料。缎面打光的贴片（softLight）门槛更低、压得更多 ——
  // 那种大面积镜面高光叠到人像上很突兀
  const hi = softLight ? 225 : 238;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue;
    const L = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    if (L <= hi) continue;
    const k = (hi + (L - hi) * 0.5) / L;
    d[i] *= k; d[i + 1] *= k; d[i + 2] *= k;
  }
  ctx.putImageData(im, 0, 0);
  return c;
}

// 从贴片的透明通道提取领口：自上而下找「两侧都有不透明像素」的透明段（即领口洞），
// 一直跟到它闭合为止。贴片图片边缘的透明区不算领口；
// 零星杂点围出的假洞（太窄）、两三行就消失的洞（太短）丢弃后继续往下找。
function analyzeSticker(img) {
  const W = img.width, H = img.height;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const im = ctx.getImageData(0, 0, W, H), a = im.data;
  const clear = (x, y) => a[(y * W + x) * 4 + 3] < 128;

  // 贴片轮廓外的零星碎点（抠图残留的尘点 / 绒毛）：不连在衣身主体上的小碎片清掉，
  // 否则叠到底色上就是几粒白点。按「任何不透明度」连通，碎点周围半透明的晕圈跟着一起清
  {
    const seen = new Uint8Array(W * H), comps = [];
    for (let p0 = 0; p0 < W * H; p0++) {
      if (a[p0 * 4 + 3] === 0 || seen[p0]) continue;
      const st = [p0], px = [];
      seen[p0] = 1;
      while (st.length) {
        const p = st.pop(), x = p % W, y = (p / W) | 0;
        px.push(p);
        const tryPush = (q) => { if (a[q * 4 + 3] !== 0 && !seen[q]) { seen[q] = 1; st.push(q); } };
        if (x > 0) tryPush(p - 1);
        if (x < W - 1) tryPush(p + 1);
        if (y > 0) tryPush(p - W);
        if (y < H - 1) tryPush(p + W);
      }
      comps.push(px);
    }
    comps.sort((p, q) => q.length - p.length);
    const keep = Math.max(300, comps.length ? comps[0].length * 0.002 : 0);
    let dropped = 0;
    for (const px of comps.slice(1)) if (px.length < keep) { dropped++; for (const p of px) a[p * 4 + 3] = 0; }
    if (dropped) img.getContext('2d').putImageData(im, 0, 0);
  }

  let prev = null, chain = null;
  for (let y = 0; y < H; y++) {
    let run = null;
    for (let x = 0; x < W;) {
      if (!clear(x, y)) { x++; continue; }
      const x0 = x;
      while (x < W && clear(x, y)) x++;
      const x1 = x - 1;
      if (x0 === 0 || x1 >= W - 1) continue; // 顶到图片边缘：是贴片外部，不是领口
      if (!prev) {
        const d = Math.abs((x0 + x1) / 2 - W / 2);
        if (!run || d < run.d) run = { x0, x1, d }; // 一条新链的开头：取最靠近中间的洞
      } else if (x0 <= prev.x1 && x1 >= prev.x0) {  // 之后：与上一行的洞相连
        // 同一行有几段都相连时取「与上一行重叠最多」的一段：领口被折痕线 / 衣襟缝切成几段时，
        // 跟进旁边的小碎条会让链提前断开，下面真正的开口（Polo 敞开的前襟）就丢了
        const ov = Math.min(x1, prev.x1) - Math.max(x0, prev.x0) + 1;
        if (!run || ov > run.ov) run = { x0, x1, ov };
      }
    }
    if (run) {
      const w = run.x1 - run.x0 + 1;
      if (!chain) chain = { top: y, minX: run.x0, maxX: run.x1, maxW: 0, runs: [] };
      chain.minX = Math.min(chain.minX, run.x0);
      chain.maxX = Math.max(chain.maxX, run.x1);
      if (w > chain.maxW) { chain.maxW = w; chain.wide = run; } // 最宽的一行才是领口本体
      chain.runs.push([y, run.x0, run.x1]); // 逐行的左右边界：领口垫底按真实形状铺
      chain.bottom = y;
      prev = run;
      continue;
    }
    const ok = chain && chain.bottom - chain.top >= 3 && chain.maxW >= 0.04 * W;
    if (ok) break;
    prev = null; chain = null; // 不是领口（杂点假洞 / 小缝隙）：丢掉重找
  }
  if (!chain || chain.bottom - chain.top < 3 || chain.maxW < 0.04 * W) return null;

  // 逐行边界重新取：同一行里落在领口横向范围内的其它透明段（领口上部被一条 2px 折痕线切成的两段、
  // 开口里的碎缝）并成一段。只按跟踪到的那一段铺垫底，领口上部会漏出一条没垫到的带子
  const runs = [];
  for (let y = chain.top; y <= chain.bottom; y++) {
    let a = -1, b = -1;
    for (let x = 0; x < W;) {
      if (!clear(x, y)) { x++; continue; }
      const x0 = x;
      while (x < W && clear(x, y)) x++;
      if (x0 > 0 && x - 1 < W - 1 && x0 <= chain.maxX && x - 1 >= chain.minX) { if (a < 0) a = x0; b = x - 1; }
    }
    if (a >= 0) runs.push([y, a, b]);
  }

  // 领口垫底（Polo / 衬衫这类低领款用）：领口洞里垫一层「两边的衣料」。按行取洞左右两侧最近的不透明像素的颜色，
  // 在两者之间做横向渐变 —— 领口里看到的就是领子的内面 / 合拢的前襟，和两边的衣料自然接上。
  // 之前垫的是左胸面料的中位色：那块在阴影里，比领口的亮白暗一截，看上去像领子里多穿了一件「围兜」
  let backCanvas = null;
  if (runs.length) {
    backCanvas = document.createElement('canvas');
    backCanvas.width = W; backCanvas.height = H;
    const bctx = backCanvas.getContext('2d');
    const edge = (x, y, step) => { // 从洞边往衣料里找：越过紧贴洞边的 3 个像素（领子内缘的滚边 / 阴影线），
      // 再取 4 个不透明像素；上下共 13 行一起平均。只取本行紧挨洞边的那几个会出横纹 ——
      // 针织面料明暗逐行变化，滚边有时占 1 个像素有时占 2 个，垫底跟着一行深一行浅
      let r = 0, g = 0, b = 0, n = 0;
      for (let dy = -6; dy <= 6; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= H) continue;
        let run = 0, m = 0; // run：从洞边起连续不透明的像素数
        for (let i = 0; i < 24 && m < 4; i++) {
          const xx = x + i * step;
          if (xx < 0 || xx >= W) break;
          const q = (yy * W + xx) * 4;
          if (a[q + 3] < 250) { if (run) break; continue; }
          if (++run > 3) { r += a[q]; g += a[q + 1]; b += a[q + 2]; m++; }
        }
        n += m;
      }
      return n ? [r / n, g / n, b / n] : null;
    };
    let prevL = null, prevR = null;
    for (const [y, x0, x1] of runs) {
      const L = edge(x0 - 1, y, -1) || prevL, R = edge(x1 + 1, y, 1) || prevR;
      prevL = L || R; prevR = R || L;
      if (!prevL || !prevR) continue;
      const gr = bctx.createLinearGradient(x0 - 2, 0, x1 + 3, 0);
      gr.addColorStop(0, `rgb(${prevL.map(Math.round).join(',')})`);
      gr.addColorStop(1, `rgb(${prevR.map(Math.round).join(',')})`);
      bctx.fillStyle = gr;
      bctx.fillRect(x0 - 2, y, x1 - x0 + 5, 1); // 左右各多铺 2px，压在不透明的衣料下面，不留缝
    }
  }

  // 封闭的透明 / 半透明碎片（四面被不透明衣料围住：领尖上的缺口、腋下的缝、面料纹理里的针孔、
  // 驳领边上半透明的小斑）：不补的话会从衣服里透出底色或人像。用同一行左右最近的不透明像素混色补上，
  // 合成时叠在贴片之上。与图片边缘连通的「不是完全不透明」的像素是贴片外缘 / 领口及其抗锯齿边，不在此列
  const thin = (x, y) => a[(y * W + x) * 4 + 3] < 250;
  const outer = new Uint8Array(W * H), st = [];
  const seed = (x, y) => { const p = y * W + x; if (thin(x, y) && !outer[p]) { outer[p] = 1; st.push(p); } };
  for (let x = 0; x < W; x++) { seed(x, 0); seed(x, H - 1); }
  for (let y = 0; y < H; y++) { seed(0, y); seed(W - 1, y); }
  while (st.length) {
    const p = st.pop(), x = p % W, y = (p / W) | 0;
    if (x > 0) seed(x - 1, y);
    if (x < W - 1) seed(x + 1, y);
    if (y > 0) seed(x, y - 1);
    if (y < H - 1) seed(x, y + 1);
  }
  const fillCanvas = document.createElement('canvas');
  fillCanvas.width = W; fillCanvas.height = H;
  const fim = fillCanvas.getContext('2d').createImageData(W, H), fd = fim.data;
  let fillCount = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W;) {
      if (!thin(x, y) || outer[y * W + x]) { x++; continue; }
      const x0 = x;
      while (x < W && thin(x, y) && !outer[y * W + x]) x++;
      const l = x0 > 0 ? (y * W + x0 - 1) * 4 : -1, r = x < W ? (y * W + x) * 4 : -1;
      for (let k = x0; k < x; k++) {
        const o = (y * W + k) * 4;
        for (let c = 0; c < 3; c++) {
          fd[o + c] = l >= 0 && r >= 0 ? (a[l + c] + a[r + c]) / 2 : a[(l >= 0 ? l : r) + c];
        }
        fd[o + 3] = 255;
        fillCount++;
      }
    }
  }
  if (fillCount) fillCanvas.getContext('2d').putImageData(fim, 0, 0);

  // 服装的上轮廓：每一列第一个不透明像素所在的行（截断线沿着它走）
  const topRow = new Int16Array(W).fill(-1);
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) {
      if (!clear(x, y)) { topRow[x] = y; break; }
    }
  }
  // 垫肩补色（只有整件外套贴片会用到）：每侧取一个颜色 = 该侧中部一段列在「高度 26%~28%」处
  // 各列平均色的中位色。逐列取色不行：斜纹面料相邻列差别很大会出竖纹，领子旁边还会采到白衬衫。
  const mid = (x0, x1) => {
    const cols = [];
    for (let x = Math.round(W * x0); x < Math.round(W * x1); x += 4) {
      let cr = 0, cg = 0, cb = 0, n = 0;
      for (let y = Math.round(H * 0.26); y < Math.round(H * 0.28); y++) {
        const i = (y * W + x) * 4;
        if (a[i + 3] >= 250) { cr += a[i]; cg += a[i + 1]; cb += a[i + 2]; n++; }
      }
      if (n) cols.push([cr / n, cg / n, cb / n]);
    }
    if (!cols.length) return 'rgb(40,40,40)';
    cols.sort((p, q) => (p[0] + p[1] + p[2]) - (q[0] + q[1] + q[2]));
    const m = cols[Math.floor(cols.length / 2)];
    return `rgb(${Math.round(m[0])},${Math.round(m[1])},${Math.round(m[2])})`;
  };
  const padCss = [mid(0.1, 0.36), mid(0.64, 0.9)];

  // 肩线 = 贴片上部 40% 以内各列轮廓行的 20 分位：把这一行对到人像的颈根，衣服就落在正确高度
  // （西装接近贴片顶端，Polo / 衬衫的肩线在贴片高度的 15%~25% 处，各不相同）
  const vals = [];
  for (let x = 0; x < W; x++) if (topRow[x] >= 0 && topRow[x] <= 0.4 * H) vals.push(topRow[x]);
  vals.sort((p, q) => p - q);

  // 领口可能从一条细缝开始、往下才变宽，所以窗口的宽度和中心取整条链里最宽的那一行
  const f = chain.wide;
  return {
    top: chain.top, bottom: chain.bottom, minX: chain.minX, maxX: chain.maxX, topRow, padCss, runs,
    fillCanvas, fillCount, backCanvas,
    halfTop: (f.x1 - f.x0 + 1) / 2, cx: (f.x0 + f.x1) / 2,
    shoulderRow: vals.length ? vals[Math.floor(vals.length * 0.2)] : 0,
  };
}


function loadCloth(file, softLight) {
  if (!imgCache.has(file)) {
    const p = new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const cv = cleanSticker(img, softLight);
        resolvedImgs.set(file, cv);
        geoCache.set(file, analyzeSticker(cv));
        resolve(cv);
      };
      img.onerror = () => { imgCache.delete(file); reject(new Error('贴片加载失败: ' + file)); };
      img.src = './assets/' + file;
    });
    imgCache.set(file, p);
  }
  return imgCache.get(file);
}

function ensureClothAndRender() {
  syncUI();
  const variant = currentVariant();
  if (variant) {
    loadCloth(variant.file, variant.softLight).then(() => scheduleRender()).catch(e => show(e.message, 'error'));
    ensureMlMasks(); // 内置服装要靠「头发 / 皮肤 / 衣服」分割来清原衣服；就绪后自动重画
  }
}

/* ---------- 服装层绘制 ---------- */

// 内置服装的摆放几何：贴片位置 + 领口窗口（人像在领口线以下只在这个窗口里可见）
function outfitGeom(W, H) {
  const variant = currentVariant();
  const el = variant && resolvedImgs.get(variant.file);
  if (!el) return null;
  const srcW = el.width, srcH = el.height;
  // 宽度：整件外套的全身图各有基础宽度（见 OUTFITS），「宽度」滑杆在它之上按比例微调
  const dw = W * (variant.width || 115) / 100 * (prefs.outfitW / 115);
  const dhNat = dw * srcH / srcW;
  const shoulderY = autoShoulderY(W, H);
  const hole = geoCache.get(variant.file);
  const sx = dw / srcW, sy = dhNat / srcH;
  const g = { el, srcW, srcH, dw, dhNat, variant, sx, sy };

  // 摆放：整件外套按「领口前缘（领带结上方）落在颈根略下」定位；其余按识别出的肩线对到颈根
  // （没有几何信息时退回按 anchor 比例估算）。贴片必须一直盖到照片底边（底部再压 4% 余量防悬空）
  g.yTop = hole && variant.knot
    ? shoulderY + 0.085 * W - hole.bottom * sy
    : shoulderY - (hole ? hole.shoulderRow : (variant.anchor || 0.1) * srcH) * sy;
  // 横向：领口的中心（不是贴片图片的中心）对到脖子中线 —— 贴片里领口不一定居中，
  // 女式衬衫的领口偏左 3.6% 图宽，按图片中心摆放会让领子整体左移、脖子右侧露出一截
  g.x = neckPoint(W, H).x - (hole ? hole.cx : srcW / 2) * sx;
  g.dh = Math.max(dhNat, H * 1.04 - g.yTop);

  // 开襟西装做「沿轮廓截断 + V 领补色」：它的领口是开的，必须把人自己的衣服截掉、再补上衬衫。
  // 封闭款里只有高领做水平截断（见下）；低领的衬衫 / Polo 只做普通叠加。
  if (hole) {
    const m = 2; // 贴片像素余量，多出的部分会被不透明的衣领盖住
    const P = (px, py) => [g.x + px * sx, g.yTop + py * sy];
    const h = hole.halfTop + m;
    // 贴片下半段会被拉伸，行坐标按两段式映射（与绘制时的切分一致）
    const cutRow = Math.round(srcH * (variant.stretchFrom || 0.55)), dCut = cutRow * sy;
    const Q = (px, row) => [g.x + px * sx, row <= cutRow ? g.yTop + row * sy : g.yTop + dCut + (row - cutRow) * (g.dh - dCut) / (srcH - cutRow)];

    // 脖颈窗口：领口范围内人像一直可见。开襟西装往下收成 V 形，V 以下补衬衫色；
    // 窗口的 V 边比补色区的 V 边更低，让补色区的上边缘压在人像像素上，交界处不露底色
    let win;
    if (variant.fill) {
      // 脖颈窗口 = 整个领口（矩形），一直开到领口前缘：脖子在领口里有多宽就露多宽。
      // 领口里人自己穿的衣服交给「深色便服清除」按颜色处理（清掉后露出垫底的衬衫色）；
      // 不能用几何窗口去收窄 —— 脖子比窗口宽时会被切出竖直硬边，V 形窗口还会把脖子切成尖形。
      win = [[hole.cx - h, hole.top - m], [hole.cx - h, hole.bottom + m], [hole.cx + h, hole.bottom + m], [hole.cx + h, hole.top - m]];
      // V 领补色只从领口前缘往下铺（贴片下半幅的透明缝隙），不盖脖子
      g.fill = [P(hole.cx - h, hole.bottom - 2), P(hole.cx + h, hole.bottom - 2), Q(hole.cx + h, srcH + 4), Q(hole.cx - h, srcH + 4)];
    } else { // 封闭款（衬衫 / Polo / 高领）：领口有多深，脖子就露多深
      win = [[hole.cx - h, hole.top - m], [hole.cx - h, hole.bottom + m], [hole.cx + h, hole.bottom + m], [hole.cx + h, hole.top - m]];
    }

    if (!variant.fill) {
      // 高领款：领口是「浅而宽」的口（领子明显高出肩线、领口底落在肩线附近）—— 只保留领口以上和领口洞内的脖子，
      // 其余截掉；否则原上衣会从高领两侧的斜肩上方露出来（像把 T 恤套在高领外面）。
      // 低领的衬衫 / Polo 不做截断：它们领口两侧是斜肩，截断会把脖子到肩膀之间掏空。
      // 判据用领口的「深 / 宽」：高领 0.17~0.26，衬衫 / Polo 0.52~0.86，中间空档很大。
      // 不能用「领口底离肩线多远」：高领领口前缘下方有一块缺口（模特喉部），跟踪会跟进去，洞底比肩线低 2% 以上；
      // 而女式衬衫的洞底只比肩线低 3.5%，按距离分不开（试过，衬衫被当成高领截掉了半边脖子）
      if ((hole.bottom - hole.top) / (2 * hole.halfTop) < 0.4 && hole.shoulderRow - hole.top >= 0.02 * srcH) {
        // 领口洞的真实下缘常常比逐行跟踪到的更深（领子前带内侧的阴影线会让跟踪提前断开）：
        // 窗口和垫底都往下多留一截，多出的部分被不透明的领子前带盖住，否则脖子下方会露出一道底色。
        // 窗口宽度就用整个领口 —— 收窄会把脖子切出竖直硬边；洞内的原上衣交给「便服清除」按颜色处理
        const bot = hole.bottom + 0.08 * srcH, cutY = g.yTop + hole.top * sy;
        g.clip = [[-W, -H], [2 * W, -H], [2 * W, cutY], P(hole.cx + h, hole.top - m), P(hole.cx + h, bot), P(hole.cx - h, bot), P(hole.cx - h, hole.top - m), [-W, cutY]];
        g.back = [P(hole.cx - h, hole.top - m), P(hole.cx + h, hole.top - m), P(hole.cx + h, bot), P(hole.cx - h, bot)];
        g.backColor = '#262626';
        // 洞里的垫底不用纯色：把贴片正下方的前带整块平移上来（只画在洞的范围内），
        // 脖子两侧露出来的是同一个领子的针织内面，再压一层半透明黑表示领子里面背光
        g.texBack = { dy: -(bot + m - hole.top) * sy, rect: g.back };
        g.strictNeck = true; // 领口洞里只应看到脖子：洞内不是肤色的像素（衬衫领子等内搭）一并清除
      } else {
        // 低领的衬衫 / Polo：领口和敞开的前襟里垫一层「两边的衣料」（见 analyzeSticker 的 backCanvas）。
        // 人原来的上衣被清除后，这一块没有东西垫底就会露出底色，像领口里破了个洞
        if (hole.backCanvas) g.backCanvas = hole.backCanvas;
      }
      return g;
    }
    // 领口范围内先垫一层衬衫色（画在人像下面）：人像没拍全 / 被抠掉 / 被清除的部分不会露出底色。
    // 两侧沿领口的真实形状走（逐行左右边界，从识别结果取得）：垫成矩形会在领尖旁露出直角，
    // 垫成「领尖连到领带结」的尖 V 又盖不住领口底部 —— 领带结上方会缺口子。
    // 顶边是向下弯的弧：两个领尖最高，往中间（脖子后面）渐渐低下去，衬衫的后领本来就是这样；
    // 垫成平顶，脖子两侧会露出两块方角的白块（女式西装最明显）
    // 路径：左领尖 →（弧）→ 右领尖 → 沿右内缘往下 → 右下 → 底边 → 左下 → 沿左内缘往上 → 闭合。
    // 领口内部必须落在多边形里（顶点顺序错了会把它排除在外，领带结上方就露出底色）
    const rs = hole.runs || [[hole.top, hole.cx - hole.halfTop, hole.cx + hole.halfTop], [hole.bottom, hole.cx - 1, hole.cx + 1]];
    const arc = [];
    for (let i = 0; i <= 16; i++) {
      const u = -1 + i / 8;
      arc.push(P(hole.cx + u * h, hole.top - m + 0.25 * h * (1 - u * u)));
    }
    g.back = [
      ...arc,
      ...rs.map(r => P(r[2] + m, r[0])),
      P(hole.cx + h, hole.bottom + m), P(hole.cx - h, hole.bottom + m),
      ...rs.slice().reverse().map(r => P(r[1] - m, r[0])),
    ];

    // 截断范围 = 服装上轮廓以上（领口两外侧逐列沿轮廓走，并向下多留 2px 让衣缘压在人像上，不留缝）
    //           ∪ 脖颈窗口。轮廓以下、衣服以外的躯干一律裁掉，原来穿的衣服就不会露出来。
    // 上方没有衣服的列（如袖子外侧）按「顶行 + 25% 贴片高」封顶，避免把整条手臂放出来。
    let base = Infinity;
    for (let x = 0; x < srcW; x++) if (hole.topRow[x] >= 0 && hole.topRow[x] < base) base = hole.topRow[x];
    const limit = base + 0.25 * srcH, step = Math.max(1, Math.round(srcW / 180));
    // 轮廓行取横向 ±1.5% 宽度内的最大值：贴片顶角的零星杂点不会在截断线上戳出尖刺
    const rw = Math.max(1, Math.round(srcW * 0.015));
    const rowAt = (x) => {
      let r = -1;
      for (let k = Math.max(0, x - rw); k <= Math.min(srcW - 1, x + rw); k++) if (hole.topRow[k] > r) r = hole.topRow[k];
      return r;
    };
    // 整件外套贴片是溜肩造型，真人肩膀往往更高更平：只按轮廓截断，原衣服会从溜肩上方露出来；
    // 只按颜色清除，浅色 / 与肤色相近的衣服又清不掉。所以领侧以外的截断线改成一条带斜度的
    // 「肩线」（贴片自身轮廓更高处仍按轮廓），肩线以下的人像一律截掉，
    // 肩线与贴片轮廓之间补成西装的垫肩 —— 与原衣服的颜色无关。
    // 男 / 女式西装都用：女式西装同样溜肩，浅色内搭会从肩上露出来。
    // 斜度 0.30（约 17°，接近真人的肩斜）：之前是近乎水平的 0.22，两肩像用尺子画出来的两个方盒
    const neckX = neckPoint(W, H).x, collarTopY = g.yTop + hole.top * sy;
    const shoulderLine = variant.fill
      ? (X) => collarTopY + 0.03 * W + Math.max(0, Math.abs(X - neckX) - 0.17 * W) * 0.3
      : null;
    g.pads = [];
    const outlineAt = (x) => {
      const r = rowAt(x);
      return { ok: r >= 0 && r <= limit, p: P(x, Math.min(r < 0 ? srcH : r, limit) + 2 / sy) };
    };
    // x..x2 是这一小段列的范围：截断线取两端中较高者，垫肩顶边与截断线之间不留缝
    const line = (x, x2) => {
      const o = outlineAt(x);
      if (!shoulderLine || !o.ok) return o.p;
      const o2 = outlineAt(Math.min(x2, srcW - 1));
      const y = Math.min(o.p[1], shoulderLine(o.p[0])), y2 = Math.min(o2.p[1], shoulderLine(o2.p[0]));
      if (Math.min(y, y2) < Math.max(o.p[1], o2.p[1]) - 0.5) {
        // 末位是这一段轮廓线的平均高度：垫肩铺贴片自身的面料时以它为轴上下翻折（见 padLayerFor）
        g.pads.push([o.p[0], o2.p[0], Math.min(y, y2), Math.max(o.p[1], o2.p[1]), o.p[0] < neckX ? hole.padCss[0] : hole.padCss[1], (o.p[1] + o2.p[1]) / 2]);
      }
      return [o.p[0], y];
    };
    const left = [], right = [];
    for (let x = 0; x < hole.minX; x += step) left.push(line(x, Math.min(x + step, hole.minX)));
    if (hole.minX >= 1) left.push(line(hole.minX - 1, hole.minX));
    for (let x = hole.maxX + 1; x < srcW; x += step) right.push(line(x, Math.min(x + step, srcW)));
    right.push(line(srcW - 1, srcW));
    g.clip = [...left, ...win.map(p => P(p[0], p[1])), ...right, [g.x + srcW * sx, -H], [g.x, -H]];
  }
  return g;
}

function polyPath(ctx, pts) {
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.closePath();
}

// 贴片（及与贴片同几何的补色层）的绘制：不需要拉伸时整张一次画完（分段绘制会留一条细亮线）；
// 需要拉长时才分两段：stretchFrom 以上（领口 / 领带结）保持原比例，以下的躯干拉伸补高，接缝处重叠 1px。
// 合成与「便服清除」的被挡住判定共用，两边必须画得完全一样
function drawSticker(ctx, img, g) {
  const cutRow = Math.round(g.srcH * (g.variant.stretchFrom || 0.55));
  ctx.imageSmoothingQuality = 'high';
  if (g.dh <= g.dhNat + 0.5) {
    ctx.drawImage(img, g.x, g.yTop, g.dw, g.dh);
  } else {
    const dCut = cutRow / g.srcH * g.dhNat, ov = 1, ovSrc = g.srcH / g.dhNat;
    ctx.drawImage(img, 0, 0, g.srcW, cutRow, g.x, g.yTop, g.dw, dCut);
    ctx.drawImage(img, 0, cutRow - ovSrc, g.srcW, g.srcH - cutRow + ovSrc, g.x, g.yTop + dCut - ov, g.dw, g.dh - dCut + ov);
  }
}

// 便服清除（内置服装执行）：把人像画到输出坐标系后，把人原来的衣服从新衣服挡不住的位置清掉 ——
// 深 / 浅色毛衣、T 恤、开衫会从新衣服的领口和两肩露出来，几何截断线分不开「脖子」和「衣服」。
// 判定以多类人像分割（头发 / 皮肤 / 衣服）为准：头发保留、衣服清掉、皮肤保留；
// 没有分割结果时按颜色分 —— 肤色（脸 / 脖子）保留，深色衣物清掉，毛发按连通性保护。
// 只清「新衣服挡不住」的位置；勾「长发勿裁」的开襟西装整体跳过（截断也跳），高领款总是执行。
let neckCleanCache = null;
function neckCleanCanvas(W, H, g, hole) {
  const n = neckPoint(W, H);
  const key = [W, H, dx, dy, rot, zoom, auto.scale, auto.ex, auto.ey, personRev, mlRev, g.variant.file].join(',');
  if (neckCleanCache && neckCleanCache.key === key) return neckCleanCache.canvas;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const s = auto.scale * zoom, a = rot * Math.PI / 180;
  ctx.translate(W / 2 + dx, EYE_Y * H + dy);
  ctx.rotate(a);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(maskedCanvas, -auto.ex * s, -auto.ey * s, photoCanvas.width * s, photoCanvas.height * s);
  const im = ctx.getImageData(0, 0, W, H), d = im.data;
  // 多类分割（头发 / 皮肤 / 衣服）的结果：有就按人像同样的变换画到输出坐标，逐像素读置信度（0~255）；
  // 没有就全程按颜色 + 连通性判定
  let hp = null, cp = null, sp = null;
  if (mlMasks) {
    const read = (img) => {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, W, H);
      ctx.restore();
      ctx.drawImage(img, -auto.ex * s, -auto.ey * s, photoCanvas.width * s, photoCanvas.height * s);
      return ctx.getImageData(0, 0, W, H).data;
    };
    hp = read(mlMasks.hair); cp = read(mlMasks.clothes); sp = read(mlMasks.skin);
  }
  const mlOn = !!hp;
  let hairLayer = null; // 头发单独一层：合成时叠在衣服之上（不跟着截断窗口裁）
  // 只有「新衣服挡不住」的位置才需要清理：被不透明衣料 / 补色层 / 垫肩 / V 领补色条盖住、或落在截断窗口之外的
  // 人像像素反正看不见，一律不动。长发披在肩上的部分多半压在衣服下面，连那里一起清，
  // 只会把露在外面的发梢啃出一条直边和锯齿
  const hidden = new Uint8Array(W * H);
  {
    const sc = document.createElement('canvas');
    sc.width = W; sc.height = H;
    const sctx = sc.getContext('2d', { willReadFrequently: true });
    const geo = geoCache.get(g.variant.file);
    drawSticker(sctx, g.el, g);
    if (geo && geo.fillCount) drawSticker(sctx, geo.fillCanvas, g);
    for (const p of g.pads || []) sctx.fillRect(p[0], p[2], p[1] - p[0] + 0.5, p[3] - p[2] + 1);
    if (g.fill) { sctx.beginPath(); polyPath(sctx, g.fill); sctx.fill(); }
    const sa = sctx.getImageData(0, 0, W, H).data;
    for (let p = 0; p < W * H; p++) hidden[p] = sa[p * 4 + 3] >= 250 ? 1 : 0;
    if (g.clip && (prefs.cut || !g.variant.fill)) { // 截断窗口之外一律看不见
      sctx.clearRect(0, 0, W, H);
      sctx.beginPath(); polyPath(sctx, g.clip); sctx.fill();
      const ca = sctx.getImageData(0, 0, W, H).data;
      for (let p = 0; p < W * H; p++) if (ca[p * 4 + 3] < 128) hidden[p] = 1;
    }
  }
  // 参考肤色：从额头取（以双眼连线中点为基准，单位是瞳距）。
  // 之前在嘴周四点取：有胡子的人（八字胡 / 络腮胡）采到的是胡子的中性色，暖色度被拉到 0 附近，
  // 黑 / 灰色便服与它的差值小于阈值，整件衣服都会被当成「肤色」保留下来。
  const ip = IPD * W * zoom;
  const ex = W / 2 + dx, ey = EYE_Y * H + dy;
  const pts = [];
  for (const [ux, uy] of [[0, -0.8], [-0.5, -0.65], [0.5, -0.65], [0, -0.25], [-0.75, 0.35], [0.75, 0.35]]) {
    const X = Math.round(ex + ux * ip), Y = Math.round(ey + uy * ip);
    const s = [];
    for (let oy = -3; oy <= 3; oy += 2) for (let ox = -3; ox <= 3; ox += 2) {
      const k = (clamp(Y + oy, 0, H - 1) * W + clamp(X + ox, 0, W - 1)) * 4;
      if (d[k + 3] > 100) s.push([d[k], d[k + 1], d[k + 2]]);
    }
    if (s.length >= 6) {
      s.sort((p, q) => p[0] + p[1] + p[2] - (q[0] + q[1] + q[2]));
      pts.push(s[Math.floor(s.length / 2)]); // 每个采样点取中位色
    }
  }
  if (pts.length >= 2) {
    // 各点之间再按暖色度取中位：个别点落在刘海 / 眼镜 / 眉毛 / 面颊胡须上，也不至于把参考带偏
    const warm = (p) => (p[0] - p[1]) / (p[0] + p[1] + p[2] || 1);
    pts.sort((p, q) => warm(p) - warm(q));
    // 取各点的中位：冷侧边界必须留在脸部肤色的中间 —— 皮肤的高光区（脖子受光的亮面）会变亮、饱和度下降，
    // 暖色度比脸部低 0.04 以上，参考只要往暖侧挪一点，高光就被挤出容差（试过取 70 分位，回归）
    const R = pts[Math.floor(pts.length / 2)];
    // 暖色度 (r-g)/sum：肤色再深的阴影也保持暖色度（实测 0.08 附近），
    // 灰 / 蓝 / 黑色便服是中性偏冷（0 或负），分得很开；亮度只用来放走浅色衣物
    const refRg = warm(R);
    const refL = 0.299 * R[0] + 0.587 * R[1] + 0.114 * R[2];
    // 容差两侧不对称：比参考更暖的一侧放宽到 0.11 —— 额头受光多、偏白偏冷，脖子 / 胸口偏红
    // （实测年长女士额头 0.067、颈部 0.11），颈部的红血丝 / 日晒红仍是皮肤不是衣服；
    // 深色便服是中性偏冷，靠「参考 − 冷侧容差」这一侧管住就够了
    const isSkin = (rg) => rg >= refRg - 0.05 && rg <= refRg + 0.11;
    const hairLum = 0.35 * refL; // 极暗：黑 / 深棕的头发
    const yStart = Math.min(H, n.y + 0.42 * ip); // ≈下巴底：再往下才可能是衣服
    // 第一遍：标记「像衣服」的像素（偏深 + 色度远离肤色）。从下巴线上方约 0.5 个瞳距开始标，
    // 供下一步判断「下巴线处的深色像素是不是从头上长下来的毛发」
    const yChin = Math.max(0, Math.round(yStart)), up = Math.max(6, Math.round(0.4 * ip));
    const like = new Uint8Array(W * H), nonskin = new Uint8Array(W * H), mlHair = new Uint8Array(W * H), weakHair = new Uint8Array(W * H);
    for (let y = Math.max(0, yChin - up); y < H; y++) {
      for (let x = 0; x < W; x++) {
        const k = (y * W + x) * 4;
        if (d[k + 3] === 0) continue;
        const p = y * W + x;
        const L = 0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2];
        const rg = (d[k] - d[k + 1]) / (d[k] + d[k + 1] + d[k + 2] || 1);
        if (mlOn && hp[k] >= 51) {
          // 头发以分割为准：很有把握（≥ 0.75）的直接算。中等把握的区域是细发丝盖在衣服上、分割分不开的地方
          //（模型只有 256×256，几像素宽的发丝被模糊成「有点像头发」），要再按颜色挑一遍：
          // 暗的 / 不像肤色、又不鲜艳的像素才是发丝，鲜红的是衣服。中低把握的记成「弱毛发」，后面再筛一次
          const sat = Math.max(d[k], d[k + 1], d[k + 2]) - Math.min(d[k], d[k + 1], d[k + 2]) > 0.9 * L + 15;
          const byColor = !sat && (L < hairLum || !isSkin(rg));
          if (hp[k] >= 192 || (hp[k] >= 128 && !sat) || byColor) {
            mlHair[p] = 1;
            if (hp[k] < 128) weakHair[p] = 1;
            continue;
          }
        }
        let bad = !isSkin(rg);
        if (mlOn) {
          // 分割说是衣服就一律可清，不论颜色：棕色 / 米色 / 红色衣物按暖色度分不开皮肤。
          // 分割很有把握是皮肤、又不像衣服的，颜色判错了也不清（脖子上的阴影 / 高光）
          if (cp[k] >= 153) bad = true;
          else if (sp[k] >= 217 && cp[k] < 26) bad = false;
        }
        if (bad) {
          if (!isSkin(rg)) nonskin[p] = 1; // 颜色不像肤色的像素（不论明暗）：毛发连通性判断要能穿过浅色的毛梢
          // 浅色衣物（又亮又不透明）与衬衫补色同调，保留，不清；半透明的轮廓边缘像素不豁免 ——
          // 它们是深色衣物与背景的混色（毛衣领口在脖子两侧留下一圈灰点）。
          // 有分割结果时也不放宽：人原来的白衬衫多半正垫在新衬衫半透明的亮部后面，清掉它会从那里透出底色（试过，回归）。
          // 连「只清分割有把握是衣服的浅色像素」也试过：原衬衫翘出来的领尖并不在这条规则的清除范围内，白清一场
          if (!(L >= 150 && d[k + 3] >= 250)) like[p] = 1;
        }
      }
    }
    // 毛发保护：清除时跳过头发和胡须。
    // 有多类分割时以它为准（上面第一遍已按分割 + 颜色判出 mlHair）。
    // 没有分割时按连通性：头发和胡须是从头上长下来的，在更上方（下巴线上方 0.4 个瞳距）同样是深色像素；
    // 衣服长在身上、与头之间隔着脖子肤色，不具备这一点（高领子的顶最多到下巴线）——
    // 从下巴线正上方的毛发像素出发，沿相邻的同类像素向下 / 向两侧漫延，连得上的都算毛发。
    // 这条路分不开「贴着头发的深色衣服」（灰白头发下面挨着藏蓝开衫，实测被整片标成毛发），只作兜底
    const hair = new Uint8Array(W * H), hs = [];
    const isHairPx = (p) => {
      if (d[p * 4 + 3] === 0) return false;
      const L = 0.299 * d[p * 4] + 0.587 * d[p * 4 + 1] + 0.114 * d[p * 4 + 2];
      if (L >= hairLum && !like[p]) return false;
      // 颜色鲜艳的不算毛发（红 / 蓝 / 绿衣服：相对亮度高度饱和）。红衣的深色褶皱也很暗，
      // 不拦的话漫延会顺着褶皱钻进整件衣服。红棕色头发比红布料暗淡得多，不会被误拦
      return Math.max(d[p * 4], d[p * 4 + 1], d[p * 4 + 2]) - Math.min(d[p * 4], d[p * 4 + 1], d[p * 4 + 2]) <= 0.9 * L + 15;
    };
    if (mlOn) {
      hair.set(mlHair);
    } else {
      for (let y = Math.max(0, yChin - 6); y < yChin; y++) {
        for (let x = 0; x < W; x++) {
          const p = y * W + x;
          if (!isHairPx(p)) continue;
          let rooted = false; // 左右 2 像素内允许有一点倾斜
          for (let ox = -2; ox <= 2 && !rooted; ox++) {
            const xx = x + ox, q = (y - up) * W + xx;
            rooted = xx >= 0 && xx < W && q >= 0 && isHairPx(q);
          }
          if (rooted) { hair[p] = 1; hs.push(p); }
        }
      }
      while (hs.length) {
        const p = hs.pop(), x = p % W, y = (p / W) | 0;
        const lumP = 0.299 * d[p * 4] + 0.587 * d[p * 4 + 1] + 0.114 * d[p * 4 + 2];
        for (let oy = 0; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) {
          const xx = x + ox, yy = y + oy;
          if (xx < 0 || xx >= W || yy >= H) continue;
          const q = yy * W + xx;
          if (hair[q] || !isHairPx(q)) continue; // 发丝本体
          // 亮度断崖：浅色头发的下缘常常直接贴着深色衣服（灰白卷发下面挨着藏蓝开衫，实测被整片标成毛发）。
          // 头发不会一步就暗到不足一半，一步暗这么多的是下面的衣服，不漫过去
          if (lumP > 90 && 0.299 * d[q * 4] + 0.587 * d[q * 4 + 1] + 0.114 * d[q * 4 + 2] < 0.5 * lumP) continue;
          hair[q] = 1; hs.push(q);
        }
      }
      // 毛梢：从发丝本体向外穿过浅色的非肤色像素（灰白头发的梢部、白胡须），最多 6 步。
      // 不能无限制地穿 —— 浅色衣物（白衬衫领子）贴着头发，会被整片标成毛发，高领洞里就清不掉了
      const tip = [];
      for (let p = 0; p < W * H; p++) if (hair[p]) tip.push(p);
      const tipD = new Uint8Array(W * H).fill(255);
      for (const p of tip) tipD[p] = 0;
      for (let i = 0; i < tip.length; i++) {
        const p = tip[i], x = p % W, y = (p / W) | 0;
        if (tipD[p] >= 6) continue;
        for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) {
          const xx = x + ox, yy = y + oy;
          if (xx < 0 || xx >= W || yy < 0 || yy >= H) continue;
          const q = yy * W + xx;
          if (hair[q] || tipD[q] <= tipD[p] + 1 || !nonskin[q] || d[q * 4 + 3] < 250) continue;
          if (0.299 * d[q * 4] + 0.587 * d[q * 4 + 1] + 0.114 * d[q * 4 + 2] < 150) continue; // 只穿过浅色的毛梢，不穿过有颜色的衣料
          hair[q] = 1; tipD[q] = tipD[p] + 1; tip.push(q);
        }
      }
    }
    // 第二遍按列处理，衣服的清除起点从上往下取第一个可靠信号：
    // ① 该列最后一段「连续 4 像素的肤色」（胡须 / 下巴长在皮肤上、与衣服隔着
    //    脖子肤色；要求连续段是为了排除胡须间隙里露出的零星皮肤）；
    // ② 无肤色段但有足量灰白亮毛发（白胡须，亮且中性色度）→ 清到最深毛发下面；
    // ③ 两者都没有（脸部轮廓之外的纯衣服区，如高平肩的鼓包）→ 从下巴线全清。
    // 灰白胡须的深色底层与深色领口在颜色 / 实心度 / 纹理上都无法区分，
    // 只能靠「肤色段」和上面的毛发连通性来定位胡须的下缘
    const hairBot = Math.min(H - 1, Math.round(g.yTop + hole.bottom * g.sy));
    const hairTop = Math.max(0, Math.round(yStart));
    const cleared = new Uint8Array(W * H); // 本次清掉的像素（向外扩张时的种子，不含原本就透明的背景）
    for (let x = 0; x < W; x++) {
      // 脸宽以外（嘴中线两侧 0.72 个瞳距之外）不可能有胡须：这些列从嘴线下方一点就开始扫，
      // 否则原上衣在脖子侧面高出「下巴线」的那一小截会漏清，在领子旁边留下深色细线
      const colTop = Math.abs(x - n.x) > 0.72 * ip ? Math.max(0, Math.round(n.y + 0.1 * ip)) : hairTop;
      let run = 0, lastSkin = -1, lastHair = -1, hairCnt = 0, firstLike = -1, firstLikeGap = false, clearSeen = false;
      for (let y = colTop; y <= hairBot; y++) {
        const k = (y * W + x) * 4;
        if (d[k + 3] === 0) { run = 0; clearSeen = true; continue; }
        if (firstLike < 0 && like[y * W + x]) { firstLike = y; firstLikeGap = clearSeen; }
        const L = 0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2];
        const rg = (d[k] - d[k + 1]) / (d[k] + d[k + 1] + d[k + 2] || 1);
        // 分割判为衣服的像素不算「肤色段」：棕色 / 米色衣物按颜色像皮肤，会被当成脖子的延续而漏清
        if (isSkin(rg) && !(mlOn && cp[k] >= 153)) { run++; if (run >= 4) lastSkin = y; }
        else run = 0;
        if (L > 150 && Math.abs(rg) < 0.035) { hairCnt++; lastHair = y; }
      }
      let from;
      if (lastSkin >= 0) from = Math.min(hairBot, lastSkin + 2);
      else if (lastHair >= 0 && hairCnt >= 3) from = Math.min(hairBot, lastHair + 3);
      else from = colTop;
      // 胡须是从下巴长出来的，所在列从下巴线起连续不透明。深色像素上方若隔着透明空隙
      // （脖子两侧露出来的高领毛衣 / 连帽衫领口），那就不是胡子：从这个深色像素起就清
      if (firstLike >= 0 && firstLikeGap) from = Math.min(from, firstLike);
      // 胡须已由上面的毛发连通性保护，这里不再用「嘴下 N 个瞳距以内不清」的矩形保护区 ——
      // 它会在 Polo 这类领口敞开的衣服里露出一块没清掉的深色矩形（西装里被领带结挡住，看不出来）
      const floor = colTop;
      // 毛发像素在下面的清除循环里逐个跳过，不再按「这一列最下面一个毛发像素以下才开始清」整列让路 ——
      // 头发垂在衣服前面时，发丝之间露出来的原衣服会因此漏清。发丝本身由上面的连通性保护
      // 去毛边：紧贴起点上方的「像衣服」像素是衣领边缘的抗锯齿过渡，不清会留一条深色锯齿线；
      // 脖子投在衣领上的阴影偏暖、会被算进「肤色段」而让起点偏低，所以明显比肤色暗的像素也一并纳入。
      // 判断只认这两类 —— 再放宽到「暖色度略低于肤色的混色边」会啃掉脖根和胡须的下缘（试过，回归）
      const lumAt = (y) => { const k = (y * W + x) * 4; return d[k + 3] ? 0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2] : 999; };
      while (from > floor && !hair[(from - 1) * W + x] && (like[(from - 1) * W + x] || lumAt(from - 1) < refL - 40)) from--;
      for (let y = from; y < H; y++) {
        const p = y * W + x;
        if (like[p] && !hair[p] && !hidden[p]) { d[p * 4 + 3] = 0; cleared[p] = 1; }
      }
      // 起点下方几行里明显比肤色暗的过渡像素（半透明混色的衣领边）也清掉
      for (let y = from; y < Math.min(H, from + 4); y++) {
        const p = y * W + x, k = p * 4;
        if (d[k + 3] && !hair[p] && !hidden[p] && 0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2] < refL - 35) { d[k + 3] = 0; cleared[p] = 1; }
      }
    }
    // 第三遍：把清除区向紧挨着的「非肤色」像素扩 3 圈。黑 T 恤 / 毛衣领口贴着脖子的那一圈是
    // 「衣料 + 肤色」的混色，暖色度落在肤色范围里，按颜色分不出来；但它们紧挨着已清除的衣服，按位置能分出来。
    // 只从「这次清掉的像素」往外扩，不从原本就透明的背景往外扩 —— 否则会啃掉头发的深色边缘。
    // 候选 = 不像肤色暖度的像素，或明显比肤色暗的像素；肤色阴影（暖色且不太暗）保留。
    for (let pass = 0; pass < 3; pass++) {
      const add = [];
      for (let y = hairTop; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const p = y * W + x, k = p * 4;
          if (d[k + 3] === 0 || cleared[p] || hair[p] || hidden[p]) continue;
          const L = 0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2];
          const rg = (d[k] - d[k + 1]) / (d[k] + d[k + 1] + d[k + 2] || 1);
          if (!(!isSkin(rg) || L < refL - 60)) continue;
          if ((x > 0 && cleared[p - 1]) || (x < W - 1 && cleared[p + 1]) || (y > hairTop && cleared[p - W]) || (y < H - 1 && cleared[p + W])) add.push(p);
        }
      }
      for (const p of add) { cleared[p] = 1; d[p * 4 + 3] = 0; }
      if (!add.length) break;
    }
    // 弱毛发筛除（有多类分割时）：分割只有中等把握的「毛发」像素，如果紧挨着已清除、颜色又相同的衣物，
    // 它其实是头发边缘上被模糊进去的衣物毛边，不是发丝 —— 一并清掉，否则头发外缘会挂一圈原衣服的毛边。
    // 盖在红衣服上的棕色发丝与周围被清掉的红色不同色，不会被动
    if (mlOn) {
      for (let pass = 0; pass < 3; pass++) {
        const add = [];
        for (let y = hairTop; y < H; y++) {
          for (let x = 0; x < W; x++) {
            const p = y * W + x, k = p * 4;
            if (!weakHair[p] || d[k + 3] === 0) continue;
            const L = 0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2];
            const rg = (d[k] - d[k + 1]) / (d[k] + d[k + 1] + d[k + 2] || 1);
            let hit = false;
            for (let oy = -1; oy <= 1 && !hit; oy++) for (let ox = -1; ox <= 1 && !hit; ox++) {
              if (!ox && !oy) continue;
              const xx = x + ox, yy = y + oy;
              if (xx < 0 || xx >= W || yy < hairTop || yy >= H) continue;
              const q = yy * W + xx;
              if (!cleared[q]) continue;
              const j = q * 4; // 已清除的像素只清了透明度，颜色还在，可以比
              hit = Math.abs(L - (0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2])) < 28 &&
                Math.abs(rg - (d[j] - d[j + 1]) / (d[j] + d[j + 1] + d[j + 2] || 1)) < 0.05;
            }
            if (hit) add.push(p);
          }
        }
        for (const p of add) { weakHair[p] = 0; hair[p] = 0; cleared[p] = 1; d[p * 4 + 3] = 0; }
        if (!add.length) break;
      }
    }
    // 收尾：清掉完全孤立的非肤色小点（8 邻域里至少 7 个是透明的）—— 深色针织衣物上的浅色亮点、
    // 衣领边缘清剩的零星点。只要旁边还连着别的像素（比如贴着皮肤或胡须的毛边）就不动：
    // 按「连通区不超过 40 像素就清」会啃掉胡须下缘的毛梢（试过，回归）。
    // 明显比肤色暗的像素门槛降到 5 个：脖根最底一行常留着几粒「皮肤 + 深色毛衣」的混色点，
    // 暖色度像肤色、上面贴着脖子，按颜色分不出来，但孤零零地挂在透明区边上
    for (let pass = 0; pass < 2; pass++) {
      const add = [];
      for (let y = hairTop; y < H; y++) for (let x = 0; x < W; x++) {
        const p = y * W + x, k = p * 4;
        if (d[k + 3] === 0 || hair[p] || hidden[p]) continue;
        const dark = 0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2] < refL - 60;
        if (!dark && isSkin((d[k] - d[k + 1]) / (d[k] + d[k + 1] + d[k + 2] || 1))) continue; // 肤色不动
        let n = 0;
        for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) {
          if (!ox && !oy) continue;
          const xx = x + ox, yy = y + oy;
          if (xx < 0 || xx >= W || yy < 0 || yy >= H || d[(yy * W + xx) * 4 + 3] === 0) n++;
        }
        if (n >= (dark ? 5 : 7)) add.push(p);
      }
      for (const p of add) d[p * 4 + 3] = 0;
      if (!add.length) break;
    }
    // 高领款：领口洞里只应该看到脖子。洞内不是肤色的像素（白衬衫领子等浅色内搭）也清掉，露出深色垫底
    if (g.strictNeck) {
      const x0 = Math.max(0, Math.round(g.x + (hole.cx - hole.halfTop - 2) * g.sx)), x1 = Math.min(W - 1, Math.round(g.x + (hole.cx + hole.halfTop + 2) * g.sx));
      const y0 = Math.max(0, Math.round(g.yTop + hole.top * g.sy)), y1 = Math.min(H - 1, Math.round(g.yTop + (hole.bottom + 0.08 * g.el.height) * g.sy));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const p = y * W + x, k = p * 4;
        if (d[k + 3] === 0 || hidden[p]) continue;
        const L = 0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2];
        const rg = (d[k] - d[k + 1]) / (d[k] + d[k + 1] + d[k + 2] || 1);
        // 浅色像素在洞里不受毛发保护：白衬衫领子贴着头发，会被毛发连通性连带标上；洞里的浅色只能是内搭
        const light = L >= 150 && d[k + 3] >= 250;
        if (hair[p] && !light) continue;
        // 洞内不是肤色的像素（衬衫领子等内搭）清掉；暖色度像肤色但暗到不足四成的（深色衣领 / 发丝）也清掉。
        // 不能按「比肤色暗两成就清」：脖子在下巴阴影里本来就更暗，年长 / 皱纹多的皮肤会被清成麻点。
        // 「宽松肤色」（暖色度离参考不远、又不是太暗）也不清：高光区 / 阴影里的皮肤暖色度会偏出严格容差一点。
        // 暖侧要有上限：没有上限的话红衣服（暖色度 0.4 以上）也算「宽松肤色」被放过
        const looseSkin = !light && rg >= refRg - 0.075 && rg <= refRg + 0.12 && L > 0.45 * refL;
        const mlClothes = mlOn && cp[k] >= 128 && sp[k] < 204; // 分割判为衣服：洞里只能是内搭，不论颜色都清
        if (mlClothes || (isSkin(rg) && L < 0.4 * refL) || (!isSkin(rg) && !looseSkin)) { d[k + 3] = 0; cleared[p] = 1; }
      }
    }
    ctx.putImageData(im, 0, 0);
    // 头发单独存一层，合成时叠在衣服之上（见 compose）：人像先画、贴片后画，垂在肩上 / 胸前的长发
    // 会被衬衫 / Polo 直接盖断，叠回来才是「头发长在衣服外面」；有截断窗口的款（高领 / 西装）同理，
    // 窗口外的头发不跟着截。边缘按分割置信度羽化（置信度 0.2 → 0.7 由 55% 过渡到完全不透明）：
    // 分割只有 256×256，按 50% 一刀切，叠到浅色衣服上是一圈硬壳。
    // 只认分割判定的头发，兜底的连通性判定不够可靠
    if (mlOn) {
      const hc = document.createElement('canvas');
      hc.width = W; hc.height = H;
      const him = hc.getContext('2d').createImageData(W, H);
      for (let p = 0; p < W * H; p++) {
        if (!hair[p] || d[p * 4 + 3] === 0) continue;
        const t = Math.max(0, Math.min(1, (hp[p * 4] / 255 - 0.2) / 0.5));
        him.data[p * 4] = d[p * 4]; him.data[p * 4 + 1] = d[p * 4 + 1]; him.data[p * 4 + 2] = d[p * 4 + 2];
        him.data[p * 4 + 3] = Math.round(d[p * 4 + 3] * (0.55 + 0.45 * t));
      }
      hc.getContext('2d').putImageData(him, 0, 0);
      hairLayer = hc;
    }
  }
  neckCleanCache = { key, canvas: c, hairLayer };
  return c;
}

/* ---------- 合成辅助：贴片色温 / 垫肩纹理 / 接触阴影 ---------- */

// 贴片的色温跟着这张照片的光色走一点：同一件白衬衫，放进钨丝灯下拍的照片里就该偏暖，否则衣服像从别的照片上剪下来的。
// 光色只能从人脸估，而肤色的红、黄深浅因人而异（晒黑的、容易脸红的比「典型肤色」暖得多）：按整张脸的色度去调，
// 实测把肤色偏红的男士的白衬衫染成了米色，把偏白的调成发蓝 —— 正好是「衣服和脸不在一个光照里」的另一种样子。
// 所以只认肤色的「黄 / 蓝平衡」（绿、蓝两通道之比）：它在不同人之间差别很小，随光色变化却明显。
// 并且留一段死区，正常光线下拍的照片一律不调；只有明显偏黄（室内灯）或偏蓝（阴天 / 背光）时才把衣服往那边带一点。
// 只调色偏向，亮度不变。只跟照片有关，换衣服、拖动人像都不用重算
const SKIN_GB = 0.32 / 0.27;                        // 中性光下常见肤色的绿 / 蓝比
const LIGHT_DEAD_ZONE = 0.05, LIGHT_MAX = 0.12;     // 黄蓝比偏离（对数）多少以内不动 / 最多带到多少
const tintMemo = { key: '', gains: [1, 1, 1] };
function garmentGains(W) {
  const ip = IPD * W / auto.scale; // 瞳距在原图坐标下的像素数（auto.scale 把原图缩放到输出尺寸）
  const key = [personRev, ip.toFixed(1), auto.ex.toFixed(1), auto.ey.toFixed(1)].join('|');
  if (tintMemo.key === key) return tintMemo.gains;
  const pctx = photoCanvas.getContext('2d', { willReadFrequently: true });
  const sum = [0, 0, 0];
  let n = 0;
  // 采样点都落在脸的中部（额头、眉心、眼下偏内的两颊），避开头发、嘴唇和脸廓外的背景
  for (const [ux, uy] of [[0, -0.8], [0, -0.25], [-0.45, 0.2], [0.45, 0.2]]) {
    const X = Math.round(auto.ex + ux * ip), Y = Math.round(auto.ey + uy * ip);
    if (X < 3 || Y < 3 || X >= photoCanvas.width - 3 || Y >= photoCanvas.height - 3) continue;
    const d = pctx.getImageData(X - 3, Y - 3, 7, 7).data;
    const s = [[], [], []];
    for (let i = 0; i < d.length; i += 16) for (let c = 0; c < 3; c++) s[c].push(d[i + c]);
    for (let c = 0; c < 3; c++) { s[c].sort((p, q) => p - q); sum[c] += s[c][s[c].length >> 1]; }
    n++;
  }
  let gains = [1, 1, 1];
  if (n && sum[2] > 0) {
    const d = Math.log((sum[1] / sum[2]) / SKIN_GB);
    const k = clamp(Math.sign(d) * Math.max(0, Math.abs(d) - LIGHT_DEAD_ZONE), -LIGHT_MAX, LIGHT_MAX);
    const raw = [Math.exp(0.5 * k), 1, Math.exp(-0.8 * k)]; // 偏黄：红升蓝降；偏蓝：反过来
    const lum = 0.299 * raw[0] + 0.587 * raw[1] + 0.114 * raw[2];
    gains = raw.map(v => v / lum);
  }
  tintMemo.key = key; tintMemo.gains = gains;
  return gains;
}

// 按增益调过色的贴片。整张贴片逐像素乘一遍不便宜，按「贴片 + 增益」缓存；始终从原贴片出发，不叠加误差
const tintedCache = new Map();
function tintedSticker(g, gains) {
  const neutral = !gains || gains.every(v => Math.abs(v - 1) < 0.004);
  if (neutral) return g.el;
  const sig = gains.join(',');
  const hit = tintedCache.get(g.variant.file);
  if (hit && hit.sig === sig) return hit.canvas;
  const c = document.createElement('canvas');
  c.width = g.el.width; c.height = g.el.height;
  const x = c.getContext('2d');
  x.drawImage(g.el, 0, 0);
  const im = x.getImageData(0, 0, c.width, c.height), d = im.data;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue;
    d[i] = Math.min(255, d[i] * gains[0]);
    d[i + 1] = Math.min(255, d[i + 1] * gains[1]);
    d[i + 2] = Math.min(255, d[i + 2] * gains[2]);
  }
  x.putImageData(im, 0, 0);
  tintedCache.clear(); // 只留当前这一张，大贴片占内存
  tintedCache.set(g.variant.file, { sig, canvas: c });
  return c;
}

// 垫肩纹理：垫肩区（肩线与贴片自身轮廓之间）不再是一块纯色矩形，而是把贴片轮廓正下方的面料沿轮廓线上下翻上来 ——
// 镜像翻折，交界处纹理连续，看着就是西装自己的肩部。贴片在那一小块本来就是透明的地方仍用衣料本色垫底。
// 只跟贴片几何有关，按几何缓存：拖动人像时几何变了才重画
let padCache = null;
function padLayerFor(g, cloth, tintSig, W, H) {
  const key = [W, H, g.variant.file, tintSig, g.x.toFixed(2), g.yTop.toFixed(2), g.dw.toFixed(2), g.dh.toFixed(2)].join('|');
  if (padCache && padCache.key === key) return padCache.canvas;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const x = c.getContext('2d');
  for (const p of g.pads) {
    x.fillStyle = p[4];
    x.fillRect(p[0], p[2], p[1] - p[0] + 0.5, p[3] - p[2] + 1);
    x.save();
    x.beginPath();
    x.rect(p[0], p[2], p[1] - p[0] + 0.5, p[3] - p[2] + 1);
    x.clip();
    x.translate(0, 2 * p[5]); // 以轮廓线的平均高度为轴上下翻折
    x.scale(1, -1);
    x.imageSmoothingQuality = 'high';
    drawSticker(x, cloth, g);
    x.restore();
  }
  padCache = { key, canvas: c };
  return c;
}

// 黑色轮廓（半分辨率）：保留透明度，颜色一律压成黑 —— 阴影只关心形状
function halfSilhouette(W, H, paint) {
  const c = document.createElement('canvas');
  c.width = Math.ceil(W / 2); c.height = Math.ceil(H / 2);
  const x = c.getContext('2d');
  paint(x);
  x.globalCompositeOperation = 'source-in';
  x.fillStyle = '#000';
  x.fillRect(0, 0, c.width, c.height);
  return c;
}

// 蒙版外扩 + 模糊：在半径 r（半分辨率像素）内逐点偏移重复叠加，得到一圈渐变的边。
// 不用 ctx.filter 的 blur —— iOS Safari 对 canvas filter 支持不全
function softMask(mask, r, ox, oy) {
  const c = document.createElement('canvas');
  c.width = mask.width; c.height = mask.height;
  const x = c.getContext('2d');
  let n = 0;
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) if (dx * dx + dy * dy <= r * r) n++;
  x.globalCompositeOperation = 'lighter';
  x.globalAlpha = 1 / n;
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
    if (dx * dx + dy * dy > r * r) continue;
    x.drawImage(mask, ox + dx, oy + dy);
  }
  return c;
}

// 用另一张蒙版裁剪（destination-in）或挖掉（destination-out）
function maskWith(c, op, mask, ox, oy) {
  const x = c.getContext('2d');
  x.globalCompositeOperation = op;
  x.drawImage(mask, ox, oy);
  x.globalCompositeOperation = 'source-over';
}

// 上传的衣服照片：默认「宽 = 115% 照片宽、领口在肩线附近」，以颈根为基准叠加平移 / 缩放 / 旋转
function drawClothCustom(ctx, W, H) {
  if (!cloth.cutCanvas) return;
  const n = neckPoint(W, H);
  const dw = W * 1.15 * cloth.scale;
  const dh = dw * cloth.cutCanvas.height / cloth.cutCanvas.width;
  ctx.save();
  ctx.translate(n.x + cloth.dx, autoShoulderY(W, H) + 0.1 * H + cloth.dy);
  ctx.rotate(cloth.rot * Math.PI / 180);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(cloth.cutCanvas, -dw / 2, -dh / 2, dw, dh);
  ctx.restore();
}

/* ---------- 合成与渲染 ---------- */

function compose(ctx, W, H, withGuide) {
  const bg = BGS.find(b => b.id === prefs.bg) || BGS[0];
  if (bg.grad) {
    const g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, bg.css[0]);
    g.addColorStop(1, bg.css[1]);
    ctx.fillStyle = g;
  } else {
    ctx.fillStyle = bg.css;
  }
  ctx.fillRect(0, 0, W, H);

  const g = prefs.outfit === 'custom' ? null : outfitGeom(W, H);
  // 贴片按人脸的色温略作校正（见 garmentGains）
  const gains = g && maskedCanvas && auto ? garmentGains(W) : null;
  const cloth = g ? tintedSticker(g, gains) : null;
  const tintSig = gains ? gains.join(',') : '';

  if (g && g.backCanvas) {
    drawSticker(ctx, g.backCanvas, g); // 低领款：领口里垫「两边的衣料」
  } else if (g && g.back) {
    ctx.beginPath();
    polyPath(ctx, g.back);
    ctx.fillStyle = g.backColor || g.variant.fill || '#f6f6f6';
    ctx.fill();
  }

  if (g && g.texBack) { // 高领：领口洞里垫的是领子自己的针织内面（贴片正下方的前带平移上来），不是纯色
    const t = g.texBack;
    ctx.save();
    ctx.beginPath();
    polyPath(ctx, t.rect);
    ctx.clip();
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(cloth, g.x, g.yTop + t.dy, g.dw, g.dhNat);
    const x0 = Math.min(t.rect[0][0], t.rect[2][0]), y0 = Math.min(t.rect[0][1], t.rect[2][1]);
    ctx.fillStyle = 'rgba(0,0,0,0.35)'; // 领子里面背光，比外面暗
    ctx.fillRect(x0, y0, Math.abs(t.rect[2][0] - x0), Math.abs(t.rect[2][1] - y0));
    ctx.restore();
  }

  let bodyHalf = null, hairHalf = null, hairLayer = null;
  const hw = Math.ceil(W / 2), hh = Math.ceil(H / 2);
  if (maskedCanvas && auto) {
    // 自动对齐为基准：双眼中点 → (W/2, EYE_Y·H)，瞳距 → IPD·W；再叠加用户微调
    const s = auto.scale * zoom;
    // 便服清除后的输出坐标系人像（已在最终位置，直接画）。对全部内置服装生效：
    // 原来的上衣从新衣服的领口和两肩清掉，就像把新衣服套在外面。
    // 高领款即使勾了「长发勿裁」也清 —— 高领是贴身穿的，领口里露出别的领子很不自然
    const cleaned = g && geoCache.get(g.variant.file) && (prefs.cut || !g.variant.fill)
      ? neckCleanCanvas(W, H, g, geoCache.get(g.variant.file)) : null;
    const clipped = g && g.clip && (prefs.cut || !g.variant.fill); // 领口截断（西装可用「长发勿裁」关闭，高领必须截）
    // 把人像按最终位置画到一个画布上；k 是缩放系数（画到半分辨率的轮廓画布上时用 0.5）
    const paintPerson = (x, k) => {
      x.save();
      if (k !== 1) x.scale(k, k);
      if (clipped) {
        x.beginPath();
        polyPath(x, g.clip);
        x.clip();
      }
      if (cleaned) {
        x.drawImage(cleaned, 0, 0);
      } else {
        x.translate(W / 2 + dx, EYE_Y * H + dy);
        x.rotate(rot * Math.PI / 180);
        x.imageSmoothingQuality = 'high';
        x.drawImage(maskedCanvas, -auto.ex * s, -auto.ey * s, photoCanvas.width * s, photoCanvas.height * s);
      }
      x.restore();
    };
    paintPerson(ctx, 1);
    // 头发层（见 neckCleanCanvas）稍后叠在衣服之上；cleaned 就是缓存里的那张
    if (cleaned && cleaned === neckCleanCache.canvas && neckCleanCache.hairLayer) hairLayer = neckCleanCache.hairLayer;
    if (g) {
      // 人像身体（不含头发层）的黑色轮廓，半分辨率：接触阴影按它来算，见下面合成衣服处
      bodyHalf = halfSilhouette(W, H, (x) => paintPerson(x, 0.5));
      if (hairLayer) hairHalf = halfSilhouette(W, H, (x) => x.drawImage(hairLayer, 0, 0, hw, hh));
    }
  }

  if (prefs.outfit === 'custom') {
    drawClothCustom(ctx, W, H);
  } else if (g) {
    const geo = geoCache.get(g.variant.file);
    // 衣服层（垫肩纹理 → V 领补色 → 贴片 → 封闭碎片补色）先画到离屏画布上：接触阴影要按它的轮廓裁剪
    const layer = document.createElement('canvas');
    layer.width = W; layer.height = H;
    const lx = layer.getContext('2d');
    if (g.pads && g.pads.length) lx.drawImage(padLayerFor(g, cloth, tintSig, W, H), 0, 0);
    if (g.fill) { // V 领补衬衫色：盖住人自己的衣领，也保证领口里不会露出底色
      lx.beginPath();
      polyPath(lx, g.fill);
      lx.fillStyle = g.variant.fill;
      lx.fill();
    }
    drawSticker(lx, cloth, g);
    if (geo && geo.fillCount) drawSticker(lx, geo.fillCanvas, g); // 贴片里封闭的透明碎片：补色层叠在贴片之上

    if (bodyHalf) {
      const garmentHalf = halfSilhouette(W, H, (x) => x.drawImage(layer, 0, 0, hw, hh));
      // 看得见的人像 = 人像减去被衣服盖住的部分，再加上叠在衣服上面的头发。两种阴影都只按它来算：
      // 人原来的上衣也还留在人像里（反正会被衣服盖住，清除时没动它），拿整个人像的轮廓去投影，
      // 衣服上就会沿着那件旧衣服的边冒出一圈圈暗带
      maskWith(bodyHalf, 'destination-out', garmentHalf, 0, 0);
      if (hairHalf) bodyHalf.getContext('2d').drawImage(hairHalf, 0, 0);
      // ① 衣服压在人身上的阴影：领口贴着脖子的那一圈，人像上紧挨衣服边缘的一条暗带（光被衣服挡住）。
      //    轮廓整体上移 1 格再外扩，阴影落在衣服边缘的上方和两侧；只画在人像上，衣服随后盖住自己那部分
      const under = softMask(garmentHalf, 2, 0, -1);
      maskWith(under, 'destination-in', bodyHalf, 0, 0);
      ctx.globalAlpha = 0.34;
      ctx.drawImage(under, 0, 0, W, H);
      ctx.globalAlpha = 1;
      ctx.drawImage(layer, 0, 0);
      // ② 人压在衣服上的阴影：头发落在肩上、脖子贴着领子。轮廓整体下移 2 格再外扩，然后挖掉人像自己 ——
      //    上移的那点正好抵消向上的外扩：人像上方不留阴影，两侧一圈窄边，下方一条宽带（光从上来）。
      //    只落在衣服上；躲在脖子后面的整块领子是人像自己占据的部分，不会被整块压暗
      const over = softMask(bodyHalf, 2, 0, 2);
      maskWith(over, 'destination-in', garmentHalf, 0, 0);
      maskWith(over, 'destination-out', bodyHalf, 0, 0);
      ctx.globalAlpha = 0.3;
      ctx.drawImage(over, 0, 0, W, H);
      ctx.globalAlpha = 1;
    } else {
      ctx.drawImage(layer, 0, 0);
    }
    if (hairLayer) ctx.drawImage(hairLayer, 0, 0); // 头发长在衣服外面：最后叠上去
  }

  if (withGuide && isBrush() && brushPos && auto) { // 笔刷圈仅预览，不进导出
    ctx.save();
    ctx.beginPath();
    ctx.arc(brushPos[0], brushPos[1], brushR() * auto.scale * zoom, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.lineWidth = Math.max(2.5, W / 150);
    ctx.stroke();
    ctx.strokeStyle = activeLayer === 'erase' ? 'rgba(255,80,80,0.95)' : 'rgba(60,210,110,0.95)';
    ctx.lineWidth = Math.max(1.2, W / 330);
    ctx.stroke();
    ctx.restore();
  }

  // ?debug=1：画出深色便服清除的关键坐标（自动化调参用）
  if (withGuide && DEBUG && g && g.variant.fill && auto && maskedCanvas) {
    const n = neckPoint(W, H), ip = IPD * W * zoom;
    const hole = geoCache.get(g.variant.file);
    if (hole) {
      const line = (y, color, label) => {
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(W * 0.3, y);
        ctx.lineTo(W * 0.7, y);
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.font = `${Math.max(7, W / 40)}px sans-serif`;
        ctx.fillText(label, W * 0.705, y + 3);
      };
      line(n.y, '#ff00ff', 'mouth');
      line(n.y + 0.42 * ip, '#00ffcc', 'yStart');
      line(g.yTop + hole.top * g.sy, '#ffcc00', 'holeTop');
      line(g.yTop + hole.bottom * g.sy, '#ff8800', 'holeBot');
      line(g.yTop, '#00ffff', 'stickerTop');
      line(g.yTop + hole.shoulderRow * g.sy, '#ffffff', 'shoulder');
    }
  }
}

// ?debug=1：暴露内部状态给自动化排查（只读；不影响正常使用）
if (DEBUG) window.__idphoto = {
  geoCache, neck: () => neckCleanCache && neckCleanCache.canvas, outfitGeom,
  hair: () => neckCleanCache && neckCleanCache.hairLayer, // 清理后单独存下的头发层（叠在衣服之上）
  // 导出尺寸下的中间层（清理后的本人画布 / 头发层），PNG 数据 URL
  layers: (W, H) => {
    const g = outfitGeom(W, H), c = neckCleanCanvas(W, H, g, geoCache.get(g.variant.file));
    return { clean: c.toDataURL('image/png'), hair: neckCleanCache.hairLayer ? neckCleanCache.hairLayer.toDataURL('image/png') : null };
  },
  ml: () => ({ ready: !!mlMasks, failed: mlFailed, busy: !!mlJob, rev: mlRev }),
  gains: () => tintMemo.gains, // 最近一次算出的贴片色温增益
  // 多类分割的置信度图，按人像同样的变换画到输出坐标，返回 PNG 数据 URL（R=头发 G=衣服 B=皮肤）
  maps: (W, H) => {
    if (!mlMasks) return null;
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const x = c.getContext('2d', { willReadFrequently: true });
    const s = auto.scale * zoom;
    const at = (img) => {
      x.setTransform(1, 0, 0, 1, 0, 0); x.clearRect(0, 0, W, H);
      x.drawImage(img, W / 2 + dx - auto.ex * s, EYE_Y * H + dy - auto.ey * s, photoCanvas.width * s, photoCanvas.height * s);
      return x.getImageData(0, 0, W, H).data;
    };
    const h = at(mlMasks.hair), cl = at(mlMasks.clothes), sk = at(mlMasks.skin);
    const out = x.createImageData(W, H);
    for (let p = 0; p < W * H; p++) { out.data[p * 4] = h[p * 4]; out.data[p * 4 + 1] = cl[p * 4]; out.data[p * 4 + 2] = sk[p * 4]; out.data[p * 4 + 3] = 255; }
    x.putImageData(out, 0, 0);
    return c.toDataURL('image/png');
  },
};

const pv = $('preview');
let rafPending = false;

function scheduleRender() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => { rafPending = false; render(); });
}

function render() {
  if (!maskedCanvas) return;
  const size = SIZES.find(s => s.id === prefs.size);
  const scale = 2; // 预览按 2 倍渲染，高分屏不发虚
  pv.width = size.w * scale;
  pv.height = size.h * scale;
  // 画布适配预览区剩余空间（单屏布局：预览区 flex 撑满，控制台多一行预览就矮一行）
  const box = $('edPreview').getBoundingClientRect();
  const cssScale = Math.min(Math.max(80, box.width - 8) / size.w, Math.max(80, box.height - 8) / size.h);
  pv.style.width = Math.round(size.w * cssScale) + 'px';
  pv.style.height = Math.round(size.h * cssScale) + 'px';
  const ctx = pv.getContext('2d');
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  compose(ctx, size.w, size.h, true);
}

window.addEventListener('resize', scheduleRender);

/* ---------- 控件显隐同步 ---------- */

function syncUI() {
  const custom = prefs.outfit === 'custom';
  const brush = isBrush();
  if (activeLayer === 'cloth' && !(custom && cloth.cutCanvas)) activeLayer = 'person';

  for (const b of $('genderSeg').querySelectorAll('button')) {
    b.classList.toggle('active', b.dataset.g === prefs.gender);
  }
  for (const b of $('gestureSeg').querySelectorAll('button')) {
    if (b.dataset.layer === 'cloth') b.hidden = !(custom && cloth.cutCanvas);
    b.classList.toggle('active', b.dataset.layer === activeLayer);
  }
  $('builtinSliders').hidden = custom || prefs.outfit === 'none' || brush;
  $('clothControls').hidden = !custom || brush;
  $('brushBar').hidden = !brush;

  $('clothTolRow').style.opacity = prefs.clothCutout && !cloth.hasAlpha ? '1' : '0.4';
  $('clothCutChk').checked = prefs.clothCutout;
  $('clothCutHint').textContent = cloth.hasAlpha ? '检测到透明底，直接使用' : '纯色背景的衣服照片会自动抠除背景';
  $('clothScale').value = Math.round(cloth.scale * 100);
  $('clothRot').value = Math.round(cloth.rot);
  const v = currentVariant();
  $('longHairChk').parentElement.hidden = !v || !v.fill; // 只有开襟西装会截断躯干
  $('longHairChk').checked = !prefs.cut;
  syncUndoBtn();
  scheduleRender(); // 控件行显隐会改变预览区高度
}

/* ---------- 预览手势：拖动 / 双指缩放旋转 / 滚轮 / 修边涂抹 ---------- */

const pointers = new Map();
let pinchBase = null;

function toExport(e) {
  const size = SIZES.find(s => s.id === prefs.size);
  const r = pv.getBoundingClientRect();
  return [(e.clientX - r.left) * size.w / r.width, (e.clientY - r.top) * size.h / r.height];
}

pv.addEventListener('pointerdown', (e) => {
  if (!maskedCanvas) return;
  e.preventDefault();
  try { pv.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (isBrush()) {
    if (strokePrev) { endStroke(); strokePrev = null; }
    if (pointers.size !== 1) return; // 双指不落笔
    beginStroke();
    const size = SIZES.find(s => s.id === prefs.size);
    const [px, py] = exportToPhoto(...toExport(e), size.w, size.h);
    paintAt(px, py, activeLayer === 'erase');
    strokePrev = [px, py];
    scheduleRender();
    return;
  }
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinchBase = {
      dist: Math.hypot(a.x - b.x, a.y - b.y),
      ang: Math.atan2(b.y - a.y, b.x - a.x),
      mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      layer: activeLayer,
      person: { zoom, dx, dy, rot },
      clothT: { scale: cloth.scale, rot: cloth.rot, dx: cloth.dx, dy: cloth.dy },
    };
  }
});
pv.addEventListener('pointermove', (e) => {
  const size = SIZES.find(s => s.id === prefs.size);
  if (isBrush()) {
    brushPos = toExport(e);
    if (pointers.has(e.pointerId) && pointers.size === 1 && strokePrev) {
      const [px, py] = exportToPhoto(brushPos[0], brushPos[1], size.w, size.h);
      const r = brushR();
      const steps = Math.max(1, Math.ceil(Math.hypot(px - strokePrev[0], py - strokePrev[1]) / (r * 0.35)));
      for (let i = 1; i <= steps; i++) { // 快速滑动时沿路径补点，不断线
        paintAt(strokePrev[0] + (px - strokePrev[0]) * i / steps, strokePrev[1] + (py - strokePrev[1]) * i / steps, activeLayer === 'erase');
      }
      strokePrev = [px, py];
    }
    scheduleRender();
    return;
  }
  if (!pointers.has(e.pointerId)) return;
  const prev = pointers.get(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const f = size.w / pv.clientWidth; // CSS 像素 → 导出像素
  if (pointers.size === 1 && !pinchBase) {
    if (activeLayer === 'cloth') {
      cloth.dx += (e.clientX - prev.x) * f;
      cloth.dy += (e.clientY - prev.y) * f;
    } else {
      dx += (e.clientX - prev.x) * f;
      dy += (e.clientY - prev.y) * f;
    }
    scheduleRender();
  } else if (pointers.size === 2 && pinchBase) {
    const [a, b] = [...pointers.values()];
    const dist = Math.hypot(a.x - b.x, a.y - b.y);
    const deg = (Math.atan2(b.y - a.y, b.x - a.x) - pinchBase.ang) * 180 / Math.PI;
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    if (pinchBase.layer === 'cloth') {
      cloth.scale = clamp(pinchBase.clothT.scale * dist / pinchBase.dist, 0.15, 3);
      cloth.rot = clamp(pinchBase.clothT.rot + deg, -45, 45);
      cloth.dx = pinchBase.clothT.dx + (mx - pinchBase.mid.x) * f;
      cloth.dy = pinchBase.clothT.dy + (my - pinchBase.mid.y) * f;
      $('clothScale').value = Math.round(cloth.scale * 100);
      $('clothRot').value = Math.round(cloth.rot);
    } else {
      zoom = clamp(pinchBase.person.zoom * dist / pinchBase.dist, 0.3, 3);
      rot = clamp(pinchBase.person.rot + deg, -45, 45);
      dx = pinchBase.person.dx + (mx - pinchBase.mid.x) * f;
      dy = pinchBase.person.dy + (my - pinchBase.mid.y) * f;
    }
    scheduleRender();
  }
});
const endPointer = (e) => {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinchBase = null;
  if (isBrush() && strokePrev && pointers.size === 0) { endStroke(); strokePrev = null; }
};
pv.addEventListener('pointerup', endPointer);
pv.addEventListener('pointercancel', endPointer);
pv.addEventListener('pointerleave', () => {
  if (isBrush()) { brushPos = null; scheduleRender(); }
});

pv.addEventListener('wheel', (e) => {
  if (!maskedCanvas) return;
  e.preventDefault();
  const k = Math.exp(-e.deltaY * 0.0012);
  if (activeLayer === 'cloth') {
    cloth.scale = clamp(cloth.scale * k, 0.15, 3);
    $('clothScale').value = Math.round(cloth.scale * 100);
  } else if (!isBrush()) {
    zoom = clamp(zoom * k, 0.3, 3);
  }
  scheduleRender();
}, { passive: false });

/* ---------- 控件渲染 ---------- */

function renderSizeChips() {
  const box = $('sizeChips');
  box.innerHTML = '';
  for (const s of SIZES) {
    const b = document.createElement('button');
    b.className = 'chip' + (s.id === prefs.size ? ' active' : '');
    b.textContent = s.label;
    b.onclick = () => { prefs.size = s.id; renderSizeChips(); scheduleRender(); savePrefs(); };
    box.appendChild(b);
  }
}

function renderBgSwatches() {
  const box = $('bgSwatches');
  box.innerHTML = '';
  for (const bg of BGS) {
    const b = document.createElement('button');
    b.className = 'swatch' + (bg.id === prefs.bg ? ' active' : '');
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = Array.isArray(bg.css) ? `linear-gradient(${bg.css[0]}, ${bg.css[1]})` : bg.css;
    b.append(dot, document.createTextNode(bg.label));
    b.onclick = () => { prefs.bg = bg.id; renderBgSwatches(); scheduleRender(); savePrefs(); };
    box.appendChild(b);
  }
}

// 服装 chips 扁平化：款式 + 颜色并成一个 chip（西装·藏蓝），不用二层选择
function renderOutfitChips() {
  const box = $('outfitChips');
  box.innerHTML = '';
  if (!['none', 'custom'].includes(prefs.outfit) && !outfitsFor(prefs.gender).some(o => o.id === prefs.outfit)) {
    prefs.outfit = 'none';
  }
  const entries = [{ o: NONE_OUTFIT, v: null, idx: 0 }, { o: CUSTOM_OUTFIT, v: null, idx: 0 }];
  for (const o of outfitsFor(prefs.gender)) {
    o.variants.forEach((v, idx) => entries.push({ o, v, idx }));
  }
  for (const e of entries) {
    const b = document.createElement('button');
    const on = prefs.outfit === e.o.id && (!e.v || prefs.variantIdx === e.idx);
    b.className = 'chip' + (on ? ' active' : '');
    b.textContent = e.v ? `${e.o.label}·${e.v.label}` : e.o.label;
    b.onclick = () => {
      prefs.outfit = e.o.id;
      prefs.variantIdx = e.v ? e.idx : 0;
      if (e.o.id === 'custom') {
        if (!cloth.img) $('clothInput').click(); // 还没有衣服图，直接弹选择
        else if (cloth.cutCanvas) activeLayer = 'cloth';
      } else {
        activeLayer = isBrush() ? activeLayer : 'person';
      }
      renderOutfitChips();
      ensureClothAndRender();
      savePrefs();
    };
    box.appendChild(b);
  }
}

/* ---------- 示例人物 ---------- */

// 照片放进 assets/demo/ 即出现在选择器（缺文件的条目自动隐藏）。
// gender / outfit / variantIdx：点一下直接配好服装出成片；shoulder：这位人物的肩线微调（%）
const DEMOS = [
  { id: 'man-cn', label: '男士·中国', file: 'demo_man_cn.jpg', gender: 'm', outfit: 'suit', variantIdx: 0 },                 // 毛衣 → 藏蓝西装
  { id: 'man-eu', label: '男士·欧美', file: 'demo_man_eu.jpg', gender: 'm', outfit: 'suit', variantIdx: 1 },    // T恤+络腮胡 → 深灰西装
  { id: 'woman-cn', label: '女士·中国', file: 'demo_woman_cn.jpg', gender: 'f', outfit: 'none' },                           // 白衬衫本身就很得体，只换底色
  { id: 'woman-eu', label: '女士·欧美', file: 'demo_woman_eu.jpg', gender: 'f', outfit: 'none' },
];

function renderDemoChips() {
  const box = $('demoChips');
  box.innerHTML = '';
  for (const d of DEMOS) {
    const b = document.createElement('button');
    b.className = 'chip';
    b.textContent = d.label;
    b.onclick = () => loadDemo(d);
    box.appendChild(b);
    fetch('./assets/demo/' + d.file, { method: 'HEAD' })
      .then(r => { if (!r.ok) b.remove(); })
      .catch(() => b.remove());
  }
}

async function loadDemo(d) {
  busy(true, '载入示例…');
  try {
    const r = await fetch('./assets/demo/' + d.file);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const blob = await r.blob();
    prefs.gender = d.gender;
    prefs.shoulder = d.shoulder || 0;
    $('shoulder').value = prefs.shoulder;
    // 当前款式在新性别下仍有效（或已有自定义衣服）就保留，否则换成示例自带的搭配
    const keep = prefs.outfit === 'custom' ? !!cloth.cutCanvas : outfitsFor(d.gender).some(o => o.id === prefs.outfit);
    if (!keep) { prefs.outfit = d.outfit; prefs.variantIdx = d.variantIdx || 0; }
    else if (prefs.outfit !== 'custom') prefs.variantIdx = d.variantIdx ?? prefs.variantIdx;
    renderOutfitChips();
    await processPhoto(blob);
    // ?download=1：自动导出成片；?post=1：POST 回开发服务器存盘（自动化测试用）
    const params = new URLSearchParams(location.search);
    setTimeout(async () => {
      await stickerReady();
      const c = exportCanvas();
      if (!c) return;
      const name = `demo_${d.id}.png`;
      if (params.get('download')) c.toBlob(b => b && downloadBlob(b, name));
      if (params.get('post')) c.toBlob(b => b && fetch('/save?name=' + name, { method: 'POST', body: b }));
    }, 600);
  } catch (e) {
    busy(false);
    show(`示例「${d.label}」加载失败：${e.message}`, 'error');
  }
}

/* ---------- 控件事件 ---------- */

$('genderSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-g]');
  if (!b) return;
  prefs.gender = b.dataset.g;
  prefs.variantIdx = 0;
  if (activeLayer === 'cloth') activeLayer = 'person';
  renderOutfitChips();
  ensureClothAndRender(); // 内含 syncUI
  savePrefs();
});

$('gestureSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-layer]');
  if (!b) return;
  activeLayer = b.dataset.layer;
  brushPos = null;
  if (isBrush()) {
    show(activeLayer === 'erase'
      ? '涂抹：擦掉多余的背景或杂物（如头发旁的墙角）'
      : '涂抹：涂回被误删的头发 / 肩膀 · 两指缩放请切回「人像」', 'ok');
  }
  syncUI();
});

$('shoulder').addEventListener('input', function () {
  prefs.shoulder = Number(this.value);
  scheduleRender(); savePrefs();
});
$('outfitW').addEventListener('input', function () {
  prefs.outfitW = Number(this.value);
  scheduleRender(); savePrefs();
});

$('longHairChk').addEventListener('change', function () {
  prefs.cut = !this.checked;
  scheduleRender(); savePrefs();
});
$('brushSize').addEventListener('input', function () {
  prefs.brush = Number(this.value);
  scheduleRender(); savePrefs();
});
$('undoBtn').onclick = undoStroke;

$('clothUploadBtn').onclick = () => $('clothInput').click();
$('clothInput').addEventListener('change', async function () {
  if (this.files && this.files[0]) {
    prefs.outfit = 'custom';
    renderOutfitChips();
    await loadClothImage(this.files[0]);
  }
  this.value = '';
});
$('clothScale').addEventListener('input', function () {
  cloth.scale = Number(this.value) / 100;
  scheduleRender();
});
$('clothRot').addEventListener('input', function () {
  cloth.rot = Number(this.value);
  scheduleRender();
});
$('clothResetBtn').onclick = () => { resetClothTransform(); syncUI(); };
$('clothCutChk').addEventListener('change', function () {
  prefs.clothCutout = this.checked;
  recutCloth(false);
});
$('clothTol').addEventListener('change', function () {
  prefs.clothTol = Number(this.value);
  recutCloth(false);
});

/* ---------- 处理管线：载入 → 分割 → 对齐 → 摆正 → 编辑器 ---------- */

async function processPhoto(source) {
  busy(true, '读取照片…');
  try {
    await loadPhotoCanvas(source);
  } catch (e) {
    busy(false);
    show('照片读取失败：' + e.message, 'error');
    return;
  }

  let segmented = false, faced = false;
  try {
    busy(true, '初始化模型…（首次约需几秒）');
    await ensureModels();
    busy(true, '人像分割…');
    await nextFrame();
    await applySegmentation();
    segmented = true;
  } catch (e) {
    maskedCanvas = photoCanvas; // 分割失败 → 保留原背景继续用
  }
  busy(true, '人脸对齐…');
  await nextFrame();
  faced = detectFace(); // 失败时也给出居中兜底的 auto
  if (segmented && faced) levelPhoto();

  zoom = 1; dx = 0; dy = 0; rot = 0;
  undoStack.length = 0;
  brushPos = null;
  personRev++; // 新照片：深色便服清除缓存失效
  photoRev++; mlMasks = null; // 新照片：头发 / 皮肤 / 衣服分割要重跑（正在跑的那次结果作废）
  activeLayer = prefs.outfit === 'custom' && cloth.cutCanvas ? 'cloth' : 'person';
  showView('Editor');
  busy(false);
  ensureClothAndRender(); // 同步控件 + 渲染，并确保当前服装贴片已加载
  if (!segmented) {
    show('抠图模型加载失败，已保留原背景（检查网络后重试）', 'error');
  } else if (!faced) {
    show('未检测到人脸，已居中放置 —— 可拖动 / 双指调整，或用「擦除」修边', 'ok');
  } else {
    show('已自动对齐 · 拖动或双指调整人像，衣服会跟着头部走', 'ok');
  }
}

/* ---------- 上传 ---------- */

$('uploadBtn').onclick = () => $('fileInput').click();
$('reuploadBtn').onclick = () => $('fileInput').click();
$('fileInput').addEventListener('change', function () {
  if (this.files && this.files[0]) processPhoto(this.files[0]);
  this.value = '';
});

/* ---------- 相机 ---------- */

async function startCamera() {
  $('camError').classList.add('hidden');
  stopCamera();
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: facing, width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false,
    });
    const video = $('camVideo');
    video.srcObject = stream;
    video.classList.toggle('mirror', facing === 'user');
    await video.play();
  } catch (e) {
    const msg = window.isSecureContext
      ? `摄像头打开失败（${e.name}）：请在弹窗中允许摄像头权限；被拒绝时可改用「相册选择」。`
      : '摄像头需要 HTTPS 环境（当前页面不是安全上下文），请用 GitHub Pages 地址访问，或改用「相册选择」。';
    $('camError').textContent = msg;
    $('camError').classList.remove('hidden');
  }
}

function stopCamera() {
  if (stream) {
    for (const t of stream.getTracks()) t.stop();
    stream = null;
  }
}

$('startCamBtn').onclick = () => { showView('Camera'); startCamera(); };
$('retakeBtn').onclick = () => { showView('Camera'); startCamera(); };
$('closeCamBtn').onclick = () => { stopCamera(); showView('Home'); };
$('flipBtn').onclick = () => {
  facing = facing === 'user' ? 'environment' : 'user';
  startCamera();
};
$('shotBtn').onclick = () => {
  const video = $('camVideo');
  if (!stream || !video.videoWidth) return;
  const c = document.createElement('canvas');
  c.width = video.videoWidth;
  c.height = video.videoHeight;
  c.getContext('2d').drawImage(video, 0, 0);
  stopCamera();
  processPhoto(c);
};

/* ---------- 导出 ---------- */

function exportCanvas() {
  if (!maskedCanvas) { show('请先拍照或选照片', 'error'); return null; }
  const size = SIZES.find(s => s.id === prefs.size);
  const c = document.createElement('canvas');
  c.width = size.w;
  c.height = size.h;
  compose(c.getContext('2d'), size.w, size.h, false); // 导出不含笔刷圈
  return c;
}

// 导出前等当前款式的贴片加载完：刚点完服装就按「下载」，贴片可能还在路上，
// 那样导出的成片里就没有这件衣服。加载失败的提示由 ensureClothAndRender 负责，这里照常导出
function stickerReady() {
  const v = currentVariant();
  return v ? loadCloth(v.file, v.softLight).catch(() => {}) : Promise.resolve();
}

function fileName(ext) {
  const s = SIZES.find(x => x.id === prefs.size);
  const bg = BGS.find(b => b.id === prefs.bg);
  return `证件照_${s.label.split(' ')[0]}_${bg.label}_${s.w}x${s.h}.${ext}`;
}

function downloadBlob(blob, name, btn) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  if (btn) flash(btn, '已下载 ✓');
}

$('downloadBtn').onclick = async function () {
  await stickerReady();
  const c = exportCanvas();
  if (c) c.toBlob(b => b && downloadBlob(b, fileName('png'), this), 'image/png');
};

$('copyBtn').onclick = async function () {
  await stickerReady();
  const c = exportCanvas();
  if (!c) return;
  navigator.clipboard.write([new ClipboardItem({ 'image/png': new Promise(r => c.toBlob(r, 'image/png')) })])
    .then(() => flash(this, '已复制 ✓'))
    .catch(e => show(`复制图片失败（${e.message}），可用「下载」代替`, 'error'));
};

// 六寸排版照：152×102mm @300DPI = 1795×1205，自动铺满 + 裁切线
$('sheetBtn').onclick = async function () {
  await stickerReady();
  const c = exportCanvas();
  if (!c) return;
  const SW = 1795, SH = 1205, margin = 28, gap = 10;
  const sheet = document.createElement('canvas');
  sheet.width = SW;
  sheet.height = SH;
  const ctx = sheet.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, SW, SH);
  const cols = Math.max(1, Math.floor((SW - 2 * margin + gap) / (c.width + gap)));
  const rows = Math.max(1, Math.floor((SH - 2 * margin + gap) / (c.height + gap)));
  const ox = (SW - (cols * c.width + (cols - 1) * gap)) / 2;
  const oy = (SH - (rows * c.height + (rows - 1) * gap)) / 2;
  for (let r = 0; r < rows; r++) {
    for (let col = 0; col < cols; col++) {
      const x = ox + col * (c.width + gap), y = oy + r * (c.height + gap);
      ctx.drawImage(c, x, y);
      ctx.strokeStyle = '#c9c9c9';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.strokeRect(x + 0.5, y + 0.5, c.width - 1, c.height - 1);
      ctx.setLineDash([]);
    }
  }
  sheet.toBlob(b => b && downloadBlob(b, `六寸排版_${cols}x${rows}.png`, this), 'image/png');
  show(`六寸相纸排了 ${cols} × ${rows} = ${cols * rows} 张，虚线为裁切线`, 'ok');
};

/* ---------- 初始化 ---------- */

(async () => {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (saved && typeof saved === 'object') {
      for (const k of Object.keys(DEFAULT_PREFS)) {
        if (typeof saved[k] === typeof DEFAULT_PREFS[k]) prefs[k] = saved[k];
      }
    }
  } catch (e) { /* 忽略损坏的存档 */ }
  if (Math.abs(prefs.shoulder) > 10) prefs.shoulder = 0; // 旧版存的是绝对肩线高度，新版是相对偏移

  $('shoulder').value = prefs.shoulder;
  $('outfitW').value = prefs.outfitW;
  $('brushSize').value = prefs.brush;
  $('clothTol').value = prefs.clothTol;
  renderSizeChips();
  renderBgSwatches();
  renderOutfitChips();
  renderDemoChips();
  syncUI();
  // ?demo=man-eu：页面打开直接载入示例人物（自动化测试 / 分享直达）
  const demoId = new URLSearchParams(location.search).get('demo');
  if (demoId) {
    const d = DEMOS.find(x => x.id === demoId);
    if (d) loadDemo(d);
  }
})();
