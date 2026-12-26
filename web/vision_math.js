/* Geometry uses metric hand landmarks; image coordinates are never mixed with metres. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VisionMath = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const clamp = (x, low, high) => Math.max(low, Math.min(high, x));
  const finitePoint = p => p && [p.x, p.y, p.z].every(Number.isFinite);
  const sub = (a, b) => [a.x - b.x, a.y - b.y, a.z - b.z];
  const dot = (a, b) => a.reduce((sum, x, i) => sum + x * b[i], 0);
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  function unit(v) {
    const length = Math.hypot(...v);
    return length > 1e-7 ? v.map(x => x / length) : null;
  }
  function angle(a, b, c) {
    if (![a, b, c].every(finitePoint)) return null;
    const u = unit(sub(a, b)), v = unit(sub(c, b));
    return u && v ? Math.acos(clamp(dot(u, v), -1, 1)) * 180 / Math.PI : null;
  }
  function bend(a, b, c) {
    const value = angle(a, b, c);
    return value === null ? null : clamp(180 - value, 0, 180);
  }
  function fingers(points) {
    if (!points || points.length !== 21 || !points.every(finitePoint)) return null;
    const palmNormal = unit(cross(sub(points[5], points[0]), sub(points[17], points[0])));
    function mcpFlex(mcp, pip) {
      if (!palmNormal) return null;
      const metacarpal = sub(points[mcp], points[0]);
      const normalPart = dot(metacarpal, palmNormal);
      const baseline = unit(metacarpal.map((value, i) => value - normalPart * palmNormal[i]));
      const proximal = unit(sub(points[pip], points[mcp]));
      if (!baseline || !proximal) return null;
      // Ignore in-plane finger spread instead of counting abduction as flexion.
      return Math.atan2(Math.abs(dot(proximal, palmNormal)), dot(proximal, baseline)) * 180 / Math.PI;
    }
    const chains = [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16], [17, 18, 19, 20]];
    return chains.map((chain, index) => {
      const joints = index === 0 ? [bend(points[1], points[2], points[3]), bend(points[2], points[3], points[4]), null] : [
        mcpFlex(chain[0], chain[1]),
        bend(points[chain[0]], points[chain[1]], points[chain[2]]),
        bend(points[chain[1]], points[chain[2]], points[chain[3]])
      ];
      const required = joints.slice(0, index === 0 ? 2 : 3);
      if (required.some(value => value === null)) return { joints, curl: null };
      // A control mapping, not the anatomical angle of a single joint.
      const curl = index === 0 ? 180 * (0.55 * joints[0] / 70 + 0.45 * joints[1] / 90) :
        180 * (0.20 * joints[0] / 90 + 0.50 * joints[1] / 110 + 0.30 * joints[2] / 80);
      return { joints, curl: clamp(curl, 0, 180) };
    });
  }
  function wrist(hand, elbow, wristPoint, side) {
    if (!hand || hand.length !== 21 || ![...hand, elbow, wristPoint].every(finitePoint)) return null;
    const along = unit(sub(hand[9], hand[0]));
    const across = unit(sub(hand[5], hand[17]));
    const forearm = unit(sub(wristPoint, elbow));
    if (!along || !across || !forearm) return null;
    const normal = unit(cross(across, along));
    if (!normal) return null;
    const radial = unit(cross(along, normal));
    const forward = dot(forearm, along);
    if (forward < 0.05) return null;
    const sign = side === 'left' ? -1 : 1;
    return {
      flex: Math.atan2(sign * dot(forearm, normal), forward) * 180 / Math.PI,
      deviation: Math.atan2(-dot(forearm, radial), forward) * 180 / Math.PI
    };
  }
  function median(values) {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!sorted.length) return null;
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }
  function deviation(values) {
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
  }
  function stableMedian(values) {
    const center = median(values);
    if (center === null) return null;
    const errors = values.map(value => Math.abs(value - center));
    if (1.4826 * median(errors) > 7 || errors.filter(error => error <= 15).length / errors.length < .8) return null;
    return center;
  }
  function mapCurl(value, calibration, index) {
    if (!Number.isFinite(value)) return null;
    const open = calibration && calibration.open && calibration.open[index];
    const closed = calibration && calibration.closed && calibration.closed[index];
    if (Number.isFinite(open) && Number.isFinite(closed) && closed - open >= 20) {
      return clamp((value - open) * 180 / (closed - open), 0, 180);
    }
    return clamp(value, 0, 180);
  }
  class OneEuro {
    constructor(minCutoff = 1.5, beta = 0.03) {
      this.minCutoff = minCutoff; this.beta = beta; this.time = null;
    }
    update(value, time) {
      if (!Number.isFinite(value) || !Number.isFinite(time)) return null;
      if (this.time === null || time - this.time > 0.6 || time <= this.time) {
        this.value = value; this.raw = value; this.derivative = 0; this.time = time;
        return value;
      }
      const dt = time - this.time;
      const alpha = cutoff => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt));
      const aDerivative = alpha(1);
      this.derivative += aDerivative * ((value - this.raw) / dt - this.derivative);
      this.value += alpha(this.minCutoff + this.beta * Math.abs(this.derivative)) * (value - this.value);
      this.raw = value; this.time = time;
      return this.value;
    }
  }
  return { clamp, finitePoint, sub, dot, cross, unit, angle, bend, fingers, wrist, median, deviation, stableMedian, mapCurl, OneEuro };
});
