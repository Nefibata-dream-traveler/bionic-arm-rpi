const JOINTS = [
  { name: '拇指', group: 'finger' }, { name: '食指', group: 'finger' },
  { name: '中指', group: 'finger' }, { name: '无名指', group: 'finger' },
  { name: '小指', group: 'finger' }, { name: '腕部旋转', group: 'wrist' },
  { name: '腕部俯仰', group: 'wrist' }, { name: '肩部旋转', group: 'arm' },
  { name: '肩部抬升', group: 'arm' }, { name: '肘部运动', group: 'arm' },
  { name: '前臂旋转', group: 'arm' }, { name: '末端姿态', group: 'arm' }
];
const STATE = { FOLLOW: 'follow', HOLD: 'hold', CENTER: 'center', ESTOP: 'estop' };
const app = {
  angles: Array(12).fill(90), detectedAngles: Array(12).fill(null), calibrating: false, mode: 'vision', socket: null, status: null,
  sequence: 0, pending: new Map(), paused: true,
  cameraStream: null, cameraOn: false, cameraPending: false, sentFrames: 0, logs: []
};
const $ = id => document.getElementById(id);
const el = Object.fromEntries([
  'connectButton', 'connectLabel', 'connectionLabel', 'stateDot', 'serialMetric', 'serialDetail',
  'camera', 'cameraFallback', 'cameraButton', 'cameraLabel', 'cameraChip', 'trackingValue',
  'cameraTime', 'frameCounter', 'centerButton', 'armButton', 'resetButton', 'estopButton',
  'systemBadge', 'logList', 'clearLogButton', 'latencyMetric', 'fpsMetric', 'jointMetric',
  'motionValue', 'footerClock', 'fingerJoints', 'wristJoints', 'armJoints', 'outputDetail'
].map(id => [id, $(id)]));
el.canvas = $('landmarkCanvas');

function clockText() { return new Date().toLocaleTimeString('zh-CN', { hour12: false }); }
function log(message) {
  app.logs.unshift({ time: clockText(), message });
  app.logs = app.logs.slice(0, 20);
  el.logList.replaceChildren(...app.logs.map(item => {
    const row = document.createElement('div');
    row.className = 'log-entry';
    for (const [className, text] of [['log-time', item.time], ['log-message', item.message]]) {
      const span = document.createElement('span');
      span.className = className; span.textContent = text; row.appendChild(span);
    }
    return row;
  }));
}
function setConnection(online) {
  el.stateDot.classList.toggle('online', online);
  el.connectionLabel.textContent = online ? '已连接' : '离线';
  el.connectLabel.textContent = online ? '断开树莓派' : '连接树莓派';
  el.serialMetric.textContent = online ? 'ONLINE' : 'OFFLINE';
  el.serialDetail.textContent = online ? 'WebSocket → I²C' : '服务未连接';
  if (!online) {
    app.status = null;
    el.jointMetric.textContent = '0';
    el.latencyMetric.textContent = '--';
    el.systemBadge.textContent = 'OFFLINE';
  }
  refreshControls();
}
function refreshControls() {
  const status = app.status;
  el.armButton.disabled = !status || status.estopped;
  el.armButton.textContent = status && status.armed ? '关闭输出' : '使能';
  el.centerButton.disabled = !status || !status.armed || status.estopped;
  el.resetButton.disabled = !status || !status.estopped || !!status.fault;
  document.querySelectorAll('[data-joint]').forEach(input => {
    const joint = status && status.joints[Number(input.dataset.joint)];
    input.disabled = !joint || !joint.enabled || !status.armed || status.estopped || app.mode !== 'manual' || app.calibrating;
    if (joint) {
      input.min = app.mode === 'vision' ? 0 : joint.min_deg;
      input.max = app.mode === 'vision' ? 180 : joint.max_deg;
      input.title = app.mode === 'vision' ? '识别映射角；下方为经过机械限位的指令，均非舵机位置反馈' : joint.enabled ? '目标角度，非位置反馈' : '此通道尚未启用';
    }
  });
}
function updateStatus(status) {
  const previous = app.status;
  app.status = status;
  if (!status.armed || status.estopped) app.paused = true;
  el.systemBadge.textContent = status.dry_run ? 'DRY RUN / ' + status.state.toUpperCase() : status.state.toUpperCase();
  el.systemBadge.style.color = status.estopped ? 'var(--red)' : 'var(--green)';
  el.jointMetric.textContent = String(status.armed ? status.enabled_channels.length : 0);
  el.outputDetail.textContent = status.dry_run ? '模拟输出 · 无硬件连接' : '已配置通道 · 无位置反馈';
  const labels = { disarmed: '输出关闭', follow: '跟随', hold: '保持', center: '回中', estop: '急停锁定' };
  el.motionValue.textContent = labels[status.state] || status.state;
  if (status.estopped && (!previous || !previous.estopped)) log('急停已锁定，需释放硬件急停并复位');
  if (status.fault && (!previous || previous.fault !== status.fault)) log('硬件错误：' + status.fault);
  refreshControls();
  renderAngles();
}
function sendCommand(command, angles) {
  return new Promise((resolve, reject) => {
    if (!app.socket || app.socket.readyState !== WebSocket.OPEN) {
      reject(new Error('请先连接树莓派')); return;
    }
    const id = app.sequence++ % 2147483648;
    const timeout = setTimeout(() => {
      app.pending.delete(id);
      reject(new Error('树莓派响应超时，已断开连接'));
      if (app.socket) app.socket.close();
    }, 1500);
    app.pending.set(id, { resolve, reject, timeout, start: performance.now() });
    app.socket.send(JSON.stringify({ id, command, angles }));
  });
}
async function sendFrame(command) {
  if (!app.status || !app.status.armed || app.status.estopped) return;
  if (command === STATE.FOLLOW && (app.paused || app.calibrating)) return;
  if (app.pending.size >= 2) return;
  try {
    await sendCommand(command, command === STATE.FOLLOW ? app.angles : undefined);
  } catch (error) { log(error.message); }
}
function connectPi() {
  if (app.socket) { app.socket.close(); return; }
  if (!/^https?:$/.test(location.protocol)) { log('请从树莓派服务打开此页面'); return; }
  const socket = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  app.socket = socket;
  el.connectButton.disabled = true;
  socket.onopen = () => { el.connectButton.disabled = false; setConnection(true); log('已连接树莓派，点击使能后才输出 PWM'); };
  socket.onmessage = event => {
    const data = JSON.parse(event.data);
    updateStatus(data);
    const request = app.pending.get(data.id);
    if (request) {
      clearTimeout(request.timeout); app.pending.delete(data.id);
      el.latencyMetric.textContent = (performance.now() - request.start).toFixed(1);
      if (data.type === 'error') request.reject(new Error(data.message));
      else {
        app.sentFrames++;
        el.frameCounter.textContent = String(app.sentFrames % 10000).padStart(4, '0');
        request.resolve(data);
      }
    }
  };
  socket.onerror = () => log('连接失败，请确认树莓派服务已启动且控制台未被其他页面占用');
  socket.onclose = () => {
    for (const request of app.pending.values()) { clearTimeout(request.timeout); request.reject(new Error('连接已关闭')); }
    app.pending.clear(); app.socket = null; app.paused = true;
    el.connectButton.disabled = false; setConnection(false); log('树莓派连接已断开');
  };
}
function buildJoints() {
  const roots = { finger: el.fingerJoints, wrist: el.wristJoints, arm: el.armJoints };
  JOINTS.forEach((joint, index) => {
    const row = document.createElement('div'); row.className = 'joint-row';
    row.innerHTML = '<div class="joint-name">' + joint.name + '<span class="joint-channel">CH ' +
      String(index).padStart(2, '0') + '</span></div>' +
      '<input type="range" min="80" max="100" step="1" value="90" data-joint="' + index + '" aria-label="' + joint.name + '">' +
      '<div class="joint-readout"><div class="joint-value" id="jointValue' + index + '">--</div><small id="commandValue' + index + '">指令 --</small></div>';
    roots[joint.group].appendChild(row);
  });
  document.querySelectorAll('[data-joint]').forEach(input => input.addEventListener('input', event => {
    app.angles[Number(event.target.dataset.joint)] = Number(event.target.value);
    renderAngles();
    app.paused = false; sendFrame(STATE.FOLLOW);
  }));
}
function setAngles(values) {
  app.angles = values.map((value, index) => {
    const joint = app.status && app.status.joints[index];
    return joint ? Math.max(joint.min_deg, Math.min(joint.max_deg, value)) : value;
  });
  renderAngles();
}
function renderAngles() {
  document.querySelectorAll('[data-joint]').forEach(input => {
    const index = Number(input.dataset.joint);
    const detected = app.detectedAngles[index];
    const vision = app.mode === 'vision';
    input.value = vision && Number.isFinite(detected) ? detected : app.angles[index];
    $('jointValue' + index).textContent = vision ? Number.isFinite(detected) ? detected.toFixed(1) + '°' : '--' : Math.round(app.angles[index]) + '°';
    const command = app.status && app.status.angles[index];
    $('commandValue' + index).textContent = Number.isFinite(command) ? '指令 ' + command.toFixed(1) + '°' : '指令 --';
  });
}
function setVisionAngles(values) {
  app.detectedAngles = values.map(value => Number.isFinite(value) ? Math.max(0, Math.min(180, value)) : null);
  const stopped = app.status ? app.status.angles : app.angles;
  // Missing landmarks freeze their channels. Mechanical limits remain in both clients.
  setAngles(app.detectedAngles.map((value, index) => value === null ? stopped[index] : value));
}
async function runAction(command) {
  app.paused = true;
  try {
    const status = await sendCommand(command);
    setAngles(command === 'center' ? status.joints.map(j => j.center_deg) : status.angles);
    log({ arm: 'PWM 已使能，点击视觉模式或移动手动滑块开始跟随', disarm: 'PWM 输出已关闭',
      center: '回中中，跟随已暂停；点击视觉模式继续', estop: '急停指令已确认', reset: '已复位，需重新使能' }[command]);
  } catch (error) { log(error.message); }
}
async function toggleCamera() {
  if (app.cameraPending) return;
  if (app.cameraOn) {
    app.cameraStream.getTracks().forEach(track => track.stop());
    app.cameraStream = null; app.cameraOn = false; el.camera.srcObject = null;
    el.cameraFallback.classList.remove('hidden'); el.cameraLabel.textContent = '启动摄像头';
    el.cameraChip.textContent = 'CAMERA OFF'; el.trackingValue.textContent = 'STANDBY';
    el.fpsMetric.textContent = '--';
    el.canvas.getContext('2d').clearRect(0, 0, el.canvas.width, el.canvas.height);
    if (app.mode === 'vision') { app.paused = true; await sendFrame(STATE.HOLD); }
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    log('摄像头需要 localhost 或 HTTPS；可用 SSH 转发到本机 localhost'); return;
  }
  app.cameraPending = true;
  el.cameraButton.disabled = true;
  el.cameraChip.textContent = 'CAMERA REQUEST';
  log('正在请求摄像头，请在浏览器权限窗口选择允许');
  let timer;
  let expired = false;
  try {
    const capture = navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 } }, audio: false }).then(stream => {
      if (expired) {
        stream.getTracks().forEach(track => track.stop());
        throw new DOMException('摄像头请求已超时', 'TimeoutError');
      }
      return stream;
    });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new DOMException('浏览器在 15 秒内未返回摄像头，请检查授权并使用兼容启动脚本', 'TimeoutError'));
      }, 15000);
    });
    app.cameraStream = await Promise.race([capture, timeout]);
    clearTimeout(timer);
    el.camera.srcObject = app.cameraStream; app.cameraOn = true;
    await el.camera.play();
    el.cameraFallback.classList.add('hidden'); el.cameraLabel.textContent = '关闭摄像头';
    el.cameraChip.textContent = 'CAMERA LIVE'; el.trackingValue.textContent = 'READY';
    log('已启动当前浏览器设备的摄像头；使能后点击视觉模式开始跟随');
  } catch (error) {
    if (app.cameraStream) app.cameraStream.getTracks().forEach(track => track.stop());
    app.cameraStream = null; app.cameraOn = false; el.camera.srcObject = null;
    el.cameraChip.textContent = 'CAMERA OFF'; el.cameraFallback.classList.remove('hidden');
    const help = {
      NotAllowedError: '请允许此网站使用摄像头',
      NotFoundError: '浏览器未检测到摄像头，请使用兼容启动脚本',
      NotReadableError: '请关闭 guvcview 和其他正在使用摄像头的网页',
      AbortError: '系统中断了摄像头采集，请关闭其他预览窗口后重试'
    }[error.name];
    log('摄像头访问失败 [' + error.name + ']：' + (help || error.message));
  } finally {
    clearTimeout(timer);
    app.cameraPending = false;
    el.cameraButton.disabled = false;
  }
}
document.querySelectorAll('.mode-button').forEach(button => button.addEventListener('click', () => {
  document.querySelectorAll('.mode-button').forEach(item => item.classList.toggle('active', item === button));
  app.mode = button.dataset.mode; app.paused = true;
  sendFrame(STATE.HOLD);
  if (app.status) setAngles(app.status.angles);
  app.paused = app.mode !== 'vision';
  $('targetValue').textContent = app.mode === 'manual' ? '手动 / 12 关节' : '手与同侧臂 / 12 关节';
  refreshControls(); log(app.mode === 'manual' ? '手动控制已选中' : '视觉跟随已选中');
}));
el.connectButton.addEventListener('click', connectPi);
el.cameraButton.addEventListener('click', toggleCamera);
el.armButton.addEventListener('click', () => runAction(app.status && app.status.armed ? 'disarm' : 'arm'));
el.centerButton.addEventListener('click', () => runAction('center'));
el.estopButton.addEventListener('click', () => runAction('estop'));
el.resetButton.addEventListener('click', () => runAction('reset'));
el.clearLogButton.addEventListener('click', () => { app.logs = []; el.logList.replaceChildren(); });
buildJoints(); setConnection(false); log('树莓派控制台已就绪，启动时 PWM 输出关闭');
setInterval(() => {
  const time = clockText(); el.cameraTime.textContent = time; el.footerClock.textContent = 'LOCAL ' + time;
}, 1000);
setInterval(() => {
  if (app.mode === 'manual' && !app.paused) sendFrame(STATE.FOLLOW);
}, 50);
window.addEventListener('pagehide', () => { if (app.socket) app.socket.close(); });
