(function () {
  'use strict';
  const V = VisionMath;
  const names = ['拇指', '食指', '中指', '无名指', '小指'];
  const source = document.createElement('canvas');
  const context = source.getContext('2d');
  const filters = new Map(), histories = new Map();
  const storageKey = 'robotarm.hand-calibration.v1';
  let hands, pose, running = false, busy = false, handResult, poseResult;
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
    else if (Object.keys(calibration).length === 1) ui.handSide.value = Object.keys(calibration)[0];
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
    if (!filters.has(key)) { filters.set(key, new V.OneEuro()); histories.set(key, []); }
    const history = histories.get(key);
    if (filters.get(key).time !== null && now - filters.get(key).time > .6) history.length = 0;
    history.push(value); if (history.length > 3) history.shift();
    return filters.get(key).update(V.median(history), now);
  }
  function bodySide(side, requireShoulder = false) {
    const image = poseResult && poseResult.poseLandmarks;
    const world = poseResult && poseResult.poseWorldLandmarks;
    const indices = side === 'right' ? [12, 14, 16] : [11, 13, 15];
    if (!image || !world || indices.slice(requireShoulder ? 0 : 1).some(i => !V.finitePoint(world[i]) || (image[i].visibility || 0) < .65)) return null;
    return { shoulder: world[indices[0]], elbow: world[indices[1]], wrist: world[indices[2]], image, indices };
  }
  function imageDistance(a, b) {
    return Math.hypot((a.x - b.x) * source.width / source.height, a.y - b.y);
  }
  function candidates() {
    const imageHands = handResult && handResult.multiHandLandmarks || [];
    const worldHands = handResult && handResult.multiHandWorldLandmarks || [];
    const labels = handResult && handResult.multiHandedness || [];
    return imageHands.map((image, index) => {
      const label = labels[index] || {};
      // Hands labels assume mirrored input. This page processes unmirrored video.
      let side = label.label === 'Left' ? 'right' : 'left';
      const associations = ['left', 'right'].map(candidate => {
        const body = bodySide(candidate);
        return { side: candidate, distance: body ? imageDistance(image[0], body.image[body.indices[2]]) : Infinity };
      }).sort((a, b) => a.distance - b.distance);
      if (associations[0].distance < .16 && associations[1].distance - associations[0].distance > .035) side = associations[0].side;
      return { image, world: worldHands[index], side, score: label.score || 0 };
    });
  }
  function selectHand(now) {
    let available = candidates();
    const preferred = ui.handSide.value;
    if (preferred !== 'auto') available = available.filter(hand => hand.side === preferred);
    let selected = lockedSide && available.find(hand => hand.side === lockedSide);
    if (!selected && preferred === 'auto' && lockedSide && now - lastSideSeen < .8) return null;
    if (!selected) selected = available.sort((a, b) => b.score - a.score)[0];
    if (selected) {
      if (lockedSide !== selected.side) { filters.clear(); histories.clear(); }
      lockedSide = selected.side; lastSideSeen = now;
    }
    return selected || null;
  }
  function bodyTargets(side) {
    const body = bodySide(side, true);
    if (!body) return {};
    const p = body.image, [s, e, w] = body.indices;
    const angle = V.angle(body.shoulder, body.elbow, body.wrist);
    return {
      7: V.clamp(90 + Math.atan2(p[e].x - p[s].x, p[e].y - p[s].y) * 180 / Math.PI, 0, 180),
      8: V.clamp(90 + (p[s].y - p[e].y) * 180, 0, 180),
      9: angle === null ? null : 180 - angle,
      10: V.clamp(90 + Math.atan2(p[w].y - p[e].y, p[w].x - p[e].x) * 180 / Math.PI, 0, 180),
      11: V.clamp(90 + (p[w].z - p[s].z) * 300, 0, 180)
    };
  }
  function outputSide() {
    if (lockedSide) return lockedSide;
    if (ui.handSide.value !== 'auto') return ui.handSide.value;
    return bodySide('right', true) ? 'right' : bodySide('left', true) ? 'left' : null;
  }
  function draw(hand) {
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
    const side = outputSide();
    const body = side && bodySide(side);
    if (body) {
      ctx.strokeStyle = '#ffbb66';
      const links = [[body.indices[1], body.indices[2]]];
      if ((body.image[body.indices[0]].visibility || 0) >= .65) links.push([body.indices[0], body.indices[1]]);
      for (const [a, b] of links) {
        ctx.beginPath(); ctx.moveTo(body.image[a].x * frameWidth, body.image[a].y * frameHeight);
        ctx.lineTo(body.image[b].x * frameWidth, body.image[b].y * frameHeight); ctx.stroke();
      }
    }
    if (!hand) return;
    const points = hand.image;
    ctx.strokeStyle = '#35edff'; ctx.fillStyle = '#c4fbff';
    for (const chain of [[0,1,2,3,4],[0,5,6,7,8],[5,9,10,11,12],[9,13,14,15,16],[13,17,18,19,20],[0,17]]) {
      for (let i = 1; i < chain.length; i++) {
        const a = points[chain[i - 1]], b = points[chain[i]];
        ctx.beginPath(); ctx.moveTo(a.x * frameWidth, a.y * frameHeight); ctx.lineTo(b.x * frameWidth, b.y * frameHeight); ctx.stroke();
      }
    }
    const radius = ctx.lineWidth * 1.55;
    ctx.lineWidth = 1.5; ctx.strokeStyle = '#087b99';
    for (const point of points) {
      ctx.beginPath(); ctx.arc(point.x * frameWidth, point.y * frameHeight, radius, 0, Math.PI * 2);
      ctx.fill(); ctx.stroke();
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
    const hand = selectHand(now);
    draw(hand);
    const values = Array(12).fill(null);
    let fingerData = null, wristData = null;
    let reason = '等待完整手部关键点';
    if (hand) {
      const palmPixels = Math.hypot((hand.image[5].x - hand.image[17].x) * source.width, (hand.image[5].y - hand.image[17].y) * source.height);
      const contained = hand.image.every(p => p.x > -.02 && p.x < 1.02 && p.y > -.02 && p.y < 1.02);
      if (palmPixels < 32) reason = '手部过小，请靠近摄像头';
      else if (!contained) reason = '手指超出画面，请完整入镜';
      else {
        fingerData = V.fingers(hand.world);
        reason = fingerData ? (hand.side === 'left' ? '左手' : '右手') + ' · 三维估计 · ' + (calibration[hand.side] && calibration[hand.side].jointZero ? '相对张手零位' : '未标定零位') : '等待手部三维坐标';
      }
      if (fingerData) {
        const entry = calibration[hand.side];
        for (let i = 0; i < 5; i++) values[i] = V.mapCurl(smooth('curl' + i, fingerData[i].curl, now), entry, i);
        const body = bodySide(hand.side);
        if (body && imageDistance(hand.image[0], body.image[body.indices[2]]) < .16) wristData = V.wrist(hand.world, body.elbow, body.wrist, hand.side);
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
    const side = outputSide();
    const body = side && bodyTargets(side);
    if (body) for (const [index, value] of Object.entries(body)) values[Number(index)] = smooth('body' + index, value, now);
    latest = fingerData ? { side: hand.side, curls: fingerData.map(finger => finger.curl), joints: fingerData.map(finger => finger.joints), wrist: wristData } : null;
    collect(now);
    if (app.mode === 'vision') setVisionAngles(values);
    else { app.detectedAngles = values; renderAngles(); }
    const hasTarget = values.some(Number.isFinite);
    el.trackingValue.textContent = fingerData ? wristData ? 'HAND + WRIST' : 'HAND' : hasTarget ? 'ARM' : 'NO TARGET';
    if (app.mode === 'vision' && !app.paused && now - lastCommand >= .05) {
      sendFrame(hasTarget ? STATE.FOLLOW : STATE.HOLD); lastCommand = now;
    }
    fpsCount++;
    const elapsed = performance.now() - fpsStart;
    if (elapsed >= 800) { el.fpsMetric.textContent = (fpsCount * 1000 / elapsed).toFixed(1); fpsStart = performance.now(); fpsCount = 0; }
    window.visionPrecision = { side: lockedSide, fingers: fingerData, wrist: wristData, targets: values, quality: reason, capture: capture && capture.kind, processedFrames: (window.visionPrecision && window.visionPrecision.processedFrames || 0) + 1 };
  }
  async function run() {
    if (!running) return;
    if (capture && (!app.cameraOn || performance.now() / 1000 - capture.started > 6.2)) finishCalibration('标定已取消：摄像头未持续返回有效帧，请重新入镜后重试');
    if (app.cameraOn && el.camera.readyState >= 2 && !busy) {
      busy = true;
      try {
        const width = el.camera.videoWidth, height = el.camera.videoHeight;
        if (source.width !== width || source.height !== height) { source.width = width; source.height = height; }
        context.drawImage(el.camera, 0, 0, width, height);
        const now = performance.now() / 1000;
        const stream = app.cameraStream;
        await hands.send({ image: source });
        await pose.send({ image: source });
        if (app.cameraOn && stream === app.cameraStream) process(now);
      } catch (error) { log('三维识别异常：' + error.message); }
      busy = false;
    }
    requestAnimationFrame(run);
  }
  function start() {
    fpsCount = 0; fpsStart = performance.now();
    if (running) return;
    if (typeof Hands === 'undefined' || typeof Pose === 'undefined') { log('手部或姿态模型脚本未加载，请检查网络后刷新'); return; }
    hands = new Hands({ locateFile: file => '/vendor/hands/' + file });
    hands.setOptions({ maxNumHands: 2, modelComplexity: 1, minDetectionConfidence: .7, minTrackingConfidence: .7, selfieMode: false });
    hands.onResults(results => { handResult = results; });
    pose = new Pose({ locateFile: file => '/vendor/pose/' + file });
    pose.setOptions({ modelComplexity: 0, smoothLandmarks: true, enableSegmentation: false, minDetectionConfidence: .6, minTrackingConfidence: .7 });
    pose.onResults(results => { poseResult = results; });
    running = true; fpsStart = performance.now(); fpsCount = 0;
    log('三维手部与前臂模型加载中');
    requestAnimationFrame(run);
  }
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
    if (capture) finishCalibration('标定已取消，摄像头已停止');
    latest = null;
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
  el.camera.addEventListener('capturestop', resetMeasurements);
  ui.handSide.addEventListener('change', () => {
    resetMeasurements();
    lastSideSeen = 0;
    showCalibration();
    try { localStorage.setItem('robotarm.hand-side', ui.handSide.value); } catch (_) {}
  });
  el.camera.addEventListener('loadeddata', start);
})();
