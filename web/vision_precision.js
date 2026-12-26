// One worker per model keeps the two MediaPipe WASM/WebGL runtimes isolated.
// Each request carries the same camera snapshot; only landmarks cross back.
(function () {
  'use strict';
  const options = {
    hands: { maxNumHands: 2, modelComplexity: 1, minDetectionConfidence: .58, minTrackingConfidence: .55, selfieMode: false },
    pose: { modelComplexity: 0, smoothLandmarks: true, enableSegmentation: false, minDetectionConfidence: .48, minTrackingConfidence: .5 }
  };
  function makeModel(name, receive) {
    const Model = name === 'hands' ? Hands : Pose;
    const model = new Model({ locateFile: file => '/vendor/' + name + '/' + file });
    // The Pi's worker GPU path can return empty hand detections without
    // throwing. Keep both networks on the independently verified CPU path.
    model.setOptions({ ...options[name], useCpuInference: true });
    model.onResults(receive);
    return model;
  }
  if (typeof document === 'undefined') {
    const name = self.name;
    const dir = '/vendor/' + name + '/';
    self.createMediapipeSolutionsPackedAssets = { locateFile: file => dir + file };
    // The legacy worker loader also passes model binaries to importScripts.
    // Only execute JS. MediaPipe fetches the selected .tflite via setOptions.
    const load = self.importScripts.bind(self);
    self.importScripts = (...urls) => load(...urls.filter(url => !url.endsWith('.tflite')));
    load(dir + name + '.js');
    let result;
    const model = makeModel(name, ({ image, ...data }) => {
      result = data;
      image?.close?.();
    });
    // The pinned Hands 0.4 / Pose 0.5 SDK creates a worker GL context
    // but, unlike its Window path, omits the reference used to upload frames.
    let ready;
    function initialize() {
      if (!ready) ready = model.initialize().then(() => {
        const solution = model.h;
        if (!solution.K) solution.K = solution.m.getContext('webgl2') || solution.m.getContext('webgl');
        if (!solution.K) throw new Error('WebGL unavailable');
      });
      return ready;
    }
    self.onmessage = async ({ data: image }) => {
      try {
        result = null;
        const start = performance.now();
        await initialize();
        await model.send({ image });
        self.postMessage({ result, ms: Math.round(performance.now() - start) });
      } catch (error) {
        self.postMessage({ error: String(error) });
      } finally { image.close(); }
    };
    return;
  }
  const workerURL = new URL(document.currentScript.src);
  workerURL.searchParams.set('engine', 'dual-cpu-1');
  function predictor(name, parallel) {
    if (!parallel) {
      let result;
      const model = makeModel(name, data => { result = data; });
      return {
        async infer(image) {
          result = null;
          const start = performance.now();
          await model.send({ image });
          return { result, ms: Math.round(performance.now() - start) };
        },
        close() { model.close?.(); }
      };
    }
    const worker = new Worker(workerURL, { name });
    let pending, failure;
    function finish(error, data) {
      if (error) failure = error;
      if (!pending) return;
      clearTimeout(pending.timer);
      if (error) pending.reject(error); else pending.resolve(data);
      pending = null;
    }
    worker.onmessage = ({ data }) => finish(data.error && new Error(data.error), data);
    worker.onerror = event => {
      event.preventDefault();
      finish(new Error(event.message || name + ' worker unavailable'));
    };
    return {
      async infer(image) {
        const bitmap = await createImageBitmap(image);
        if (failure) { bitmap.close(); throw failure; }
        return new Promise((resolve, reject) => {
          pending = { resolve, reject, timer: setTimeout(() => finish(new Error(name + ' timeout')), 12000) };
          try { worker.postMessage(bitmap, [bitmap]); }
          catch (error) { bitmap.close(); finish(error); }
        });
      },
      close() { worker.terminate(); finish(new Error('stopped')); }
    };
  }
  const V = VisionMath;
  const names = ['拇指', '食指', '中指', '无名指', '小指'];
  const source = document.createElement('canvas');
  const context = source.getContext('2d');
  const filters = new Map(), histories = new Map();
  const storageKey = 'robotarm.hand-calibration.v1';
  let hands, pose, busy = false, handResult, poseResult;
  let lockedSide = null, lastSideSeen = 0, fpsStart = performance.now(), fpsCount = 0;
  let calibration = {}, capture = null, latest = null, lastCommand = 0;
  const ui = Object.fromEntries(['handSide', 'handQuality', 'fingerMeasurements', 'wristFlex', 'wristDeviation', 'wristQuality', 'calibrationStatus'].map(id => [id, $(id)]));
  ui.fingerMeasurements.innerHTML = names.map((name, i) => '<tr><td>' + name + '</td>' + [0, 1, 2].map(j => '<td id="finger' + i + 'joint' + j + '">--</td>').join('') + '</tr>').join('');
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || '{}');
    for (const side of ['left', 'right']) {
      const entry = saved[side];
      if (!entry || typeof entry !== 'object') continue;
      calibration[side] = {};
      for (const key of ['open', 'closed']) {
        if (Array.isArray(entry[key]) && entry[key].length === 5 && entry[key].every(x => Number.isFinite(x) && x >= 0 && x <= 180)) calibration[side][key] = entry[key];
      }
      if (entry.wrist && ['flex', 'deviation'].every(key => Number.isFinite(entry.wrist[key]) && Math.abs(entry.wrist[key]) <= 90)) calibration[side].wrist = entry.wrist;
      if (Array.isArray(entry.jointZero) && entry.jointZero.length === 5 && entry.jointZero.every(row => Array.isArray(row) && row.length === 3 && row.every(value => value === null || Number.isFinite(value) && value >= 0 && value <= 180))) calibration[side].jointZero = entry.jointZero;
    }
    const preferred = localStorage.getItem('robotarm.hand-side');
    if (['auto', 'left', 'right'].includes(preferred)) ui.handSide.value = preferred;
    else if (calibration.left || calibration.right) ui.handSide.value = calibration.left ? 'left' : 'right';
  } catch (_) { calibration = {}; }

  function showCalibration() {
    const side = ui.handSide.value;
    const entry = calibration[side];
    const steps = [['open', '张手'], ['closed', '握拳'], ['wrist', '腕中立位']];
    const saved = steps.filter(([key]) => entry?.[key]).map(([, label]) => label);
    ui.calibrationStatus.textContent = saved.length
      ? (side === 'left' ? '左手' : '右手') + '已标定 ' + saved.length + '/3　' + saved.join('、')
      : '依次完成三项标定，每个姿势保持约 3 秒。';
  }
  showCalibration();
  function smooth(key, value, now) {
    if (!Number.isFinite(value)) return null;
    const responsive = key.startsWith('wrist') || key.startsWith('body');
    if (!filters.has(key)) { filters.set(key, new V.OneEuro(responsive ? 2.4 : 1.5)); histories.set(key, []); }
    const history = histories.get(key);
    if (responsive) {
      const filter = filters.get(key);
      if (filter.time !== null && now - filter.time > .25) filter.time = null;
      return filter.update(value, now);
    }
    if (filters.get(key).time !== null && now - filters.get(key).time > .6) history.length = 0;
    history.push(value); if (history.length > 3) history.shift();
    return filters.get(key).update(V.median(history), now);
  }
  const sides = ['left', 'right'];
  const palette = { left: '#35edff', right: '#ffb75f' };
  let arms = {}, visibleHands = {};
  function imageDistance(a, b) {
    return Math.hypot((a.x - b.x) * source.width / source.height, a.y - b.y);
  }
  function readArm(side) {
    const image = poseResult?.poseLandmarks, world = poseResult?.poseWorldLandmarks;
    const indices = side === 'left' ? [11, 13, 15] : [12, 14, 16];
    const keys = ['shoulder', 'elbow', 'wrist'];
    const [shoulder, elbow, wrist] = indices.map((i, j) => {
      const pt = image?.[i];
      // Hysteresis applies only to a freshly detected point, never to a held coordinate.
      const prior = arms[side]?.[keys[j]];
      if (!V.finitePoint(pt) || !V.finitePoint(world?.[i]) || pt.visibility < (prior ? .34 : .45) ||
          !Number.isFinite(pt.visibility) || pt.x < -.02 || pt.x > 1.02 || pt.y < -.02 || pt.y > 1.02) return null;
      return { image: pt, world: world[i] };
    });
    const upper = !!(shoulder && elbow && imageDistance(shoulder.image, elbow.image) > .035);
    const lower = !!(elbow && wrist && imageDistance(elbow.image, wrist.image) > .035);
    return { shoulder, elbow, wrist, upper, lower };
  }
  function matchHands() {
    const matches = {};
    const candidates = (handResult?.multiHandLandmarks || []).map((image, index) => {
      if (image?.length !== 21 || !image.every(V.finitePoint)) return null;
      const label = handResult.multiHandedness?.[index];
      // MediaPipe Hands assumes a mirrored camera; the console uses raw video.
      const side = label?.label === 'Left' ? 'right' : label?.label === 'Right' ? 'left' : null;
      const distance = s => arms[s].wrist ? imageDistance(image[0], arms[s].wrist.image) : Infinity;
      const left = distance('left'), right = distance('right');
      const nearest = Math.min(left, right);
      const anchored = nearest < .19 && Math.abs(left - right) > .04;
      const assigned = anchored ? left < right ? 'left' : 'right' : side;
      if (!assigned) return null;
      return { image, world: handResult.multiHandWorldLandmarks?.[index], side: assigned,
        score: label?.score || 0, priority: anchored ? 2 - nearest : label?.score || 0 };
    }).filter(Boolean);
    // Two detections can claim the same side during occlusion. Do not invent
    // a hand on the opposite side or feed the same wrist to both arms.
    for (const hand of candidates.sort((a, b) => b.priority - a.priority)) {
      if (!matches[hand.side]) matches[hand.side] = hand;
    }
    return matches;
  }
  function selectSide(now) {
    const preference = ui.handSide.value;
    let selected = preference;
    if (preference === 'auto') {
      if (visibleHands[lockedSide] || (lockedSide && now - lastSideSeen < .8)) selected = lockedSide;
      else selected = Object.values(visibleHands).sort((a,b) => b.score - a.score)[0]?.side ||
        sides.find(side => arms[side].upper || arms[side].lower) || null;
    }
    if (selected !== lockedSide) { filters.clear(); histories.clear(); }
    lockedSide = selected;
    if (visibleHands[selected]) lastSideSeen = now;
    return selected;
  }
  function bodyTargets(arm) {
    const targets = {};
    if (!arm) return targets;
    const { shoulder, elbow, wrist, upper, lower } = arm;
    if (upper) {
      const s = shoulder.image, e = elbow.image;
      targets[7] = V.clamp(90 + Math.atan2(e.x - s.x, e.y - s.y) * 180 / Math.PI, 0, 180);
      targets[8] = V.clamp(90 + (s.y - e.y) * 180, 0, 180);
    }
    if (lower) {
      const e = elbow.image, w = wrist.image;
      targets[10] = V.clamp(90 + Math.atan2(w.y - e.y, w.x - e.x) * 180 / Math.PI, 0, 180);
    }
    if (upper && lower) {
      const angle = V.angle(shoulder.world, elbow.world, wrist.world);
      if (angle !== null) targets[9] = 180 - angle;
      targets[11] = V.clamp(90 + (wrist.image.z - shoulder.image.z) * 300, 0, 180);
    }
    return targets;
  }
  function trackingSummary(side) {
    const { upper, lower } = arms[side];
    const arm = upper && lower ? '手臂' : upper ? '上臂' : lower ? '前臂' : '';
    const hand = visibleHands[side] ? '手' : '';
    return [arm, hand].filter(Boolean).join(' + ') || '未检测';
  }
  function draw() {
    const canvas = el.canvas, box = canvas.getBoundingClientRect();
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.round(box.width * ratio)), height = Math.max(1, Math.round(box.height * ratio));
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    const ctx = canvas.getContext('2d');
    const scale = Math.min(box.width / source.width, box.height / source.height);
    const frameWidth = source.width * scale, frameHeight = source.height * scale;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, box.width, box.height);
    ctx.translate((box.width - frameWidth) / 2, (box.height - frameHeight) / 2);
    // Draw the frame used by both models, so the skeleton and image share a timestamp.
    ctx.drawImage(source, 0, 0, frameWidth, frameHeight);
    ctx.lineWidth = Math.max(2, frameWidth / 245);
    ctx.lineCap = 'round';
    const line = (a, b) => {
      ctx.beginPath(); ctx.moveTo(a.x * frameWidth, a.y * frameHeight);
      ctx.lineTo(b.x * frameWidth, b.y * frameHeight); ctx.stroke();
    };
    const dot = (point, radius) => {
      ctx.beginPath(); ctx.arc(point.x * frameWidth, point.y * frameHeight, radius, 0, Math.PI * 2);
      ctx.fill(); ctx.stroke();
    };
    for (const side of sides) {
      const arm = arms[side], hand = visibleHands[side];
      const { shoulder, elbow, wrist, upper, lower } = arm;
      const size = Math.max(2, frameWidth / 250);
      ctx.strokeStyle = palette[side]; ctx.fillStyle = '#0b1f32';
      ctx.lineWidth = size * 1.6;
      if (upper) line(shoulder.image, elbow.image);
      if (lower) line(elbow.image, wrist.image);
      ctx.lineWidth = size;
      if (upper) dot(shoulder.image, size * 2.2);
      if (upper || lower) dot(elbow.image, size * 2.2);
      if (lower) dot(wrist.image, size * 2);
      if (hand) {
        const points = hand.image;
        for (const chain of [[0,1,2,3,4],[0,5,6,7,8],[5,9,10,11,12],[9,13,14,15,16],[13,17,18,19,20],[0,17]]) {
          for (let i = 1; i < chain.length; i++) line(points[chain[i-1]], points[chain[i]]);
        }
        ctx.fillStyle = palette[side]; ctx.strokeStyle = '#092235'; ctx.lineWidth = 1;
        for (const point of points) dot(point, size * 1.6);
      }
      const anchor = lower || upper ? elbow.image : hand?.image[0];
      if (!anchor) continue;
      const bend = upper && lower ? V.bend(shoulder.world, elbow.world, wrist.world) : null;
      const label = (side === 'left' ? 'L' : 'R') + (bend === null ? '' : ' ' + Math.round(bend) + '°');
      ctx.font = 'bold 14px sans-serif';
      const labelWidth = Math.ceil(ctx.measureText(label).width) + 14;
      const x = V.clamp(anchor.x * frameWidth + 10, 0, frameWidth - labelWidth);
      const y = V.clamp(anchor.y * frameHeight - 10, 0, frameHeight - 21);
      ctx.fillStyle = '#071222dc'; ctx.fillRect(x, y, labelWidth, 20);
      ctx.fillStyle = palette[side];
      ctx.fillText(label, x + 7, y + 15);
    }
  }
  const format = value => Number.isFinite(value) ? value.toFixed(1) + '°' : '--';
  function gauge(id, angle) {
    const arc = $(id + 'Arc');
    $(id).textContent = format(angle);
    arc.style.visibility = Number.isFinite(angle) ? 'visible' : 'hidden';
    arc.style.strokeDasharray = Math.min(90, Math.abs(angle || 0)) + ' 91';
    arc.style.transform = angle < 0 ? 'scaleX(-1)' : '';
  }
  function calibrationBusy(active) {
    app.calibrating = active;
    for (const id of ['calibrateOpen', 'calibrateClosed', 'calibrateWrist']) $(id).disabled = active;
    document.querySelectorAll('.mode-button').forEach(button => { button.disabled = active; });
    ui.handSide.disabled = active;
    $('clearCalibration').disabled = active;
    ui.calibrationStatus.classList.toggle('busy', active);
    refreshControls();
  }
  function finishCalibration(message) {
    capture = null; calibrationBusy(false); ui.calibrationStatus.textContent = message; log(message);
  }
  function collect(now) {
    if (!capture) return;
    if (now < capture.started) return;
    const valid = latest && latest.side === capture.side && (capture.kind === 'wrist' ? latest.wrist : latest.curls.every(Number.isFinite));
    const age = now - capture.started;
    if (valid && age >= .5) {
      capture.samples.push(capture.kind === 'wrist' ? [latest.wrist.flex, latest.wrist.deviation] : latest.curls.slice());
      if (capture.kind === 'open') capture.joints.push(latest.joints);
    }
    ui.calibrationStatus.textContent = '请保持' + { open: '张手', closed: '握拳', wrist: '腕中立位' }[capture.kind] + '，有效帧 ' + capture.samples.length + '（跟随已暂停）';
    if (age < 2.6 || capture.samples.length < 8 && age < 6) return;
    if (capture.samples.length < 8) { finishCalibration('标定失败：有效帧不足，请完整露出同侧手和前臂后重试'); return; }
    const columns = capture.samples[0].map((_, index) => capture.samples.map(row => row[index]));
    const values = columns.map(V.stableMedian);
    if (values.some(value => value === null)) { finishCalibration('标定失败：姿态变化过大，请保持不动后重试'); return; }
    const entry = calibration[capture.side] || {};
    if (capture.kind === 'closed' && values.some((value, index) => value - entry.open[index] < 20)) {
      finishCalibration('标定失败：部分手指弯曲幅度不足，请完整握拳后重试'); return;
    }
    if (capture.kind === 'wrist') entry.wrist = { flex: values[0], deviation: values[1] };
    else entry[capture.kind] = values;
    if (capture.kind === 'open') {
      if (entry.closed && entry.closed.some((value, index) => value - values[index] < 20)) delete entry.closed;
      entry.jointZero = Array.from({ length: 5 }, (_, i) => Array.from({ length: 3 }, (_, j) => i === 0 && j === 2 ? null : V.median(capture.joints.map(sample => sample[i][j]))));
    }
    calibration[capture.side] = entry;
    try { localStorage.setItem(storageKey, JSON.stringify(calibration)); localStorage.setItem('robotarm.hand-side', capture.side); }
    catch (_) { log('浏览器未允许保存标定；本次会话仍然有效'); }
    filters.clear(); histories.clear();
    const next = capture.kind === 'open' ? entry.closed ? '握拳范围仍有效，请继续腕中立位标定' : '请继续握拳标定' : capture.kind === 'closed' ? '可继续标定腕中立位，或点击“视觉”恢复跟随' : '点击“视觉”恢复跟随';
    finishCalibration('标定已保存（' + (capture.side === 'left' ? '左手' : '右手') + '）；' + next);
  }
  function process(now) {
    arms = { left: readArm('left'), right: readArm('right') };
    visibleHands = matchHands();
    const side = selectSide(now);
    const hand = visibleHands[side], arm = arms[side];
    draw();
    const values = Array(12).fill(null);
    let fingerData = null, wristData = null;
    let reason = '等待完整手部关键点';
    if (hand) {
      const palmPixels = Math.hypot((hand.image[5].x - hand.image[17].x) * source.width, (hand.image[5].y - hand.image[17].y) * source.height);
      const contained = hand.image.every(p => p.x > -.02 && p.x < 1.02 && p.y > -.02 && p.y < 1.02);
      if (palmPixels < 25) reason = '手部过小，请靠近摄像头';
      else if (!contained) reason = '手指超出画面，请完整入镜';
      else {
        fingerData = V.fingers(hand.world);
        reason = fingerData ? (hand.side === 'left' ? '左手' : '右手') + ' · 三维估计 · ' + (calibration[hand.side] && calibration[hand.side].jointZero ? '相对张手零位' : '未标定零位') : '等待手部三维坐标';
      }
      const entry = calibration[hand.side];
      if (fingerData) {
        for (let i = 0; i < 5; i++) values[i] = V.mapCurl(smooth('curl' + i, fingerData[i].curl, now), entry, i);
      }
      // Partial fingertip occlusion must not suppress a visible palm and forearm.
      const palmVisible = [0, 5, 9, 17].every(i => {
        const pt = hand.image[i];
        return pt.x >= 0 && pt.x <= 1 && pt.y >= 0 && pt.y <= 1;
      });
      if (arm.lower && palmVisible && palmPixels >= 25 && imageDistance(hand.image[0], arm.wrist.image) < .19) {
        wristData = V.wrist(hand.world, arm.elbow.world, arm.wrist.world, side);
        if (wristData) {
          const zero = entry && entry.wrist || { flex: 0, deviation: 0 };
          const flex = smooth('wristFlex', wristData.flex, now) - zero.flex;
          const deviation = smooth('wristDeviation', wristData.deviation, now) - zero.deviation;
          values[5] = V.clamp(90 + deviation, 0, 180); values[6] = V.clamp(90 + flex, 0, 180);
          gauge('wristFlex', flex); gauge('wristDeviation', deviation);
          ui.wristQuality.textContent = '相对前臂的估计角；' + (entry && entry.wrist ? '已标定中立位' : '建议标定中立位');
        }
      }
    }
    for (let i = 0; i < 5; i++) for (let j = 0; j < 3; j++) {
      const value = fingerData && fingerData[i].joints[j];
      const entry = hand && calibration[hand.side];
      const zero = entry && entry.jointZero && entry.jointZero[i][j] || 0;
      const cell = $('finger' + i + 'joint' + j);
      cell.textContent = format(Number.isFinite(value) ? smooth('joint' + i + '_' + j, value, now) - zero : null);
      cell.classList.toggle('missing', !Number.isFinite(value));
    }
    if (!wristData) {
      gauge('wristFlex', null); gauge('wristDeviation', null);
      ui.wristQuality.textContent = '请让同侧肘、腕、手掌同时入镜';
    }
    ui.handQuality.textContent = reason;
    const body = bodyTargets(arm);
    for (const [index, value] of Object.entries(body)) values[Number(index)] = smooth('body' + index, value, now);
    latest = fingerData || wristData ? {
      side, curls: fingerData?.map(finger => finger.curl) || Array(5).fill(null),
      joints: fingerData?.map(finger => finger.joints), wrist: wristData
    } : null;
    collect(now);
    if (app.mode === 'vision') setVisionAngles(values);
    else { app.detectedAngles = values; renderAngles(); }
    const hasTarget = values.some(Number.isFinite);
    el.trackingValue.textContent = '左  ' + trackingSummary('left');
    $('rightTracking').textContent = '右  ' + trackingSummary('right');
    if (!arm?.lower && !arm?.upper) {
      ui.wristQuality.textContent = '请后退一些，让脸、双肩、肘和手掌同时入镜';
    } else if (!wristData && fingerData) {
      ui.wristQuality.textContent = !arm.lower ? '请露出同侧肘部和手腕' : '请让手与前臂平直，避免手腕遮挡';
    }
    if (app.mode === 'vision' && !app.paused && now - lastCommand >= .05) {
      sendFrame(hasTarget ? STATE.FOLLOW : STATE.HOLD); lastCommand = now;
    }
    fpsCount++;
    const elapsed = performance.now() - fpsStart;
    if (elapsed >= 800) { el.fpsMetric.textContent = (fpsCount * 1000 / elapsed).toFixed(1); fpsStart = performance.now(); fpsCount = 0; }
    window.visionPrecision = { side: lockedSide, fingers: fingerData, wrist: wristData, targets: values, tracks: sides.map(s => ({ side: s, hand: !!visibleHands[s], upper: arms[s].upper, lower: arms[s].lower })), quality: reason, capture: capture && capture.kind, processedFrames: (window.visionPrecision && window.visionPrecision.processedFrames || 0) + 1 };
  }
  let generation = 0, parallel = false, lastResult = 0, lastFrame = -1;
  let frameNo = 0, callbackId = null, warningAt = -Infinity;
  let lastActive = 0, nextInference = 0;
  function configure(useWorkers) {
    hands?.close(); pose?.close();
    parallel = useWorkers;
    hands = predictor('hands', parallel);
    pose = predictor('pose', parallel);
  }
  async function run() {
    if (!app.cameraOn || busy || el.camera.readyState < 2 || lastFrame === frameNo) return;
    if (performance.now() < nextInference) return;
    busy = true;
    const token = generation;
    const started = performance.now();
    lastFrame = frameNo;
    try {
      const { videoWidth: width, videoHeight: height } = el.camera;
      if (!width || !height) return;
      if (source.width !== width || source.height !== height) { source.width = width; source.height = height; }
      context.drawImage(el.camera, 0, 0, width, height);
      // The main-thread fallback shares SDK globals, so initialise in sequence.
      const [h, p] = parallel ? await Promise.all([hands.infer(source), pose.infer(source)]) :
        [await hands.infer(source), await pose.infer(source)];
      if (!app.cameraOn || token !== generation) return;
      const elapsed = performance.now() - started;
      if (elapsed > 400) return; // Never drive from model warmup or a stalled frame.
      handResult = h.result;
      poseResult = p.result;
      lastResult = performance.now();
      process(started / 1000);
      // Keep polling for re-entry without running the Pi flat out in an empty scene.
      if (window.visionPrecision.tracks.some(t => t.hand || t.upper || t.lower)) lastActive = lastResult;
      nextInference = started + (lastResult - lastActive > 1200 && !capture ? 200 : 40);
      Object.assign(window.visionPrecision, {
        backend: parallel ? 'workers' : 'main', costMs: Math.round(elapsed), modelMs: [h.ms, p.ms]
      });
    } catch (error) {
      if (token !== generation || !app.cameraOn) return;
      if (parallel) {
        console.warn('worker fallback:', error.message);
        configure(false);
        log('当前浏览器改用兼容识别模式');
      } else if (started - warningAt > 3000) {
        warningAt = started;
        log('三维识别异常：' + error.message);
      }
    } finally {
      busy = false;
      if (app.cameraOn && lastFrame !== frameNo && el.camera.readyState >= 2) run();
    }
  }
  // One in flight, no queue. Video callbacks indicate new decoded frames even
  // when a render takes longer than the camera interval.
  function onFrame() {
    if (!app.cameraOn) return;
    if (el.camera.requestVideoFrameCallback) {
      frameNo++;
      callbackId = el.camera.requestVideoFrameCallback(onFrame);
    } else {
      frameNo = el.camera.currentTime;
      callbackId = requestAnimationFrame(onFrame);
    }
    run();
  }
  function start() {
    if (callbackId !== null || !app.cameraOn) return;
    if (typeof Hands === 'undefined' || typeof Pose === 'undefined') {
      log('手部或姿态模型未加载，请刷新页面');
      return;
    }
    if (!hands) {
      try { configure(!!(window.Worker && window.OffscreenCanvas && window.createImageBitmap)); }
      catch (error) {
        try { configure(false); } catch (_) { log('手部或姿态模型未加载，请刷新页面'); return; }
      }
    }
    fpsStart = lastActive = performance.now(); fpsCount = 0; lastFrame = -1;
    nextInference = 0;
    log('正在加载双手和手臂识别模型');
    onFrame();
  }
  setInterval(() => {
    if (!app.cameraOn) return;
    const now = performance.now();
    if (lastResult && now - lastResult > 500) {
      resetMeasurements();
      el.canvas.width = 0;
      el.trackingValue.textContent = '等待新帧';
      el.fpsMetric.textContent = '--';
      if (app.mode === 'vision') sendFrame(STATE.HOLD);
    }
    if (capture && now / 1000 - capture.started > 6.2) finishCalibration('标定已取消，请重新入镜后重试');
  }, 150);
  function begin(kind) {
    if (capture) return;
    if (!latest || (kind === 'wrist' ? !latest.wrist : !latest.curls.every(Number.isFinite))) { finishCalibration('暂不能标定：请先让完整手部入镜；腕标定还需要同侧手肘'); return; }
    if (kind === 'closed' && !(calibration[latest.side] && calibration[latest.side].open)) { finishCalibration('暂不能标定：请先完成张手标定，再进行握拳标定'); return; }
    app.paused = true; sendFrame(STATE.HOLD);
    ui.handSide.value = latest.side;
    capture = { kind, side: latest.side, started: performance.now() / 1000, samples: [], joints: [] };
    calibrationBusy(true);
    ui.calibrationStatus.textContent = '正在采集' + (latest.side === 'left' ? '左手' : '右手') + '标定，请保持姿势约 3 秒，等候保存提示';
  }
  $('calibrateOpen').addEventListener('click', () => begin('open'));
  $('calibrateClosed').addEventListener('click', () => begin('closed'));
  $('calibrateWrist').addEventListener('click', () => begin('wrist'));
  $('clearCalibration').addEventListener('click', () => {
    calibration = {}; capture = null; filters.clear(); histories.clear();
    calibrationBusy(false);
    try { localStorage.removeItem(storageKey); } catch (_) {}
    ui.calibrationStatus.textContent = '标定已清除，请重新张手、握拳和设置腕中立位';
  });
  function resetMeasurements() {
    generation++; lastResult = 0;
    if (capture) finishCalibration('标定已取消，未收到有效画面');
    arms = {}; visibleHands = {};
    latest = null;
    $('rightTracking').textContent = '右  --';
    el.trackingValue.textContent = '左  --';
    window.visionPrecision = null;
    filters.clear(); histories.clear(); lockedSide = null;
    ui.fingerMeasurements.querySelectorAll('td[id]').forEach(cell => {
      cell.textContent = '--'; cell.classList.add('missing');
    });
    gauge('wristFlex', null); gauge('wristDeviation', null);
    ui.handQuality.textContent = '等待三维手部关键点';
    ui.wristQuality.textContent = '让同侧手肘、手腕和手掌同时入镜';
    app.detectedAngles.fill(null);
    renderAngles();
  }
  resetMeasurements();
  el.camera.addEventListener('capturestop', () => {
    if (el.camera.cancelVideoFrameCallback) el.camera.cancelVideoFrameCallback(callbackId);
    else cancelAnimationFrame(callbackId);
    callbackId = null;
    resetMeasurements();
  });
  ui.handSide.addEventListener('change', () => {
    resetMeasurements();
    lastSideSeen = 0;
    showCalibration();
    try { localStorage.setItem('robotarm.hand-side', ui.handSide.value); } catch (_) {}
  });
  el.camera.addEventListener('loadeddata', start);
})();
