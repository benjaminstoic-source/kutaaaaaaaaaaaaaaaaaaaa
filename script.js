(function(){
"use strict";

/* =======================================================================
   CONFIG — tune gesture sensitivity here.
   All distances are normalized against hand size unless noted "px" (pixels
   in the internal canvas coordinate space, which matches the camera's
   native resolution).
   ======================================================================= */
const CONFIG = {
  // Pinch = distance(thumb_tip, index_tip) / distance(wrist, middle_finger_mcp).
  // This normalization makes the threshold roughly independent of how far
  // your hand is from the camera. Smaller value = fingers closer together.
  PINCH_START:   0.40,   // must drop BELOW this to register a new pinch
  PINCH_RELEASE: 0.60,   // must rise ABOVE this to release the pinch
  // ^ The gap between START and RELEASE is the "hysteresis band". Jitter
  //   that stays inside the band is ignored, so trembling fingers near the
  //   threshold won't cause rapid pinch/unpinch flicker.

  // How many of the 4 non-thumb fingers must be "curled" (tip closer to
  // wrist than its pip knuckle is to the wrist) to count as a fist.
  FIST_CURL_COUNT: 3,

  // Two-hand rectangle stability check (used to "lock" the box):
  STABILITY_TOLERANCE_PX: 22,  // allowed drift per corner before the hold timer resets
  HOLD_DURATION_MS: 1800,      // how long the box must stay within tolerance to lock

  MIN_BOX_SIZE_PX: 70,         // ignore accidental tiny boxes

  // Matching detected hands frame-to-frame to stable "slots" (so the left
  // rectangle corner doesn't jump between hands). Distance is normalized
  // (0-1 image space).
  HAND_MATCH_MAX_DIST: 0.35,

  // A hand must be tracked for this many consecutive frames before its
  // gestures (pinch/fist) are trusted. Filters out one-or-two-frame "ghost"
  // hand detections that would otherwise register as a spurious extra pinch.
  MIN_STABLE_FRAMES: 4,

  // Film grain strength (0 = none, ~25 = fairly heavy). Applied as random
  // +/- noise per color channel per pixel.
  GRAIN_AMOUNT: 16,

  COUNTDOWN_STEP_MS: 800,
  PUZZLE_MAX_DIM_PX: 420,
  SUCCESS_OVERLAY_MS: 1400
};

/* =======================================================================
   DOM refs
   ======================================================================= */
const video = document.getElementById('video');
const canvas = document.getElementById('stageCanvas');
const ctx = canvas.getContext('2d', {willReadFrequently:true});
const stageEl = document.getElementById('stage');
const statusPill = document.getElementById('statusPill');
const photoCounterEl = document.getElementById('photoCounter');
const clickBtn = document.getElementById('clickBtn');
const countdownEl = document.getElementById('countdownEl');
const flashEl = document.getElementById('flashEl');
const puzzleOverlay = document.getElementById('puzzleOverlay');
const puzzleGrid = document.getElementById('puzzleGrid');
const successOverlay = document.getElementById('successOverlay');
const viewToggleBtn = document.getElementById('viewToggleBtn');
const resetBtn = document.getElementById('resetBtn');
const downloadBtn = document.getElementById('downloadBtn');
const stripFrame = document.getElementById('stripFrame');
const stripTitle = document.getElementById('stripTitle');
const themeButtons = document.querySelectorAll('.theme-btn');

// offscreen "clean" canvas — always holds the current mirrored video frame
// with NO overlays drawn on it, so captures are guaranteed spoiler/skeleton-free.
const cleanCanvas = document.createElement('canvas');
const cctx = cleanCanvas.getContext('2d');

const APP_NAME = "PINCH & PRINT";

/* =======================================================================
   Small math helpers
   ======================================================================= */
function dist(a,b){ return Math.hypot(a.x-b.x, a.y-b.y); }
function mid(a,b){ return { x:(a.x+b.x)/2, y:(a.y+b.y)/2 }; }
function clampByte(v){ return v<0?0:(v>255?255:v); }

function landmarkToScreen(lm){
  return { x: canvas.width - lm.x*canvas.width, y: lm.y*canvas.height };
}
function getCanvasDisplayTransform(){
  const rect = canvas.getBoundingClientRect();
  const iw = canvas.width || 1, ih = canvas.height || 1;
  const isCover = stageEl.classList.contains('compact');
  const scale = isCover ? Math.max(rect.width/iw, rect.height/ih)
                        : Math.min(rect.width/iw, rect.height/ih);
  const drawW = iw*scale, drawH = ih*scale;
  return { scale, offsetX: rect.left + (rect.width-drawW)/2, offsetY: rect.top + (rect.height-drawH)/2 };
}
function canvasPointToClient(px,py){
  const t = getCanvasDisplayTransform();
  return { x: t.offsetX + px*t.scale, y: t.offsetY + py*t.scale };
}
function clientPointInRect(pt, rect){
  return pt.x>=rect.left && pt.x<=rect.right && pt.y>=rect.top && pt.y<=rect.bottom;
}
function rectFromPoints(p1,p2){
  const x = Math.min(p1.x,p2.x), y = Math.min(p1.y,p2.y);
  const w = Math.abs(p1.x-p2.x), h = Math.abs(p1.y-p2.y);
  return {x,y,w,h,x2:x+w,y2:y+h};
}

function pinchNormDist(lm){
  const dPinch = dist(lm[4], lm[8]);
  const dScale = dist(lm[0], lm[9]) || 0.0001;
  return dPinch/dScale;
}
function isFist(lm){
  const wrist = lm[0];
  const tips = [8,12,16,20], pips = [6,10,14,18];
  let curled = 0;
  for(let i=0;i<4;i++){
    if(dist(lm[tips[i]],wrist) < dist(lm[pips[i]],wrist)) curled++;
  }
  return curled >= CONFIG.FIST_CURL_COUNT;
}

let trackedHands = [null,null];
function updateTrackedHands(rawLandmarks){
  const detections = rawLandmarks.map(lm=>({landmarks:lm, wrist:lm[0]}));
  const used = new Set();
  const next = [null,null];
  for(let slot=0; slot<2; slot++){
    const prev = trackedHands[slot];
    if(!prev) continue;
    let bestIdx=-1, bestDist=Infinity;
    detections.forEach((d,i)=>{
      if(used.has(i)) return;
      const dd = dist(d.wrist, prev.wrist);
      if(dd<bestDist){ bestDist=dd; bestIdx=i; }
    });
    if(bestIdx!==-1 && bestDist<CONFIG.HAND_MATCH_MAX_DIST){
      used.add(bestIdx);
      next[slot] = { landmarks: detections[bestIdx].landmarks, wrist: detections[bestIdx].wrist, pinchActive: prev.pinchActive||false, wasFist: prev.wasFist||false, framesSeen: (prev.framesSeen||0)+1 };
    }
  }
  for(let i=0;i<detections.length;i++){
    if(used.has(i)) continue;
    const emptySlot = next.findIndex(s=>s===null);
    if(emptySlot!==-1){
      next[emptySlot] = { landmarks:detections[i].landmarks, wrist:detections[i].wrist, pinchActive:false, wasFist:false, framesSeen:1 };
      used.add(i);
    }
  }
  trackedHands = next;
}
function updateHandGestures(){
  trackedHands.forEach(h=>{
    if(!h) return;
    h.justPinched = false; h.justReleased = false; h.justFisted = false;
    if(h.framesSeen < CONFIG.MIN_STABLE_FRAMES){
      h.screenPinch = landmarkToScreen(mid(h.landmarks[4], h.landmarks[8]));
      h.screenWrist = landmarkToScreen(h.landmarks[0]);
      return;
    }
    const d = pinchNormDist(h.landmarks);
    if(!h.pinchActive && d < CONFIG.PINCH_START){ h.pinchActive = true; h.justPinched = true; }
    else if(h.pinchActive && d > CONFIG.PINCH_RELEASE){ h.pinchActive = false; h.justReleased = true; }
    const f = isFist(h.landmarks);
    h.justFisted = f && !h.wasFist;
    h.wasFist = f;
    h.screenPinch = landmarkToScreen(mid(h.landmarks[4], h.landmarks[8]));
    h.screenWrist = landmarkToScreen(h.landmarks[0]);
  });
}

let appState = 'idle';
let photoCount = 0;
let box = null;
let lockedBox = null;
let stableAnchor = null;
const savedPhotos = [];
function setStatus(text){ statusPill.textContent = text; }
function refreshCounter(){ photoCounterEl.textContent = `${photoCount} / 3`; }
function updateStability(p1,p2){
  const now = performance.now();
  if(!stableAnchor){ stableAnchor = {p1,p2,start:now}; return; }
  if(dist(p1,stableAnchor.p1) > CONFIG.STABILITY_TOLERANCE_PX || dist(p2,stableAnchor.p2) > CONFIG.STABILITY_TOLERANCE_PX){
    stableAnchor = {p1,p2,start:now}; return;
  }
  const heldMs = now - stableAnchor.start;
  if(heldMs >= CONFIG.HOLD_DURATION_MS){ tryLockBox(p1,p2); }
  else { setStatus(`Hold steady… ${Math.max(0, Math.ceil((CONFIG.HOLD_DURATION_MS-heldMs)/100)/10)}s`); }
}
function tryLockBox(p1,p2){
  const r = rectFromPoints(p1,p2);
  if(r.w < CONFIG.MIN_BOX_SIZE_PX || r.h < CONFIG.MIN_BOX_SIZE_PX){ stableAnchor = null; return; }
  lockedBox = r; box = lockedBox; appState = 'locked'; stableAnchor = null; clickBtn.classList.add('show'); setStatus('Locked — pinch Click, make a fist, or tap it');
}
function handleIdleOrDrawing(){
  if(photoCount >= 3){ appState='done'; setStatus('Strip complete — download it!'); box=null; return; }
  const h0 = trackedHands[0], h1 = trackedHands[1];
  if(h0 && h1 && h0.pinchActive && h1.pinchActive){
    appState = 'drawing';
    box = rectFromPoints(h0.screenPinch, h1.screenPinch);
    if(box.w < CONFIG.MIN_BOX_SIZE_PX || box.h < CONFIG.MIN_BOX_SIZE_PX){ setStatus('Pinch both hands further apart…'); }
    else { updateStability(h0.screenPinch, h1.screenPinch); }
  } else {
    if(appState==='drawing'){ setStatus('Box cancelled — pinch both hands to retry'); }
    appState = 'idle'; box = null; stableAnchor = null;
    if(appState==='idle' && photoCount<3) setStatus('Show two pinching hands to draw a box');
  }
}
function handleLocked(){
  for(const h of trackedHands){
    if(!h) continue;
    if(h.justPinched){
      const cp = canvasPointToClient(h.screenPinch.x, h.screenPinch.y);
      if(clientPointInRect(cp, clickBtn.getBoundingClientRect())){ triggerCapture(); return; }
    }
    if(h.justFisted){ triggerCapture(); return; }
  }
}
function triggerCapture(){
  if(appState!=='locked') return;
  appState = 'countdown'; clickBtn.classList.remove('show'); startCountdown();
}
function startCountdown(){
  let n = 3; countdownEl.textContent = n; countdownEl.style.display = 'flex'; setStatus('Get ready…');
  const iv = setInterval(()=>{ n--; if(n>0){ countdownEl.textContent = n; } else { clearInterval(iv); countdownEl.style.display = 'none'; doCapture(); } }, CONFIG.COUNTDOWN_STEP_MS);
}
function playShutterSound(){
  try{
    const ac = new (window.AudioContext||window.webkitAudioContext)();
    const dur = 0.09;
    const buf = ac.createBuffer(1, ac.sampleRate*dur, ac.sampleRate);
    const data = buf.getChannelData(0);
    for(let i=0;i<data.length;i++){
      const t = i/data.length;
      data[i] = (Math.random()*2-1) * Math.pow(1-t, 3);
    }
    const src = ac.createBufferSource(); src.buffer = buf;
    const gain = ac.createGain(); gain.gain.value = 0.5;
    src.connect(gain).connect(ac.destination);
    src.start();
    const osc = ac.createOscillator(); osc.type='square'; osc.frequency.value=180;
    const og = ac.createGain(); og.gain.setValueAtTime(0.15, ac.currentTime);
    og.gain.exponentialRampToValueAtTime(0.001, ac.currentTime+0.05);
    osc.connect(og).connect(ac.destination);
    osc.start(); osc.stop(ac.currentTime+0.06);
  }catch(e){}
}
function flashScreen(){ flashEl.classList.remove('flashing'); void flashEl.offsetWidth; flashEl.classList.add('flashing'); }
function doCapture(){
  appState = 'capturing'; flashScreen(); playShutterSound();
  const b = lockedBox;
  const x = Math.max(0, Math.round(b.x)), y = Math.max(0, Math.round(b.y));
  const w = Math.min(cleanCanvas.width - x, Math.round(b.w));
  const h = Math.min(cleanCanvas.height - y, Math.round(b.h));
  const shot = document.createElement('canvas');
  shot.width = w; shot.height = h;
  shot.getContext('2d').drawImage(cleanCanvas, x, y, w, h, 0, 0, w, h);
  applyFilmEffect(shot);
  box = null;
  setupPuzzle(shot);
}
function applyFilmEffect(canvasEl){
  const c = canvasEl.getContext('2d');
  const w = canvasEl.width, h = canvasEl.height;
  const tmp = document.createElement('canvas'); tmp.width=w; tmp.height=h;
  tmp.getContext('2d').drawImage(canvasEl,0,0);
  c.filter = 'grayscale(1) contrast(1.18) brightness(1.04)';
  c.drawImage(tmp,0,0);
  c.filter = 'none';
  const imgData = c.getImageData(0,0,w,h);
  const d = imgData.data;
  for(let i=0;i<d.length;i+=4){
    const n = (Math.random()-0.5) * CONFIG.GRAIN_AMOUNT;
    d[i]   = clampByte(d[i]+n);
    d[i+1] = clampByte(d[i+1]+n);
    d[i+2] = clampByte(d[i+2]+n);
  }
  c.putImageData(imgData,0,0);
  const cx=w/2, cy=h/2, minDim=Math.min(w,h);
  const grad = c.createRadialGradient(cx,cy,minDim*0.42, cx,cy,minDim*0.92);
  grad.addColorStop(0,'rgba(0,0,0,0)');
  grad.addColorStop(1,'rgba(0,0,0,0.32)');
  c.globalCompositeOperation = 'multiply';
  c.fillStyle = grad;
  c.fillRect(0,0,w,h);
  c.globalCompositeOperation = 'source-over';
}
let puzzleState = null;
function setupPuzzle(photoCanvas){
  appState = 'puzzle';
  puzzleGrid.querySelectorAll('.puzzle-tile').forEach(t=>t.remove());
  const srcW = photoCanvas.width, srcH = photoCanvas.height;
  const availW = Math.max(160, stageEl.clientWidth - 60);
  const availH = Math.max(160, stageEl.clientHeight - 90);
  const maxDim = Math.min(CONFIG.PUZZLE_MAX_DIM_PX, availW, availH);
  const scale = maxDim / Math.max(srcW, srcH);
  const gridW = Math.round(srcW*scale), gridH = Math.round(srcH*scale);
  const tileW = gridW/3, tileH = gridH/3;
  puzzleGrid.style.width = gridW+'px';
  puzzleGrid.style.height = gridH+'px';
  const dataUrl = photoCanvas.toDataURL('image/png');
  let order = [0,1,2,3,4,5,6,7,8];
  do { shuffleArray(order); } while(isIdentity(order));
  const tileEls = order.map((originalIndex, slot)=>{
    const el = document.createElement('div');
    el.className = 'puzzle-tile';
    el.style.width = tileW+'px';
    el.style.height = tileH+'px';
    el.style.backgroundImage = `url(${dataUrl})`;
    el.style.backgroundSize = `${gridW}px ${gridH}px`;
    const oc = originalIndex % 3, orow = Math.floor(originalIndex/3);
    el.style.backgroundPosition = `-${oc*tileW}px -${orow*tileH}px`;
    el.dataset.original = originalIndex;
    positionTile(el, slot, tileW, tileH);
    puzzleGrid.appendChild(el);
    return el;
  });
  puzzleState = { order, tileEls, photoCanvas, srcW, srcH, gridW, gridH, tileW, tileH, activeDrag:null };
  puzzleOverlay.classList.add('show');
  setStatus('Pinch a tile and drag it onto another to swap');
}
function positionTile(el, slot, tileW, tileH){
  const col = slot % 3, row = Math.floor(slot/3);
  el.style.left = (col*tileW)+'px';
  el.style.top = (row*tileH)+'px';
  el.dataset.slot = slot;
}
function shuffleArray(arr){
  for(let i=arr.length-1;i>0;i--){
    const j = Math.floor(Math.random()*(i+1));
    [arr[i],arr[j]] = [arr[j],arr[i]];
  }
}
function isIdentity(arr){ return arr.every((v,i)=>v===i); }

function init(){
  console.log('Init placeholder – load MediaPipe Hands and start camera');
}
init();
})();