(function () {
  var model = null;
  var running = false;
  var busy = false;
  var previous = Array(12).fill(90);
  var lastSend = 0;
  var fpsFrames = 0;
  var fpsStarted = performance.now();

  function clamp(value, low, high) {
    return Math.max(low, Math.min(high, value));
  }

  function angle3(a, b, c) {
    var ab = [a.x - b.x, a.y - b.y, (a.z || 0) - (b.z || 0)];
    var cb = [c.x - b.x, c.y - b.y, (c.z || 0) - (b.z || 0)];
    var dot = ab[0] * cb[0] + ab[1] * cb[1] + ab[2] * cb[2];
    var den = Math.sqrt((ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2) *
      (cb[0] ** 2 + cb[1] ** 2 + cb[2] ** 2));
    if (den < 0.000001) return 180;
    return Math.acos(clamp(dot / den, -1, 1)) * 180 / Math.PI;
  }

  function handAngles(points) {
    var fingers = [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12],
      [13, 14, 15, 16], [17, 18, 19, 20]];
    var target = {};
    fingers.forEach(function (chain, index) {
      var fingerAngle = angle3(points[chain[0]], points[chain[1]], points[chain[2]]);
      target[index] = clamp((180 - fingerAngle) * 2, 0, 180);
    });
    var roll = Math.atan2(points[17].y - points[5].y, points[17].x - points[5].x) * 180 / Math.PI;
    target[5] = clamp(90 + roll, 0, 180);
    target[6] = clamp(90 + (points[9].y - points[0].y) * 180, 0, 180);
    return target;
  }

  function armAngles(pose, rightSide) {
    var shoulderIndex = rightSide ? 12 : 11;
    var elbowIndex = rightSide ? 14 : 13;
    var wristIndex = rightSide ? 16 : 15;
    var shoulder = pose[shoulderIndex];
    var elbow = pose[elbowIndex];
    var wrist = pose[wristIndex];
    if (!shoulder || !elbow || !wrist) return {};
    if ((shoulder.visibility || 0) < 0.45 || (elbow.visibility || 0) < 0.45 || (wrist.visibility || 0) < 0.45) return {};
    var shoulderYaw = Math.atan2(elbow.x - shoulder.x, elbow.y - shoulder.y) * 180 / Math.PI;
    var shoulderPitch = (shoulder.y - elbow.y) * 180 + 90;
    var elbowFlex = angle3(shoulder, elbow, wrist);
    var forearmRoll = Math.atan2(wrist.y - elbow.y, wrist.x - elbow.x) * 180 / Math.PI;
    var endPosture = (wrist.z - shoulder.z) * 300 + 90;
    return {
      7: clamp(90 + shoulderYaw, 0, 180),
      8: clamp(shoulderPitch, 0, 180),
      9: clamp(180 - elbowFlex, 0, 180),
      10: clamp(90 + forearmRoll, 0, 180),
      11: clamp(endPosture, 0, 180)
    };
  }

  function mergeTargets(results) {
    var target = {};
    var pose = results.poseLandmarks;
    var rightVisibility = pose ? (pose[12].visibility || 0) + (pose[14].visibility || 0) : 0;
    var leftVisibility = pose ? (pose[11].visibility || 0) + (pose[13].visibility || 0) : 0;
    var rightSide = rightVisibility >= leftVisibility;
    var hand = rightSide ? results.rightHandLandmarks : results.leftHandLandmarks;
    if (!pose && !hand) hand = results.leftHandLandmarks;
    if (hand) Object.assign(target, handAngles(hand));
    var arm = {};
    if (pose) {
      arm = armAngles(pose, rightSide);
      Object.assign(target, arm);
    }
    return { target: target, hasHand: !!hand, hasArm: Object.keys(arm).length > 0 };
  }

  function drawResults(results) {
    var canvas = el.canvas;
    var box = canvas.getBoundingClientRect();
    var ratio = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(box.width * ratio));
    canvas.height = Math.max(1, Math.round(box.height * ratio));
    var ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, box.width, box.height);
    var hand = results.rightHandLandmarks || results.leftHandLandmarks;
    var pose = results.poseLandmarks;
    ctx.lineWidth = 1.5;
    if (pose) {
      var poseLinks = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16]];
      ctx.strokeStyle = 'rgba(227,164,90,.8)';
      poseLinks.forEach(function (link) {
        var a = pose[link[0]], b = pose[link[1]];
        if (!a || !b) return;
        ctx.beginPath(); ctx.moveTo(a.x * box.width, a.y * box.height);
        ctx.lineTo(b.x * box.width, b.y * box.height); ctx.stroke();
      });
    }
    if (hand) {
      var xy = hand.map(function (point) { return [point.x * box.width, point.y * box.height]; });
      var links = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8],
        [0, 9], [9, 10], [10, 11], [11, 12], [0, 13], [13, 14], [14, 15], [15, 16],
        [0, 17], [17, 18], [18, 19], [19, 20], [5, 9], [9, 13], [13, 17]];
      ctx.strokeStyle = 'rgba(88,214,205,.9)';
      links.forEach(function (link) {
        ctx.beginPath(); ctx.moveTo(xy[link[0]][0], xy[link[0]][1]);
        ctx.lineTo(xy[link[1]][0], xy[link[1]][1]); ctx.stroke();
      });
      xy.forEach(function (point) {
        ctx.beginPath(); ctx.fillStyle = '#58d6cd'; ctx.arc(point[0], point[1], 2.4, 0, Math.PI * 2); ctx.fill();
      });
    }
  }

  function onResults(results) {
    if (!app.cameraOn) return;
    fpsFrames += 1;
    var elapsed = performance.now() - fpsStarted;
    if (elapsed > 500) {
      el.fpsMetric.textContent = String(Math.round(fpsFrames * 1000 / elapsed));
      fpsFrames = 0; fpsStarted = performance.now();
    }
    var merged = mergeTargets(results);
    var hasTarget = merged.hasHand || merged.hasArm;
    if (hasTarget) {
      drawResults(results);
      el.trackingValue.textContent = merged.hasHand && merged.hasArm ? 'HAND + ARM' : (merged.hasHand ? 'HAND' : 'ARM');
      previous = app.angles.map(function (value, index) {
        return merged.target[index] === undefined ? value : value + 0.3 * (merged.target[index] - value);
      });
      if (app.mode === 'vision' && !app.paused) setAngles(previous);
    } else {
      el.trackingValue.textContent = 'NO TARGET';
      el.canvas.getContext('2d').clearRect(0, 0, el.canvas.width, el.canvas.height);
    }
    var now = performance.now();
    if (app.mode === 'vision' && !app.paused && now - lastSend > 50) {
      sendFrame(hasTarget ? STATE.FOLLOW : STATE.HOLD);
      lastSend = now;
    }
  }

  async function runFrames() {
    if (!running) return;
    if (app.cameraOn && el.camera.readyState >= 2 && model && !busy) {
      busy = true;
      try { await model.send({ image: el.camera }); }
      catch (error) { log('手臂识别异常：' + error.message); }
      busy = false;
    }
    requestAnimationFrame(runFrames);
  }

  function startTracking() {
    if (running) return;
    if (typeof Holistic === 'undefined') {
      log('MediaPipe Holistic 未加载，请检查网络后刷新页面');
      el.trackingValue.textContent = 'MODEL OFFLINE';
      return;
    }
    try {
      model = new Holistic({ locateFile: function (file) {
        return 'https://cdn.jsdelivr.net/npm/@mediapipe/holistic@0.5.1675471629/' + file;
      }});
      model.setOptions({
        modelComplexity: 0, smoothLandmarks: true, enableSegmentation: false,
        smoothSegmentation: false, refineFaceLandmarks: false,
        minDetectionConfidence: 0.6, minTrackingConfidence: 0.6
      });
      model.onResults(onResults);
      running = true;
      log('MediaPipe Holistic 已初始化，等待识别结果');
      requestAnimationFrame(runFrames);
    } catch (error) {
      log('识别模型初始化失败：' + error.message);
      el.trackingValue.textContent = 'MODEL ERROR';
    }
  }

  el.camera.addEventListener('loadeddata', startTracking);
})();
