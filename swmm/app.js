'use strict';

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const PALETTE = ['#0f766e', '#c77d2a', '#6d5aa8', '#c2455e', '#2f7d5a', '#3a7ca5'];

const STATIC_MODE = !!window.SWMM_STATIC;
const ASSET_BASE = STATIC_MODE ? '.' : '/static';

const state = {
  models: [],
  engines: [],
  engine: STATIC_MODE ? 'wasm6' : (localStorage.getItem('swmm-viewer-engine') || 'swmm5'),
  model: null,
  runs: [],
  activeRun: null,
  timeIdx: 0,
  playing: false,
  timer: null,
  speed: 1,
  tab: 'overview',
  selection: null,
  selectionView: 'profile',
  legendHidden: new Set(),
  openPopover: null,
  utmZone: Number(localStorage.getItem('swmm-viewer-utm-zone')) || 43,
  basemap: localStorage.getItem('swmm-viewer-basemap') || 'esri',
  isGeo: false,
  layers: { nodes: true, links: true, subs: true, twoD: false },
  twoD: null,
  twoDModelId: null,
  twoDImages: [],
  twoDFrame: -1,
  twoDCurrentUrl: null,
  twoDSavedSubs: null,
  mapModelKey: null,
};

let map = null;
let nodeGroup = null;
let linkGroup = null;
let subGroup = null;
let nodeLayers = new Map();
let linkLayers = new Map();
let subLayers = new Map();
let baseLayers = {};
let chart = null;
let profileChart = null;
let loadToken = 0;
let wasmWorker = null;
let wasmPending = null;
let twoDOverlay = null;
let twoDOutlineLayer = null;

/* ------------------------------------------------------------------ */
/* UTM -> WGS84                                                        */
/* ------------------------------------------------------------------ */

function utmToLatLon(easting, northing, zone, northern = true) {
  const a = 6378137.0;
  const eccSquared = 0.00669438;
  const k0 = 0.9996;
  const e1 = (1 - Math.sqrt(1 - eccSquared)) / (1 + Math.sqrt(1 - eccSquared));
  const x = easting - 500000.0;
  let y = northing;
  if (!northern) y -= 10000000.0;
  const longOrigin = (zone - 1) * 6 - 180 + 3;
  const eccPrimeSquared = eccSquared / (1 - eccSquared);
  const M = y / k0;
  const mu = M / (a * (1 - eccSquared / 4 - 3 * eccSquared ** 2 / 64 - 5 * eccSquared ** 3 / 256));
  const phi1 = mu
    + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu)
    + (21 * e1 ** 2 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu)
    + (151 * e1 ** 3 / 96) * Math.sin(6 * mu);
  const sinPhi = Math.sin(phi1);
  const cosPhi = Math.cos(phi1);
  const tanPhi = Math.tan(phi1);
  const N1 = a / Math.sqrt(1 - eccSquared * sinPhi ** 2);
  const T1 = tanPhi ** 2;
  const C1 = eccPrimeSquared * cosPhi ** 2;
  const R1 = a * (1 - eccSquared) / Math.pow(1 - eccSquared * sinPhi ** 2, 1.5);
  const D = x / (N1 * k0);
  const lat = phi1 - (N1 * tanPhi / R1) * (
    D ** 2 / 2
    - (5 + 3 * T1 + 10 * C1 - 4 * C1 ** 2 - 9 * eccPrimeSquared) * D ** 4 / 24
    + (61 + 90 * T1 + 298 * C1 + 45 * T1 ** 2 - 252 * eccPrimeSquared - 3 * C1 ** 2) * D ** 6 / 720
  );
  const lon = (
    D
    - (1 + 2 * T1 + C1) * D ** 3 / 6
    + (5 - 2 * C1 + 28 * T1 - 3 * C1 ** 2 + 8 * eccPrimeSquared + 24 * T1 ** 2) * D ** 5 / 120
  ) / cosPhi;
  return [lat * 180 / Math.PI, longOrigin + lon * 180 / Math.PI];
}

function xyToLatLng(x, y) {
  if (x === null || y === null || x === undefined || y === undefined) return null;
  if (state.isGeo) return [y, x];
  return utmToLatLon(x, y, state.utmZone, true);
}

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function units() {
  const meta = state.activeRun ? state.activeRun.meta : state.model;
  return (meta && meta.units) || { flow: '—', depth: '—', volume: '—', rain: '—', area: '—', length: '—' };
}

function fmtNum(v, digits = 2) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  const a = Math.abs(n);
  if (a === 0) return '0';
  if (a >= 100000) return Math.round(n).toLocaleString('en-IN');
  if (a >= 1000) return n.toLocaleString('en-IN', { maximumFractionDigits: 0 });
  if (a >= 10) return n.toFixed(Math.min(digits, 1));
  if (a >= 1) return n.toFixed(digits);
  if (a >= 0.01) return n.toFixed(Math.min(3, digits + 1));
  if (a >= 0.0001) return n.toFixed(5);
  return n.toExponential(1);
}

function startMs() {
  const run = state.activeRun;
  const meta = run ? run.meta : state.model;
  if (!meta) return Date.now();
  return new Date(meta.start).getTime();
}

function clockAt(sec) {
  const d = new Date(startMs() + sec * 1000);
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function dayAt(sec) {
  const d = new Date(startMs() + sec * 1000);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
}

function fullAt(sec) {
  const d = new Date(startMs() + sec * 1000);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) + ' · ' + clockAt(sec);
}

function hhmm(sec) {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function engineShort(run) {
  if (run && run.engineId === 'wasm6') return 'SWMM 6α WASM';
  if (run && run.engineId === 'swmm6') return 'SWMM 6α';
  return 'SWMM 5.2.4';
}

/* ------------------------------------------------------------------ */
/* Colours + chart                                                     */
/* ------------------------------------------------------------------ */

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function mixColor(a, b, t) {
  const ca = hexToRgb(a);
  const cb = hexToRgb(b);
  const c = ca.map((v, i) => Math.round(v + (cb[i] - v) * t));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

function scaleColor(stops, value) {
  const v = Math.max(stops[0][0], Math.min(stops[stops.length - 1][0], value));
  for (let i = 1; i < stops.length; i += 1) {
    if (v <= stops[i][0]) {
      const [x0, c0] = stops[i - 1];
      const [x1, c1] = stops[i];
      return mixColor(c0, c1, (v - x0) / (x1 - x0 || 1));
    }
  }
  return stops[stops.length - 1][1];
}

const DEPTH_STOPS = [[0, '#a8d3dd'], [0.4, '#7cc7c0'], [0.7, '#e8b878'], [0.9, '#c2455e'], [1.25, '#8c1d33']];
const FLOW_STOPS = [[0, '#b9cbd2'], [0.25, '#5aa6b8'], [0.55, '#0f766e'], [0.82, '#6d5aa8'], [1, '#c2455e']];
const IMPERV_STOPS = [[0, '#2f9e76'], [25, '#a8d08d'], [50, '#e8d46a'], [75, '#e8a05a'], [100, '#c2455e']];

function depthColor(ratio) { return scaleColor(DEPTH_STOPS, ratio); }
function flowColor(ratio) { return scaleColor(FLOW_STOPS, ratio); }
function impervColor(percent) { return scaleColor(IMPERV_STOPS, Number(percent) || 0); }

function niceMax(value) {
  if (!value || !Number.isFinite(value) || value <= 0) return 1;
  const exp = Math.floor(Math.log10(value));
  const f = value / 10 ** exp;
  const nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return nf * 10 ** exp;
}

class TimeChart {
  constructor(canvas, tip) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.tip = tip;
    this.series = [];
    this.opts = {};
    this.hidden = state.legendHidden;
    this.cursor = null;
    this.hover = null;
    this._onMove = this._onMove.bind(this);
    this._onLeave = this._onLeave.bind(this);
    canvas.addEventListener('mousemove', this._onMove);
    canvas.addEventListener('mouseleave', this._onLeave);
    new ResizeObserver(() => this.draw()).observe(canvas.parentElement);
    window.addEventListener('resize', () => this.draw());
  }

  setSeries(series, opts = {}) {
    this.series = series;
    this.opts = opts;
    this.hideTip();
    this.draw();
  }

  setCursor(sec) {
    this.cursor = sec;
    this.draw();
  }

  draw() {
    const dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(20, rect.width);
    const h = Math.max(20, rect.height);
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const visible = this.series.filter((s) => !this.hidden.has(s.id) && s.points && s.points.length);
    if (!visible.length) {
      ctx.fillStyle = '#63727a';
      ctx.font = '600 11.5px Manrope, Segoe UI, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(this.opts.emptyText || 'No data', w / 2, h / 2);
      ctx.textAlign = 'left';
      this._geomCache = null;
      return;
    }

    const hasRight = visible.some((s) => s.axis === 'right');
    const pad = { l: 52, r: hasRight ? 54 : 14, t: 14, b: 22 };
    const plotW = Math.max(20, w - pad.l - pad.r);
    const plotH = Math.max(20, h - pad.t - pad.b);

    let xMax = this.opts.duration || 0;
    for (const s of visible) xMax = Math.max(xMax, s.points[s.points.length - 1][0]);
    xMax = Math.max(60, xMax);

    const rainSeries = visible.filter((s) => s.axis === 'rain');
    const leftSeries = visible.filter((s) => s.axis !== 'rain' && s.axis !== 'right');
    const rightSeries = visible.filter((s) => s.axis === 'right');

    const rainH = rainSeries.length ? Math.max(22, plotH * 0.25) : 0;
    const gap = rainSeries.length ? 10 : 0;
    const flowTop = pad.t + rainH + gap;
    const flowH = Math.max(22, pad.t + plotH - flowTop);
    const bottom = pad.t + plotH;

    let leftMax = 0;
    for (const s of leftSeries) for (const p of s.points) leftMax = Math.max(leftMax, p[1]);
    leftMax = niceMax(leftMax);
    let rightMax = 0;
    for (const s of rightSeries) for (const p of s.points) rightMax = Math.max(rightMax, p[1]);
    rightMax = niceMax(rightMax);

    const xOf = (x) => pad.l + (Math.max(0, Math.min(xMax, x)) / xMax) * plotW;
    const yLeft = (v) => flowTop + flowH - (Math.max(0, v) / leftMax) * flowH;
    const yRight = (v) => bottom - (Math.max(0, v) / rightMax) * flowH;

    ctx.font = '9.5px "IBM Plex Mono", Consolas, monospace';
    ctx.textBaseline = 'middle';

    if (rainSeries.length) {
      ctx.fillStyle = 'rgba(58,124,165,0.05)';
      ctx.fillRect(pad.l, pad.t, plotW, rainH);
      let rainMax = 0;
      for (const s of rainSeries) for (const p of s.points) rainMax = Math.max(rainMax, p[1]);
      rainMax = niceMax(rainMax);
      for (const s of rainSeries) {
        const pts = s.points;
        let bw = 3;
        if (pts.length > 1) {
          const avg = (pts[pts.length - 1][0] - pts[0][0]) / (pts.length - 1);
          bw = Math.max(1.5, Math.min(8, (avg / xMax) * plotW * 0.55));
        }
        ctx.fillStyle = s.color + 'b0';
        for (const [x, v] of pts) {
          const hgt = (v / rainMax) * rainH;
          if (hgt > 0.3) ctx.fillRect(xOf(x) - bw / 2, pad.t, bw, hgt);
        }
      }
      ctx.textAlign = 'right';
      ctx.fillStyle = '#3a7ca5';
      ctx.font = '8.5px Manrope, Segoe UI, sans-serif';
      ctx.fillText('RAIN', pad.l + plotW - 3, pad.t + 7);
      ctx.font = '9.5px "IBM Plex Mono", Consolas, monospace';
    }

    for (let i = 0; i <= 4; i += 1) {
      const frac = i / 4;
      const y = flowTop + flowH * frac;
      ctx.strokeStyle = i === 4 ? '#c8beaa' : '#e7e1d4';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad.l, y + 0.5);
      ctx.lineTo(pad.l + plotW, y + 0.5);
      ctx.stroke();
      const val = leftMax * (1 - frac);
      ctx.fillStyle = '#63727a';
      ctx.textAlign = 'right';
      ctx.fillText(fmtNum(val, val >= 10 ? 0 : 1), pad.l - 6, y);
      if (hasRight) {
        ctx.textAlign = 'left';
        ctx.fillStyle = '#7c8b93';
        ctx.fillText(fmtNum(rightMax * (1 - frac), rightMax >= 10 ? 0 : 1), pad.l + plotW + 6, y);
      }
    }

    ctx.fillStyle = '#63727a';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let i = 0; i <= 6; i += 1) {
      const frac = i / 6;
      const x = pad.l + plotW * frac;
      ctx.strokeStyle = '#e7e1d4';
      ctx.beginPath();
      ctx.moveTo(x + 0.5, bottom);
      ctx.lineTo(x + 0.5, bottom + 3);
      ctx.stroke();
      ctx.fillText(clockAt(xMax * frac), x, bottom + 6);
    }
    ctx.textBaseline = 'middle';

    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.l, flowTop - 2, plotW, flowH + 4);
    ctx.clip();
    for (const s of [...leftSeries, ...rightSeries]) {
      const yOf = s.axis === 'right' ? yRight : yLeft;
      ctx.beginPath();
      s.points.forEach(([x, v], i) => {
        const px = xOf(x);
        const py = yOf(v);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.width || 1.6;
      ctx.lineJoin = 'round';
      ctx.setLineDash(s.dash ? [5, 4] : []);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();

    if (this.hover && this.hover.x >= pad.l && this.hover.x <= pad.l + plotW) {
      ctx.strokeStyle = 'rgba(16,35,46,0.25)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(this.hover.x + 0.5, pad.t);
      ctx.lineTo(this.hover.x + 0.5, bottom);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (this.cursor !== null && this.cursor !== undefined) {
      const cx = xOf(this.cursor);
      if (cx >= pad.l - 1 && cx <= pad.l + plotW + 1) {
        ctx.strokeStyle = '#0f766e';
        ctx.globalAlpha = 0.85;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(cx + 0.5, pad.t - 2);
        ctx.lineTo(cx + 0.5, bottom);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }

    this._geomCache = { pad, plotW, xMax };
  }

  _onMove(event) {
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const g = this._geomCache;
    if (!g || x < g.pad.l || x > g.pad.l + g.plotW) {
      this.hideTip();
      return;
    }
    this.hover = { x, y };
    const t = ((x - g.pad.l) / g.plotW) * g.xMax;
    const rows = [];
    for (const s of this.series) {
      if (this.hidden.has(s.id) || !s.points || !s.points.length) continue;
      const nearest = nearestPoint(s.points, t);
      if (!nearest) continue;
      rows.push({ label: s.label, value: nearest[1], color: s.color });
    }
    if (!rows.length) {
      this.hideTip();
      this.draw();
      return;
    }
    this.tip.innerHTML = `<div class="tip-time">${esc(fullAt(t))}</div>${rows.map((r) => (
      `<div class="tip-row"><span><span class="dot" style="display:inline-block;background:${r.color};margin-right:3px"></span>${esc(r.label)}</span><span>${esc(fmtNum(r.value, 3))}</span></div>`
    )).join('')}`;
    this.tip.classList.remove('hidden');
    const tw = this.tip.offsetWidth || 150;
    const left = Math.max(tw / 2 + 6, Math.min(rect.width - tw / 2 - 6, x));
    this.tip.style.left = `${left}px`;
    this.tip.style.top = `${Math.max(40, y - 8)}px`;
    this.draw();
  }

  _onLeave() {
    this.hideTip();
    this.hover = null;
    this.draw();
  }

  hideTip() {
    this.tip.classList.add('hidden');
  }
}

class ProfileChart {
  constructor(canvas, tip) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.tip = tip;
    this.data = null;
    this.hoverX = null;
    canvas.addEventListener('mousemove', (e) => this._onMove(e));
    canvas.addEventListener('mouseleave', () => { this.hideTip(); this.hoverX = null; this.draw(); });
    new ResizeObserver(() => this.draw()).observe(canvas.parentElement);
    window.addEventListener('resize', () => this.draw());
  }

  setData(data) {
    this.data = data;
    this.hideTip();
    this.draw();
  }

  _onMove(event) {
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const g = this._geom;
    const d = this.data;
    if (!g || !d) return;
    let best = null;
    for (const n of d.nodes) {
      const px = g.xOf(n.x);
      if (!best || Math.abs(px - x) < Math.abs(g.xOf(best.x) - x)) best = n;
    }
    if (!best || Math.abs(g.xOf(best.x) - x) > 26) {
      this.hideTip();
      this.hoverX = null;
      this.draw();
      return;
    }
    this.hoverX = g.xOf(best.x);
    const rows = [
      ['Invert', `${fmtNum(best.invert, 2)} ${d.unit}`],
      ['Rim', `${fmtNum(best.rim, 2)} ${d.unit}`],
      ['HGL', `${fmtNum(best.hgl, 2)} ${d.unit}`],
      ['Max HGL', `${fmtNum(best.maxHgl, 2)} ${d.unit}`],
    ];
    this.tip.innerHTML = `<div class="tip-time">${esc(best.id)} · ${fmtDistance(best.x, d.unit)}</div>`
      + rows.map(([k, v]) => `<div class="tip-row"><span>${esc(k)}</span><span>${esc(v)}</span></div>`).join('');
    this.tip.classList.remove('hidden');
    const tw = this.tip.offsetWidth || 160;
    const left = Math.max(tw / 2 + 6, Math.min(rect.width - tw / 2 - 6, g.xOf(best.x)));
    this.tip.style.left = `${left}px`;
    this.tip.style.top = `${Math.max(36, event.clientY - rect.top - 8)}px`;
    this.draw();
  }

  hideTip() {
    if (this.tip) this.tip.classList.add('hidden');
  }

  draw() {
    const dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(20, rect.width);
    const h = Math.max(20, rect.height);
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const d = this.data;
    if (!d || !d.nodes.length) {
      ctx.fillStyle = '#63727a';
      ctx.font = '600 11.5px Manrope, Segoe UI, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Select a conduit to draw its profile', w / 2, h / 2);
      ctx.textAlign = 'left';
      this._geom = null;
      return;
    }

    const pad = { l: 48, r: 18, t: 12, b: 40 };
    const plotW = Math.max(20, w - pad.l - pad.r);
    const plotH = Math.max(20, h - pad.t - pad.b);
    const top = pad.t;
    const bottom = pad.t + plotH;

    let ymin = Infinity;
    let ymax = -Infinity;
    for (const n of d.nodes) {
      ymin = Math.min(ymin, n.invert, n.hgl, n.maxHgl);
      ymax = Math.max(ymax, n.rim, n.hgl, n.maxHgl);
    }
    for (const l of d.links) {
      ymin = Math.min(ymin, l.upInv, l.downInv);
      ymax = Math.max(ymax, l.upCrown, l.downCrown);
    }
    if (!Number.isFinite(ymin) || !Number.isFinite(ymax)) return;
    const yPad = (ymax - ymin) * 0.08 || 0.5;
    ymin -= yPad;
    ymax += yPad;

    const xspan = Math.max(1, d.totalLength);
    const xOf = (x) => pad.l + (x / xspan) * plotW;
    const yOf = (v) => bottom - ((v - ymin) / (ymax - ymin)) * plotH;

    ctx.font = '9.5px "IBM Plex Mono", Consolas, monospace';
    ctx.textBaseline = 'middle';

    for (let i = 0; i <= 4; i += 1) {
      const frac = i / 4;
      const y = top + plotH * frac;
      ctx.strokeStyle = i === 4 ? '#c8beaa' : '#e7e1d4';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad.l, y + 0.5);
      ctx.lineTo(pad.l + plotW, y + 0.5);
      ctx.stroke();
      ctx.fillStyle = '#63727a';
      ctx.textAlign = 'right';
      ctx.fillText(fmtNum(ymax - (ymax - ymin) * frac, 1), pad.l - 6, y);
    }

    // conduits
    for (const l of d.links) {
      ctx.beginPath();
      ctx.moveTo(xOf(l.x0), yOf(l.upInv));
      ctx.lineTo(xOf(l.x0), yOf(l.upCrown));
      ctx.lineTo(xOf(l.x1), yOf(l.downCrown));
      ctx.lineTo(xOf(l.x1), yOf(l.downInv));
      ctx.closePath();
      ctx.fillStyle = l.selected ? 'rgba(199,125,42,0.14)' : 'rgba(124,139,147,0.12)';
      ctx.fill();
      ctx.strokeStyle = l.selected ? '#c77d2a' : '#8fa1a8';
      ctx.lineWidth = l.selected ? 2 : 1;
      ctx.stroke();
    }

    // water depth inside conduits
    for (const l of d.links) {
      const upWater = Math.min(l.upCrown, Math.max(l.upInv, l.upHgl));
      const downWater = Math.min(l.downCrown, Math.max(l.downInv, l.downHgl));
      if (upWater - l.upInv < 0.005 && downWater - l.downInv < 0.005) continue;
      ctx.beginPath();
      ctx.moveTo(xOf(l.x0), yOf(l.upInv));
      ctx.lineTo(xOf(l.x0), yOf(upWater));
      ctx.lineTo(xOf(l.x1), yOf(downWater));
      ctx.lineTo(xOf(l.x1), yOf(l.downInv));
      ctx.closePath();
      ctx.fillStyle = 'rgba(56,189,248,0.42)';
      ctx.fill();
    }

    // rim / ground line
    ctx.beginPath();
    d.nodes.forEach((n, i) => {
      const px = xOf(n.x);
      const py = yOf(n.rim);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.strokeStyle = '#a08a68';
    ctx.lineWidth = 1.1;
    ctx.setLineDash([5, 4]);
    ctx.stroke();
    ctx.setLineDash([]);

    // invert
    ctx.beginPath();
    d.nodes.forEach((n, i) => {
      const px = xOf(n.x);
      const py = yOf(n.invert);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.strokeStyle = '#40555f';
    ctx.lineWidth = 1.3;
    ctx.stroke();

    // max HGL envelope
    ctx.beginPath();
    d.nodes.forEach((n, i) => {
      const px = xOf(n.x);
      const py = yOf(n.maxHgl);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.strokeStyle = 'rgba(30,58,138,0.82)';
    ctx.lineWidth = 1.3;
    ctx.setLineDash([4, 3]);
    ctx.stroke();
    ctx.setLineDash([]);

    // current HGL
    ctx.beginPath();
    d.nodes.forEach((n, i) => {
      const px = xOf(n.x);
      const py = yOf(n.hgl);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.strokeStyle = '#0f766e';
    ctx.lineWidth = 2;
    ctx.stroke();

    d.nodes.forEach((n) => {
      const px = xOf(n.x);
      const py = yOf(n.hgl);
      ctx.beginPath();
      ctx.arc(px, py, n.flood > 0.0005 ? 3.6 : 2.5, 0, Math.PI * 2);
      ctx.fillStyle = n.flood > 0.0005 ? '#c2455e' : '#0f766e';
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 0.8;
      ctx.stroke();
    });

    if (this.hoverX !== null) {
      ctx.strokeStyle = 'rgba(16,35,46,0.28)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(this.hoverX + 0.5, top);
      ctx.lineTo(this.hoverX + 0.5, bottom);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // node labels
    const count = d.nodes.length;
    const step = Math.max(1, Math.ceil(count / 15));
    ctx.font = '8.5px Manrope, Segoe UI, sans-serif';
    ctx.fillStyle = '#63727a';
    ctx.textBaseline = 'top';
    d.nodes.forEach((n, i) => {
      if (i % step !== 0 && i !== count - 1 && i !== 0) return;
      const px = xOf(n.x);
      ctx.strokeStyle = '#c8beaa';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(px + 0.5, bottom);
      ctx.lineTo(px + 0.5, bottom + 3);
      ctx.stroke();
      ctx.textAlign = i === 0 ? 'left' : (i === count - 1 ? 'right' : 'center');
      ctx.fillText(n.id, px, bottom + 7);
    });

    this._geom = { xOf, yOf, pad, plotW, plotH, top, bottom };
  }
}

function fmtDistance(value, unit) {
  if (unit === 'm' && Math.abs(value) >= 1000) return `${(value / 1000).toFixed(2)} km`;
  if (unit === 'ft' && Math.abs(value) >= 5280) return `${(value / 5280).toFixed(2)} mi`;
  return `${fmtNum(value, 0)} ${unit}`;
}

function buildProfileData(meta, linkId, run, timeIdx) {
  const conduits = meta.links.filter((l) => l.type === 'conduit');
  const selected = conduits.find((l) => l.id === linkId);
  if (!selected) return null;

  const vec = (l) => {
    const p = l.path || [];
    if (p.length < 2) return null;
    return [p[p.length - 1][0] - p[0][0], p[p.length - 1][1] - p[0][1]];
  };
  const unit = (v) => {
    if (!v) return null;
    const n = Math.hypot(v[0], v[1]);
    return n > 0 ? [v[0] / n, v[1] / n] : null;
  };
  const dot = (a, b) => (a && b ? a[0] * b[0] + a[1] * b[1] : 0);

  const visited = new Set([selected.id]);
  const pathLinks = [selected];

  let current = selected;
  for (let guard = 0; guard < 40; guard += 1) {
    const node = current.from;
    const candidates = conduits.filter((l) => l.to === node && !visited.has(l.id));
    if (!candidates.length) break;
    const cur = unit(vec(current));
    let best = null;
    let bestScore = -Infinity;
    for (const c of candidates) {
      const score = dot(cur, unit(vec(c))) + Math.min(1, (c.length || 0) / 1000) * 0.15;
      if (score > bestScore) { bestScore = score; best = c; }
    }
    if (!best || bestScore < -0.2) break;
    pathLinks.unshift(best);
    visited.add(best.id);
    current = best;
  }

  current = selected;
  for (let guard = 0; guard < 40; guard += 1) {
    const node = current.to;
    const candidates = conduits.filter((l) => l.from === node && !visited.has(l.id));
    if (!candidates.length) break;
    const cur = unit(vec(current));
    let best = null;
    let bestScore = -Infinity;
    for (const c of candidates) {
      const score = dot(cur, unit(vec(c))) + Math.min(1, (c.length || 0) / 1000) * 0.15;
      if (score > bestScore) { bestScore = score; best = c; }
    }
    if (!best || bestScore < -0.2) break;
    pathLinks.push(best);
    visited.add(best.id);
    current = best;
  }

  const nodeById = new Map(meta.nodes.map((n) => [n.id, n]));
  if (!pathLinks.every((l) => nodeById.has(l.from) && nodeById.has(l.to))) return null;

  const timeDepth = (id) => {
    if (!run || !run.nodeIndex.has(id)) return { depth: 0, maxDepth: 0, full: nodeById.get(id)?.maxDepth || 0, flood: 0 };
    const idx = run.nodeIndex.get(id);
    const depth = (run.result.nodeDepth[timeIdx] || [])[idx] || 0;
    let maxDepth = 0;
    for (const row of run.result.nodeDepth) maxDepth = Math.max(maxDepth, row[idx] || 0);
    const full = run.result.nodeFull[idx] || nodeById.get(id)?.maxDepth || 0;
    const flood = (run.result.nodeFlood[timeIdx] || [])[idx] || 0;
    return { depth, maxDepth, full, flood };
  };

  const links = [];
  const nodes = [];
  let x = 0;

  const makeNode = (id, chainage) => {
    const n = nodeById.get(id);
    const vals = timeDepth(id);
    const invert = Number(n.invert) || 0;
    return {
      id,
      x: chainage,
      invert,
      hgl: invert + vals.depth,
      maxHgl: invert + vals.maxDepth,
      rim: invert + Math.max(vals.full, n.maxDepth || 0),
      flood: vals.flood,
    };
  };

  const offsetMode = (meta.options.LINK_OFFSETS || 'DEPTH').toUpperCase();

  nodes.push(makeNode(pathLinks[0].from, 0));
  for (const l of pathLinks) {
    const from = nodeById.get(l.from);
    const to = nodeById.get(l.to);
    const len = Number(l.length) > 0 ? Number(l.length) : 1;
    const inOff = Number(l.inOffset) || 0;
    const outOff = Number(l.outOffset) || 0;
    const upInv = offsetMode === 'ELEVATION' ? inOff : (Number(from.invert) || 0) + inOff;
    const downInv = offsetMode === 'ELEVATION' ? outOff : (Number(to.invert) || 0) + outOff;
    const geom = parseFloat(l.geom1) || 0;
    const fromVals = timeDepth(l.from);
    const toVals = timeDepth(l.to);
    const upHgl = (Number(from.invert) || 0) + fromVals.depth;
    const downHgl = (Number(to.invert) || 0) + toVals.depth;
    links.push({
      link: l,
      x0: x,
      x1: x + len,
      upInv,
      downInv,
      upCrown: upInv + geom,
      downCrown: downInv + geom,
      upHgl,
      downHgl,
      selected: l.id === linkId,
    });
    x += len;
    nodes.push(makeNode(l.to, x));
  }

  return {
    nodes,
    links,
    totalLength: x,
    unit: meta.units.length,
    elevationUnit: meta.units.depth,
    selectedId: linkId,
  };
}

function nearestPoint(points, t) {
  if (!points.length) return null;
  let lo = 0;
  let hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid][0] < t) lo = mid;
    else hi = mid;
  }
  return Math.abs(points[lo][0] - t) <= Math.abs(points[hi][0] - t) ? points[lo] : points[hi];
}

/* ------------------------------------------------------------------ */
/* Map                                                                 */
/* ------------------------------------------------------------------ */

function initMap() {
  map = L.map('map', { zoomControl: true, attributionControl: true, worldCopyJump: true })
    .setView([28.984, 77.706], 12);

  baseLayers = {
    esri: L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      { maxZoom: 19, attribution: 'Imagery &copy; Esri, Maxar, Earthstar Geographics' },
    ),
    osm: L.tileLayer(
      'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' },
    ),
  };
  baseLayers[state.basemap].addTo(map);

  map.createPane('subcatchPane').style.zIndex = 350;
  map.createPane('twoDPane').style.zIndex = 370;
  map.createPane('linkPane').style.zIndex = 400;
  map.createPane('nodePane').style.zIndex = 450;

  nodeGroup = L.layerGroup();
  linkGroup = L.layerGroup();
  subGroup = L.layerGroup();
  applyLayerVisibility();
}

function setBasemap(key) {
  state.basemap = key;
  localStorage.setItem('swmm-viewer-basemap', key);
  Object.entries(baseLayers).forEach(([id, layer]) => {
    if (id === key) {
      if (!map.hasLayer(layer)) layer.addTo(map);
    } else if (map.hasLayer(layer)) {
      map.removeLayer(layer);
    }
  });
  const sel = $('#basemap-select');
  if (sel) sel.value = key;
}

function applyLayerVisibility() {
  if (!map) return;
  const toggle = (group, on) => {
    if (!group) return;
    if (on && !map.hasLayer(group)) group.addTo(map);
    if (!on && map.hasLayer(group)) map.removeLayer(group);
  };
  toggle(linkGroup, state.layers.links);
  toggle(nodeGroup, state.layers.nodes);
  toggle(subGroup, state.layers.subs);
}

function mapModel() {
  return state.activeRun ? state.activeRun.meta : state.model;
}

function clear2DLayer() {
  if (twoDOverlay && map && map.hasLayer(twoDOverlay)) map.removeLayer(twoDOverlay);
  if (twoDOutlineLayer && map && map.hasLayer(twoDOutlineLayer)) map.removeLayer(twoDOutlineLayer);
  twoDOverlay = null;
  twoDOutlineLayer = null;
  state.twoDImages = [];
  state.twoDFrame = -1;
  state.twoDCurrentUrl = null;
}

function twoDFrameUrl(index) {
  if (!state.twoD) return null;
  return state.twoD.base + state.twoD.framePattern.replace('{index:03d}', String(index).padStart(3, '0'));
}

async function load2DManifest(meta) {
  if (!STATIC_MODE || !meta || !meta.twoD) {
    clear2DLayer();
    state.twoD = null;
    state.twoDModelId = null;
    $('#lyr-2d-row').classList.add('hidden');
    $('#legend-2d').classList.add('hidden');
    updateMapLegend();
    return;
  }
  if (state.twoD && state.twoDModelId === meta.id) {
    $('#lyr-2d-row').classList.remove('hidden');
    return;
  }

  clear2DLayer();
  state.twoD = null;
  state.twoDModelId = null;
  state.layers.twoD = false;
  if (state.twoDSavedSubs) {
    state.layers.subs = true;
    $('#lyr-subs').checked = true;
    state.twoDSavedSubs = null;
    applyLayerVisibility();
  }
  $('#lyr-2d').checked = false;
  $('#lyr-2d-row').classList.add('hidden');
  $('#legend-2d').classList.add('hidden');

  try {
    const base = `models/${encodeURIComponent(meta.id)}/2d/`;
    const res = await fetch(base + 'manifest.json');
    if (!res.ok) {
      updateMapLegend();
      return;
    }
    const manifest = await res.json();
    state.twoD = { ...manifest, base };
    state.twoDModelId = meta.id;
    state.twoDFrame = -1;
    state.twoDImages = [];
    $('#lyr-2d-row').classList.remove('hidden');
    $('#legend-2d-max').textContent = `${fmtNum(manifest.maxDepth, 2)} m`;
    if (state.layers.twoD) ensure2DLayer();
    updateMapLegend();
  } catch (error) {
    // No 2D results for this model.
  }
}

function ensure2DLayer() {
  if (!state.twoD || !map) return;
  if (!twoDOverlay) {
    twoDOverlay = L.imageOverlay(twoDFrameUrl(0), state.twoD.bounds, {
      pane: 'twoDPane',
      opacity: 0.84,
      interactive: false,
      className: 'two-d-overlay',
    });
    twoDOutlineLayer = L.imageOverlay(state.twoD.base + state.twoD.outline, state.twoD.bounds, {
      pane: 'twoDPane',
      opacity: 0.72,
      interactive: false,
      className: 'two-d-outline',
    });
    twoDOverlay.addTo(map);
    twoDOutlineLayer.addTo(map);
    for (let i = 0; i < state.twoD.frames; i += 1) {
      const img = new Image();
      img.decoding = 'async';
      img.src = twoDFrameUrl(i);
      state.twoDImages.push(img);
    }
    state.twoDFrame = -1;
  }
  update2DFrame();
}

function update2DFrame() {
  if (!state.twoD || !twoDOverlay) return;
  if (!state.layers.twoD) {
    if (map && map.hasLayer(twoDOverlay)) map.removeLayer(twoDOverlay);
    if (map && map.hasLayer(twoDOutlineLayer)) map.removeLayer(twoDOutlineLayer);
    return;
  }
  if (!map.hasLayer(twoDOverlay)) twoDOverlay.addTo(map);
  if (!map.hasLayer(twoDOutlineLayer)) twoDOutlineLayer.addTo(map);

  let url = state.twoD.base + state.twoD.maxImage;
  const run = state.activeRun;
  if (run && run.meta.id === state.twoDModelId) {
    const t = run.result.times[Math.min(state.timeIdx, run.result.times.length - 1)];
    const idx = Math.max(0, Math.min(state.twoD.frames - 1, Math.round(t / state.twoD.step) - 1));
    url = twoDFrameUrl(idx);
    state.twoDFrame = idx;
    if (idx + 1 < state.twoD.frames) {
      const next = new Image();
      next.src = twoDFrameUrl(idx + 1);
    }
  }
  if (state.twoDCurrentUrl !== url) {
    twoDOverlay.setUrl(url);
    state.twoDCurrentUrl = url;
  }
}

function buildMap() {
  if (!map) return;
  if (linkGroup) linkGroup.clearLayers();
  if (nodeGroup) nodeGroup.clearLayers();
  if (subGroup) subGroup.clearLayers();
  nodeLayers = new Map();
  linkLayers = new Map();
  subLayers = new Map();

  const meta = mapModel();
  if (!meta) return;

  $('#map-empty').classList.add('hidden');
  const bounds = [];

  for (const sub of meta.subcatchments) {
    if (!sub.polygon || !sub.polygon.length) continue;
    const rings = sub.polygon
      .map((ring) => ring.map(([x, y]) => xyToLatLng(x, y)).filter(Boolean))
      .filter((ring) => ring.length > 2);
    if (!rings.length) continue;
    const fill = impervColor(sub.imperv);
    const poly = L.polygon(rings, {
      pane: 'subcatchPane',
      color: '#3d2f1e',
      weight: 1.35,
      opacity: 0.95,
      fillColor: fill,
      fillOpacity: 0.4,
    });
    poly._baseFill = fill;
    poly.bindTooltip(`${esc(sub.id)} · ${fmtNum(sub.imperv, 0)}% impervious · ${fmtNum(sub.area, 1)} ${meta.units.area}`, { sticky: true, opacity: 0.9 });
    poly.on('click', (e) => {
      L.DomEvent.stopPropagation(e);
      selectObject('sub', sub.id);
    });
    poly.addTo(subGroup);
    subLayers.set(sub.id, poly);
  }

  for (const link of meta.links) {
    const latlngs = (link.path || []).map(([x, y]) => xyToLatLng(x, y)).filter(Boolean);
    if (latlngs.length < 2) continue;
    const line = L.polyline(latlngs, {
      pane: 'linkPane', color: '#9db4bd', weight: 1.3, opacity: 0.9, lineCap: 'round', interactive: false,
    });
    const hit = L.polyline(latlngs, {
      pane: 'linkPane', color: '#0b1f2a', weight: 12, opacity: 0, lineCap: 'round',
    });
    hit.bindTooltip(esc(link.id), { sticky: true, opacity: 0.85 });
    hit.on('click', (e) => {
      L.DomEvent.stopPropagation(e);
      selectObject('link', link.id);
    });
    hit.on('mouseover', () => {
      if (!(state.selection && state.selection.type === 'link' && state.selection.id === link.id)) {
        line.setStyle({ color: '#0b1f2a', weight: 2.6 });
      }
    });
    hit.on('mouseout', () => updateFrame());
    line.addTo(linkGroup);
    hit.addTo(linkGroup);
    linkLayers.set(link.id, line);
    for (const [lat, lng] of latlngs) bounds.push([lat, lng]);
  }

  for (const node of meta.nodes) {
    const ll = xyToLatLng(node.x, node.y);
    if (!ll) continue;
    const isOutfall = node.type === 'outfall';
    const marker = L.circleMarker(ll, {
      pane: 'nodePane',
      radius: isOutfall ? 5 : 2.7,
      color: isOutfall ? '#0b1f2a' : '#2f5d6b',
      weight: isOutfall ? 2 : 1,
      fillColor: isOutfall ? '#0b1f2a' : '#9fc3d0',
      fillOpacity: 0.9,
    });
    marker.bindTooltip(`${esc(node.id)}${isOutfall ? ' · outfall' : ''}`, { sticky: true, opacity: 0.9 });
    marker.on('click', (e) => {
      L.DomEvent.stopPropagation(e);
      selectObject('node', node.id);
    });
    marker.addTo(nodeGroup);
    nodeLayers.set(node.id, marker);
    bounds.push(ll);
  }

  applyLayerVisibility();

  if (bounds.length) {
    const llb = L.latLngBounds(bounds);
    if (llb.isValid()) map.fitBounds(llb, { padding: [26, 26], maxZoom: 16 });
  } else {
    map.setView([28.984, 77.706], 12);
  }

  state.mapModelKey = meta.id;
  updateFrame();
}

/* ------------------------------------------------------------------ */
/* Model UI                                                            */
/* ------------------------------------------------------------------ */

function detectProjection(meta) {
  const pts = (meta.nodes || []).filter((n) => n.x !== null && n.y !== null);
  if (!pts.length) {
    state.isGeo = false;
    return;
  }
  const sample = pts.slice(0, Math.min(40, pts.length));
  state.isGeo = sample.every((n) => Math.abs(n.x) <= 180 && Math.abs(n.y) <= 90);
}

function renderChip() {
  const meta = state.model;
  if (!meta) return;
  $('#chip-name').textContent = meta.name;
  $('#chip-name').title = meta.title || meta.name;
  $('#chip-meta').textContent = `${meta.counts.nodes} nodes · ${fmtNum(meta.totals.conduitKm, 1)} km`;
}

function renderInfo() {
  const meta = state.model;
  if (!meta) return;
  $('#info-title').textContent = meta.title || meta.name;
  const rows = [
    ['File', meta.file],
    ['Units', `${meta.units.flowUnits} · ${meta.options.FLOW_ROUTING || '—'}`],
    ['Infiltration', meta.options.INFILTRATION || '—'],
    ['Period', `${new Date(meta.start).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })} → ${new Date(meta.end).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })}`],
    ['Report step', `${fmtNum(meta.reportStep / 60, 0)} min`],
    ['Network', `${meta.counts.nodes} nodes · ${meta.counts.links} links`],
    ['Subcatchments', `${meta.counts.subcatchments} · ${fmtNum(meta.totals.areaKm2, 2)} km²`],
  ];
  $('#info-kv').innerHTML = rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
  $('#info-path').textContent = meta.path;
}

function renderGageSelect() {
  const meta = state.model;
  if (!meta) return;
  const sel = $('#gage-select');
  sel.innerHTML = '<option value="">As modelled</option>' + meta.gages.map((g) => (
    `<option value="${esc(g.id)}">${esc(g.id)}</option>`
  )).join('');
}

function setModelButtons(enabled = true) {
  const ok = !!enabled && !!(state.model);
  $('#btn-run').disabled = !ok;
  $('#btn-run-options').disabled = !ok;
  $('#model-select').disabled = !ok;
}

async function fetchHealth() {
  if (STATIC_MODE) {
    state.engines = [{
      id: 'wasm6',
      label: 'SWMM 6 WASM',
      short: 'WASM',
      detail: 'OpenSWMM 6.0 alpha · runs in this browser',
      available: true,
    }];
    state.engine = 'wasm6';
    renderEngineSwitch();
    return;
  }
  const res = await fetch('/api/health');
  const data = await res.json();
  state.engines = data.engines || [];
  if (data.wasm && typeof WebAssembly !== 'undefined') {
    state.engines.push({
      id: 'wasm6',
      label: 'SWMM 6 WASM',
      short: 'WASM',
      detail: 'OpenSWMM 6.0 alpha · runs in this browser',
      available: true,
    });
  }
  const available = state.engines.filter((e) => e.available);
  if (!available.length) throw new Error('No SWMM engine is installed.');
  if (!available.some((e) => e.id === state.engine)) state.engine = available[0].id;
  renderEngineSwitch();
}

function renderEngineSwitch() {
  const wrap = $('#engine-switch');
  wrap.innerHTML = state.engines.map((e) => (
    `<button data-engine="${esc(e.id)}" title="${esc(e.detail)}" ${e.available ? '' : 'disabled'}>${esc(e.short)}</button>`
  )).join('');
  $$('#engine-switch button').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.engine === state.engine);
    btn.addEventListener('click', () => setEngine(btn.dataset.engine));
  });
}

function setEngine(id) {
  state.engine = id;
  localStorage.setItem('swmm-viewer-engine', id);
  $$('#engine-switch button').forEach((b) => b.classList.toggle('active', b.dataset.engine === id));
}

async function fetchModels() {
  const res = STATIC_MODE
    ? await fetch('models.json')
    : await fetch('/api/models');
  if (!res.ok) throw new Error('Could not list models');
  const data = await res.json();
  state.models = data.models || [];

  const sel = $('#model-select');
  sel.innerHTML = '';
  const groups = new Map();
  for (const m of state.models) {
    if (!groups.has(m.group)) groups.set(m.group, []);
    groups.get(m.group).push(m);
  }
  for (const [group, items] of groups) {
    const og = document.createElement('optgroup');
    og.label = group;
    for (const m of items) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.name;
      og.appendChild(opt);
    }
    sel.appendChild(og);
  }

  if (!state.models.length) {
    $('#map-empty').textContent = 'No .inp models found';
    return;
  }

  const preferred = state.models.find((m) => /proposed/i.test(m.name) && /scenario/i.test(m.name))
    || state.models.find((m) => /proposed/i.test(m.name))
    || state.models[0];
  sel.value = preferred.id;
  await loadModel(preferred.id);
}

async function loadModel(modelId) {
  if (!modelId) return;
  const token = ++loadToken;
  showLoading('Loading model', 'parsing network');
  try {
    const url = STATIC_MODE
      ? `models/${encodeURIComponent(modelId)}/model.json`
      : '/api/model?id=' + encodeURIComponent(modelId);
    const res = await fetch(url);
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Could not load model');
    const meta = await res.json();
    if (token !== loadToken) return;
    state.model = meta;
    state.activeRun = null;
    state.selection = null;
    state.timeIdx = 0;
    stopPlayback();
    detectProjection(meta);
    renderChip();
    renderInfo();
    renderGageSelect();
    setModelButtons();
    buildMap();
    renderResultsVisibility();
    load2DManifest(meta);
    renderRuns();
    setTab('overview');
  } catch (err) {
    toast(err.message || String(err), true);
  } finally {
    if (token === loadToken) hideLoading();
  }
}

/* ------------------------------------------------------------------ */
/* Runs                                                                */
/* ------------------------------------------------------------------ */

async function runSimulation() {
  if (!state.model) return;
  if (state.engine === 'wasm6') {
    await runWasmSimulation();
    return;
  }
  const engine = state.engine;
  const engineInfo = state.engines.find((e) => e.id === engine) || { label: engine };
  const body = {
    modelId: state.model.id,
    gage: $('#gage-select').value,
    label: $('#run-label').value.trim(),
    engine,
  };

  showLoading(`Running ${engineInfo.label}…`, 'starting engine');
  setModelButtons(false);
  const started = performance.now();
  const ticker = setInterval(() => {
    const secs = Math.round((performance.now() - started) / 1000);
    $('#loading-sub').textContent = `${secs}s · ${state.model.counts.nodes} nodes`;
  }, 1000);

  try {
    const res = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Simulation failed');
    addRun(data.meta, data.result);
    toast(`Solved · ${engineShort(state.activeRun)} · ${data.result.summary.elapsedSec}s`);
  } catch (err) {
    toast(err.message || String(err), true);
  } finally {
    clearInterval(ticker);
    hideLoading();
    setModelButtons(true);
  }
}

function rewriteGageInp(text, newGage) {
  const lines = text.split(/\r?\n/);
  let inSubcatchments = false;
  return lines.map((raw) => {
    const stripped = raw.trim();
    if (stripped.startsWith('[')) {
      inSubcatchments = stripped.toUpperCase().startsWith('[SUBCATCHMENTS]');
      return raw;
    }
    if (inSubcatchments && stripped && !stripped.startsWith(';')) {
      const commentIndex = raw.indexOf(';');
      const code = commentIndex >= 0 ? raw.slice(0, commentIndex) : raw;
      const comment = commentIndex >= 0 ? raw.slice(commentIndex) : '';
      const match = code.match(/^(\s*\S+)(\s+)(\S+)([\s\S]*)$/);
      if (match) return match[1] + match[2] + newGage + match[4] + comment;
    }
    return raw;
  }).join('\n');
}

function getWasmWorker() {
  if (wasmWorker) return wasmWorker;
  wasmWorker = new Worker(`${ASSET_BASE}/wasm/swmm6-worker.js?v=2`, { type: 'module' });
  wasmWorker.onmessage = (event) => {
    const msg = event.data || {};
    if (msg.type === 'progress') {
      if (!wasmPending) return;
      let sub = msg.phase || 'Running';
      if (msg.phase === 'Routing') sub = `Routing · ${Number(msg.steps).toLocaleString()} steps`;
      else if (msg.phase === 'Reading results' && msg.periods) sub = `Reading results · ${msg.current}/${msg.periods}`;
      if (wasmPending.onProgress) wasmPending.onProgress(sub);
      return;
    }
    if (!wasmPending) return;
    const pending = wasmPending;
    wasmPending = null;
    if (msg.type === 'done') {
      pending.resolve(msg);
    } else {
      pending.reject(new Error(msg.message || 'WASM engine failed'));
      wasmWorker.terminate();
      wasmWorker = null;
    }
  };
  wasmWorker.onerror = (event) => {
    if (!wasmPending) return;
    const pending = wasmPending;
    wasmPending = null;
    pending.reject(new Error(event.message || 'WASM worker crashed'));
    wasmWorker.terminate();
    wasmWorker = null;
  };
  return wasmWorker;
}

function trapz(values, dt) {
  if (!values || values.length < 2) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return dt * (sum - 0.5 * (values[0] + values[values.length - 1]));
}

function roundMatrix(matrix, digits) {
  return matrix.map((row) => row.map((v) => Number(Number(v).toFixed(digits))));
}

function finalizeWasmResult(meta, raw, opts) {
  const times = raw.times;
  const reportStep = raw.reportStep;
  const nodeIds = raw.nodeIds;
  const linkIds = raw.linkIds;
  const subIds = raw.subIds;
  const nodeDepth = roundMatrix(raw.nodeDepth, 4);
  const nodeFlood = roundMatrix(raw.nodeFlood, 5);
  const linkFlow = roundMatrix(raw.linkFlow, 4);
  const linkDepth = roundMatrix(raw.linkDepth, 4);
  const subRunoff = roundMatrix(raw.subRunoff, 5);
  const nodeById = new Map(meta.nodes.map((n) => [n.id, n]));
  const linkById = new Map(meta.links.map((l) => [l.id, l]));
  const nodeFull = nodeIds.map((id) => {
    const v = raw.nodeFullById ? raw.nodeFullById[id] : 0;
    return Number((Number.isFinite(v) && v > 0 ? v : (nodeById.get(id)?.maxDepth || 0)).toFixed(4));
  });
  const nodeTypes = nodeIds.map((id) => nodeById.get(id)?.type || 'junction');
  const linkTo = linkIds.map((id) => linkById.get(id)?.to || '');
  const linkFrom = linkIds.map((id) => linkById.get(id)?.from || '');
  const nSteps = times.length;

  const outfallSeries = {};
  for (const o of meta.outfalls) outfallSeries[o] = new Array(nSteps).fill(0);
  linkTo.forEach((to, li) => {
    if (outfallSeries[to]) {
      for (let ti = 0; ti < nSteps; ti += 1) outfallSeries[to][ti] += linkFlow[ti][li];
    }
  });
  const outfallTotal = Array.from({ length: nSteps }, (_, ti) => (
    Object.values(outfallSeries).reduce((sum, series) => sum + series[ti], 0)
  ));
  const runoffTotal = subRunoff.map((row) => row.reduce((a, b) => a + b, 0));
  const floodTotal = nodeFlood.map((row) => row.reduce((a, b) => a + b, 0));

  const nodePeakDepth = nodeIds.map((_, i) => Math.max(...nodeDepth.map((row) => row[i])));
  const nodePeakFlood = nodeIds.map((_, i) => Math.max(...nodeFlood.map((row) => row[i])));
  const nodeFloodVolume = nodeIds.map((_, i) => trapz(nodeFlood.map((row) => row[i]), reportStep));
  const linkPeakFlow = linkIds.map((_, i) => Math.max(...linkFlow.map((row) => row[i])));

  const outfallTable = meta.outfalls.map((o) => {
    const series = outfallSeries[o];
    const peak = Math.max(...series);
    return {
      id: o,
      peak: Number(peak.toFixed(4)),
      volume: Number(trapz(series, reportStep).toFixed(2)),
      peakTime: Number(times[series.indexOf(peak)].toFixed(1)),
    };
  }).sort((a, b) => b.peak - a.peak);

  const floodedTable = nodeIds.map((id, i) => ({ id, i }))
    .filter(({ i }) => nodePeakFlood[i] > 0 || nodeFloodVolume[i] > 0)
    .map(({ id, i }) => ({
      id,
      peak: Number(nodePeakFlood[i].toFixed(4)),
      volume: Number(nodeFloodVolume[i].toFixed(2)),
      maxDepth: Number(nodePeakDepth[i].toFixed(3)),
    }))
    .sort((a, b) => b.volume - a.volume);

  const peakLinksTable = linkIds.map((id, i) => ({
    id,
    from: linkFrom[i],
    to: linkTo[i],
    peak: Number(linkPeakFlow[i].toFixed(4)),
  })).sort((a, b) => b.peak - a.peak);

  const maxDepthIndex = nodePeakDepth.indexOf(Math.max(...nodePeakDepth));
  let maxRatio = 0;
  let maxRatioIndex = maxDepthIndex;
  nodePeakDepth.forEach((depth, i) => {
    if (nodeFull[i] > 0) {
      const ratio = depth / nodeFull[i];
      if (ratio > maxRatio) {
        maxRatio = ratio;
        maxRatioIndex = i;
      }
    }
  });

  const gageUsed = opts.gage || meta.dominantGage;
  const gage = meta.gages.find((g) => g.id === gageUsed);
  const rainSeries = gage ? gage.points : [];
  let rainDepth = 0;
  if (rainSeries.length > 1) {
    let prevT = rainSeries[0][0];
    let prevV = rainSeries[0][1];
    for (let i = 1; i < rainSeries.length; i += 1) {
      const [t, v] = rainSeries[i];
      rainDepth += prevV * Math.max(0, t - prevT) / 3600;
      prevT = t;
      prevV = v;
    }
  }

  const peakOutfall = outfallTotal.length ? Math.max(...outfallTotal) : 0;
  const summary = {
    peakOutfall: Number(peakOutfall.toFixed(4)),
    peakOutfallTime: Number(times[Math.max(0, outfallTotal.indexOf(peakOutfall))].toFixed(1)),
    outfallVolume: Number(trapz(outfallTotal, reportStep).toFixed(1)),
    floodVolume: Number(trapz(floodTotal, reportStep).toFixed(1)),
    runoffVolume: Number(trapz(runoffTotal, reportStep).toFixed(1)),
    rainDepth: Number(rainDepth.toFixed(2)),
    maxNodeDepth: Number(nodePeakDepth[maxDepthIndex].toFixed(3)),
    maxNodeId: nodeIds[maxDepthIndex],
    maxDepthRatio: Number(maxRatio.toFixed(3)),
    maxDepthRatioId: nodeIds[maxRatioIndex],
    peakLinkFlow: Number(Math.max(...linkPeakFlow).toFixed(4)),
    peakLinkId: linkIds[linkPeakFlow.indexOf(Math.max(...linkPeakFlow))],
    wetNodes: nodePeakFlood.filter((v) => v > 0).length,
    warnings: raw.warnings.length,
    elapsedSec: Number((raw.elapsedMs / 1000).toFixed(1)),
    steps: raw.steps,
    routingErrorPct: raw.routingErrorPct,
    runoffErrorPct: raw.runoffErrorPct,
  };

  return {
    times,
    reportStep,
    nodeIds,
    linkIds,
    subIds,
    gageIds: meta.gages.map((g) => g.id),
    nodeDepth,
    nodeFlood,
    nodeFull,
    nodeTypes,
    linkFlow,
    linkDepth,
    subRunoff,
    gageRain: [],
    system: {
      outfallFlow: outfallTotal.map((v) => Number(v.toFixed(4))),
      runoff: runoffTotal.map((v) => Number(v.toFixed(4))),
      flooding: floodTotal.map((v) => Number(v.toFixed(4))),
    },
    outfallSeries: Object.fromEntries(Object.entries(outfallSeries).map(([k, v]) => [k, v.map((x) => Number(x.toFixed(4)))])),
    rainSeries,
    gageUsed,
    summary,
    tables: {
      outfalls: outfallTable,
      flooded: floodedTable.slice(0, 25),
      peakLinks: peakLinksTable.slice(0, 25),
    },
    warnings: raw.warnings.slice(0, 80),
    model: {
      start: meta.start,
      end: meta.end,
      duration: meta.duration,
      units: meta.units,
      title: meta.title,
    },
    engine: opts.engineLabel,
    reportFile: 'model.rpt',
    outFile: 'model.out',
    _artifacts: opts.artifacts,
  };
}

async function runWasmSimulation() {
  if (!state.model) return;
  const meta = state.model;
  const gage = $('#gage-select').value;
  const label = $('#run-label').value.trim();
  showLoading('Running SWMM 6 WASM…', 'loading WebAssembly engine');
  setModelButtons(false);
  try {
    const rawUrl = STATIC_MODE
      ? `models/${encodeURIComponent(meta.id)}/model.inp`
      : '/api/model/raw?id=' + encodeURIComponent(meta.id);
    const rawRes = await fetch(rawUrl);
    if (!rawRes.ok) throw new Error('Could not read the .inp file');
    let inpText = await rawRes.text();
    if (gage) inpText = rewriteGageInp(inpText, gage);

    const worker = getWasmWorker();
    const finished = new Promise((resolve, reject) => {
      wasmPending = {
        resolve,
        reject,
        onProgress: (sub) => { $('#loading-sub').textContent = sub; },
      };
      worker.postMessage({ type: 'run', inpText });
    });
    const msg = await finished;
    const result = finalizeWasmResult(meta, msg.result, {
      gage,
      engineLabel: 'OpenSWMM 6.0 alpha · WASM',
      artifacts: {
        rptText: msg.rptText,
        outBuffer: msg.outBuffer,
      },
    });
    result.runId = 'wasm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    result.label = label || meta.name;
    result.modelId = meta.id;
    result.modelName = meta.name;
    result.engineId = 'wasm6';
    result.engineLabel = 'OpenSWMM 6.0 alpha · WASM';
    result.gageOverride = gage;
    result.createdAt = new Date().toISOString();
    addRun(meta, result);
    toast(`Solved · WASM · ${result.summary.elapsedSec}s`);
  } catch (err) {
    toast(err.message || String(err), true);
  } finally {
    wasmPending = null;
    hideLoading();
    setModelButtons(true);
  }
}

function addRun(meta, result) {
  let artifactUrls = null;
  if (result._artifacts) {
    artifactUrls = {
      rpt: URL.createObjectURL(new Blob([result._artifacts.rptText], { type: 'text/plain' })),
      out: URL.createObjectURL(new Blob([result._artifacts.outBuffer], { type: 'application/octet-stream' })),
    };
  }
  const run = {
    id: result.runId,
    label: result.label,
    color: PALETTE[state.runs.length % PALETTE.length],
    meta,
    result,
    engineId: result.engineId || state.engine,
    engineLabel: result.engineLabel || result.engine,
    gageOverride: result.gageOverride,
    createdAt: result.createdAt,
    artifactUrls,
  };
  run.nodeIndex = new Map(result.nodeIds.map((id, i) => [id, i]));
  run.linkIndex = new Map(result.linkIds.map((id, i) => [id, i]));
  run.subIndex = new Map(result.subIds.map((id, i) => [id, i]));

  state.runs.push(run);
  if (state.runs.length > 6) {
    const removed = state.runs.shift();
    disposeRunArtifacts(removed);
    if (state.activeRun && state.activeRun.id === removed.id) state.activeRun = null;
  }
  state.legendHidden.clear();
  state.tab = 'overview';

  state.model = meta;
  if ($('#model-select').value !== meta.id) {
    const opt = $$('#model-select option').find((o) => o.value === meta.id);
    if (opt) $('#model-select').value = meta.id;
  }
  renderChip();
  renderInfo();
  renderGageSelect();
  if (result.gageOverride) $('#gage-select').value = result.gageOverride;

  activateRun(run, { skipMap: state.mapModelKey === meta.id });
  renderRuns();
  closePopover();
}

function activateRun(run, opts = {}) {
  state.activeRun = run;
  state.model = run.meta;
  state.selection = null;
  state.timeIdx = peakTimeIndex(run);
  state.legendHidden.clear();
  stopPlayback();

  if ($('#model-select').value !== run.meta.id) {
    const opt = $$('#model-select option').find((o) => o.value === run.meta.id);
    if (opt) $('#model-select').value = run.meta.id;
  }
  renderChip();
  renderInfo();
  renderGageSelect();
  populateConduitSelect(run.meta);
  if (run.gageOverride) $('#gage-select').value = run.gageOverride;

  if (!opts.skipMap) buildMap();
  renderResultsVisibility();
  load2DManifest(run.meta);
  renderRuns();
  updateTimeUI();
  setTab(state.tab === 'data' ? 'data' : state.tab);
  updateFrame();
  updateInspector();
}

function peakTimeIndex(run) {
  const series = run.result.system.outfallFlow;
  let best = 0;
  let idx = 0;
  series.forEach((v, i) => { if (v > best) { best = v; idx = i; } });
  return best > 0 ? idx : 0;
}

function renderRuns() {
  $('#run-count').textContent = String(state.runs.length);
  const list = $('#runs-list');
  if (!state.runs.length) {
    list.innerHTML = '<p class="mini">No runs yet.</p>';
    return;
  }
  list.innerHTML = state.runs.map((run) => {
    const active = state.activeRun && state.activeRun.id === run.id;
    const peak = `${fmtNum(run.result.summary.peakOutfall, 1)} ${run.meta.units.flow}`;
    return `
      <div class="run-item ${active ? 'active' : ''}" data-run-id="${esc(run.id)}" style="--run-color:${run.color}">
        <span class="run-dot"></span>
        <div class="run-body">
          <div class="run-label">${esc(run.label)}</div>
          <div class="run-sub">${esc(engineShort(run))} · peak ${esc(peak)}</div>
        </div>
        <button class="run-remove" data-remove title="Remove">×</button>
      </div>`;
  }).join('');

  $$('.run-item', list).forEach((el) => {
    const id = el.dataset.runId;
    const run = state.runs.find((r) => r.id === id);
    if (!run) return;
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-remove]')) return;
      if (!state.activeRun || state.activeRun.id !== id) activateRun(run);
      closePopover();
    });
    $('[data-remove]', el).addEventListener('click', (e) => {
      e.stopPropagation();
      removeRun(id);
    });
  });
}

function disposeRunArtifacts(run) {
  if (!run || !run.artifactUrls) return;
  for (const url of Object.values(run.artifactUrls)) URL.revokeObjectURL(url);
}

function removeRun(id) {
  const idx = state.runs.findIndex((r) => r.id === id);
  if (idx < 0) return;
  disposeRunArtifacts(state.runs[idx]);
  const wasActive = state.activeRun && state.activeRun.id === id;
  state.runs.splice(idx, 1);
  if (wasActive) {
    const next = state.runs[state.runs.length - 1] || null;
    if (next) {
      activateRun(next);
    } else {
      state.activeRun = null;
      state.timeIdx = 0;
      renderResultsVisibility();
      updateTimeUI();
      buildMap();
      updateInspector();
      renderRuns();
    }
  }
  renderRuns();
}

function updateMapLegend() {
  const hasRun = !!state.activeRun;
  const hasSubs = !!(state.model && state.model.subcatchments && state.model.subcatchments.length)
    && state.layers.subs;
  const has2D = !!state.twoD && state.layers.twoD;
  $('#legend-node').classList.toggle('hidden', !hasRun);
  $('#legend-sub').classList.toggle('hidden', !hasSubs);
  $('#legend-2d').classList.toggle('hidden', !has2D);
  $('#map-legend').classList.toggle('hidden', !hasRun && !hasSubs && !has2D);
}

function renderResultsVisibility() {
  const hasRun = !!state.activeRun;
  $('#drawer').classList.toggle('hidden', !hasRun);
  $('#timeline').classList.toggle('hidden', !hasRun);
  updateMapLegend();
  if (hasRun) {
    $('#drawer').classList.remove('collapsed');
    $('#btn-collapse').textContent = '▾';
  }
}

/* ------------------------------------------------------------------ */
/* Animation                                                           */
/* ------------------------------------------------------------------ */

function updateFrame() {
  const run = state.activeRun;
  const meta = mapModel();
  if (!meta) return;
  const nodeById = new Map(meta.nodes.map((n) => [n.id, n]));

  if (!run) {
    const focus = state.layers.twoD;
    nodeLayers.forEach((marker, id) => {
      const node = nodeById.get(id);
      const isOut = node && node.type === 'outfall';
      marker.setStyle({
        radius: isOut ? (focus ? 2.4 : 5) : (focus ? 1.7 : 2.7),
        color: isOut ? '#0b1f2a' : '#2f5d6b',
        weight: isOut ? (focus ? 1 : 2) : 1,
        fillColor: isOut ? '#0b1f2a' : '#9fc3d0',
        fillOpacity: focus ? 0.18 : 0.9,
        opacity: focus ? 0.32 : 1,
      });
    });
    linkLayers.forEach((line) => line.setStyle({
      color: '#9db4bd',
      weight: focus ? 0.8 : 1.3,
      opacity: focus ? 0.3 : 0.9,
    }));
    subLayers.forEach((poly) => poly.setStyle({
      color: '#3d2f1e',
      weight: 1.35,
      opacity: 0.95,
      fillColor: poly._baseFill,
      fillOpacity: 0.4,
    }));
    return;
  }

  const result = run.result;
  const t = Math.min(state.timeIdx, result.times.length - 1);
  const depths = result.nodeDepth[t] || [];
  const floods = result.nodeFlood[t] || [];
  const flows = result.linkFlow[t] || [];
  const flowPeak = Math.max(result.summary.peakLinkFlow, 1e-9);
  const focus = state.layers.twoD;

  for (const [id, marker] of nodeLayers) {
    const i = run.nodeIndex.get(id);
    if (i === undefined) continue;
    const node = nodeById.get(id);
    const full = result.nodeFull[i] || (node && node.maxDepth) || 0;
    const d = depths[i] || 0;
    const flood = floods[i] || 0;
    const ratio = full > 0 ? d / full : 0;
    const isOut = node && node.type === 'outfall';
    const baseR = isOut ? 4.8 : 2.6 + Math.min(3.2, Math.sqrt(Math.max(full, 0)) * 0.9);
    const radius = baseR + Math.min(4, 4.5 * Math.sqrt(Math.max(0, ratio)));
    const selected = state.selection && state.selection.type === 'node' && state.selection.id === id;
    marker.setStyle({
      radius: focus ? Math.min(2.6, radius) : (flood > 0.0005 ? radius + 2 : radius),
      color: selected ? '#0b1f2a' : (flood > 0.0005 ? '#8c1d33' : (isOut ? '#0b1f2a' : '#2f5d6b')),
      weight: selected ? 3 : (flood > 0.0005 ? 2.5 : (isOut ? 2 : 1)),
      fillColor: flood > 0.0005 ? '#c2455e' : (d > 0.005 ? depthColor(ratio) : (isOut ? '#0b1f2a' : '#9fc3d0')),
      fillOpacity: focus ? 0.22 : (flood > 0.0005 ? 0.95 : 0.9),
      opacity: focus ? 0.38 : 1,
    });
  }

  for (const [id, line] of linkLayers) {
    const i = run.linkIndex.get(id);
    if (i === undefined) continue;
    const q = flows[i] || 0;
    const norm = q / flowPeak;
    const selected = state.selection && state.selection.type === 'link' && state.selection.id === id;
    line.setStyle({
      color: selected ? '#0b1f2a' : (q > 0.0005 ? flowColor(norm) : '#b9cbd2'),
      weight: focus ? 0.8 : (selected ? 4 : 1 + 3 * Math.sqrt(Math.max(0, Math.min(1, norm)))),
      opacity: focus ? 0.32 : 0.92,
    });
  }

  for (const [id, poly] of subLayers) {
    const selected = state.selection && state.selection.type === 'sub' && state.selection.id === id;
    poly.setStyle({
      color: selected ? '#0b1f2a' : '#3d2f1e',
      weight: selected ? 2.5 : 1.35,
      opacity: 0.95,
      fillOpacity: 0.4,
    });
  }
}

function updateTimeUI() {
  const run = state.activeRun;
  const slider = $('#time-slider');
  if (!run) {
    slider.max = 0;
    slider.value = 0;
    slider.disabled = true;
    $('#btn-play').disabled = true;
    $('#time-now').textContent = '—';
    $('#time-sub').textContent = '—';
    chart.setCursor(null);
    return;
  }
  const times = run.result.times;
  const idx = Math.min(state.timeIdx, times.length - 1);
  const sec = times[idx];
  slider.max = String(times.length - 1);
  slider.value = String(idx);
  slider.disabled = false;
  $('#btn-play').disabled = false;
  $('#time-now').textContent = clockAt(sec);
  $('#time-sub').textContent = `${dayAt(sec)} · +${hhmm(sec)}`;
  chart.setCursor(sec);
  if (profileVisible()) renderProfile();
  if (state.twoD) update2DFrame();
  updateInspector();
}

function setTime(idx) {
  const run = state.activeRun;
  if (!run) return;
  const n = run.result.times.length;
  state.timeIdx = Math.max(0, Math.min(n - 1, idx));
  updateFrame();
  updateTimeUI();
}

function togglePlay() {
  if (!state.activeRun) return;
  if (state.playing) {
    stopPlayback();
    return;
  }
  const n = state.activeRun.result.times.length;
  if (state.timeIdx >= n - 1) state.timeIdx = 0;
  state.playing = true;
  $('#btn-play').textContent = '❚❚';
  tickPlayback();
}

function tickPlayback() {
  clearTimeout(state.timer);
  if (!state.playing) return;
  const run = state.activeRun;
  if (!run) {
    stopPlayback();
    return;
  }
  if (state.timeIdx >= run.result.times.length - 1) {
    stopPlayback();
    return;
  }
  setTime(state.timeIdx + 1);
  state.timer = setTimeout(tickPlayback, 320 / state.speed);
}

function stopPlayback() {
  state.playing = false;
  clearTimeout(state.timer);
  state.timer = null;
  const btn = $('#btn-play');
  if (btn) btn.textContent = '▶';
}

/* ------------------------------------------------------------------ */
/* Selection + inspector                                               */
/* ------------------------------------------------------------------ */

function selectObject(type, id) {
  state.selection = { type, id };
  const meta = mapModel();
  if (type === 'link' && meta) {
    const link = meta.links.find((l) => l.id === id);
    if (link && link.type === 'conduit') state.selectionView = 'profile';
  }
  const drawer = $('#drawer');
  if (drawer && drawer.classList.contains('collapsed')) {
    drawer.classList.remove('collapsed');
    $('#btn-collapse').textContent = '▾';
  }
  setTab('selection');
  updateFrame();
  updateInspector();
}

function updateInspector() {
  const box = $('#inspector');
  const sel = state.selection;
  const meta = mapModel();
  if (state.tab === 'data') {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  if (!sel || !meta) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }

  const run = state.activeRun;
  const u = units();
  let html = '';

  if (sel.type === 'node') {
    const node = meta.nodes.find((n) => n.id === sel.id);
    if (!node) { box.classList.add('hidden'); return; }
    let depth = null;
    let flood = null;
    let full = node.maxDepth || 0;
    if (run && run.nodeIndex.has(sel.id)) {
      const i = run.nodeIndex.get(sel.id);
      depth = (run.result.nodeDepth[state.timeIdx] || [])[i];
      flood = (run.result.nodeFlood[state.timeIdx] || [])[i];
      full = run.result.nodeFull[i] || full;
    }
    const ratio = full > 0 && depth !== null ? depth / full : null;
    const hgl = (Number(node.invert) || 0) + (depth || 0);
    html = `
      <div class="insp-head">
        <span class="insp-kind">${esc(node.type)}</span>
        <button class="insp-close" data-close>×</button>
      </div>
      <h3>${esc(node.id)}</h3>
      <dl>
        <dt>Depth</dt><dd>${depth === null ? '—' : `${fmtNum(depth, 2)} ${u.depth}`}</dd>
        <dt>Capacity</dt><dd>${ratio === null ? '—' : `${Math.round(ratio * 100)}%`}</dd>
        <dt>HGL</dt><dd>${fmtNum(hgl, 2)} ${u.depth}</dd>
        <dt>Flooding</dt><dd>${flood === null ? '—' : `${fmtNum(flood, 3)} ${u.flow}`}</dd>
      </dl>`;
  } else if (sel.type === 'link') {
    const link = meta.links.find((l) => l.id === sel.id);
    if (!link) { box.classList.add('hidden'); return; }
    let flow = null;
    let linkDepth = null;
    if (run && run.linkIndex.has(sel.id)) {
      const i = run.linkIndex.get(sel.id);
      flow = (run.result.linkFlow[state.timeIdx] || [])[i];
      linkDepth = (run.result.linkDepth[state.timeIdx] || [])[i];
    }
    html = `
      <div class="insp-head">
        <span class="insp-kind link">${esc(link.type)}</span>
        <button class="insp-close" data-close>×</button>
      </div>
      <h3>${esc(link.id)}</h3>
      <dl>
        <dt>Flow</dt><dd>${flow === null ? '—' : `${fmtNum(flow, 2)} ${u.flow}`}</dd>
        <dt>Depth</dt><dd>${linkDepth === null ? '—' : `${fmtNum(linkDepth, 2)} ${u.depth}`}</dd>
        <dt>Route</dt><dd>${esc(link.from)} → ${esc(link.to)}</dd>
      </dl>`;
  } else if (sel.type === 'sub') {
    const sub = meta.subcatchments.find((s) => s.id === sel.id);
    if (!sub) { box.classList.add('hidden'); return; }
    let q = null;
    if (run && run.subIndex.has(sel.id)) {
      const i = run.subIndex.get(sel.id);
      q = (run.result.subRunoff[state.timeIdx] || [])[i];
    }
    html = `
      <div class="insp-head">
        <span class="insp-kind sub">subcatchment</span>
        <button class="insp-close" data-close>×</button>
      </div>
      <h3>${esc(sub.id)}</h3>
      <dl>
        <dt>Runoff</dt><dd>${q === null ? '—' : `${fmtNum(q, 2)} ${u.flow}`}</dd>
        <dt>Area</dt><dd>${fmtNum(sub.area, 1)} ${u.area}</dd>
        <dt>Impervious</dt><dd>${fmtNum(sub.imperv, 0)}%</dd>
      </dl>`;
  }

  box.innerHTML = html;
  box.classList.remove('hidden');
  const close = $('[data-close]', box);
  if (close) {
    close.addEventListener('click', () => {
      state.selection = null;
      updateInspector();
      updateFrame();
      if (state.tab === 'selection') setTab('selection');
    });
  }
}

/* ------------------------------------------------------------------ */
/* Tabs, stats and charts                                              */
/* ------------------------------------------------------------------ */

function setTab(tab) {
  state.tab = tab;
  $$('#chart-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  const isData = tab === 'data';
  const isOverview = tab === 'overview';

  $('#chart-area').classList.toggle('hidden', isData);
  $('#tables').classList.toggle('hidden', !isData);
  $('#stats-strip').classList.toggle('hidden', !isOverview || !state.activeRun);
  $('#drawer').classList.toggle('tall', isData);
  $('#chart-note').classList.toggle('hidden', isData);
  if (isData) $('#chart-note').textContent = '';

  if (isData) renderTables();
  if (isData) {
    $('#inspector').classList.add('hidden');
    $('#drawer').classList.remove('profile-mode');
  } else if (state.selection) {
    updateInspector();
  }
  renderStats();
  renderChart();
  setTimeout(() => { chart.draw(); profileChart.draw(); }, 180);
}

function seriesFor(run, key, index = null) {
  return run.result.times.map((t, i) => [t, index === null ? run.result[key][i] : (run.result[key][i][index] || 0)]);
}

function renderStats() {
  const run = state.activeRun;
  const strip = $('#stats-strip');
  if (!run) {
    strip.innerHTML = '';
    return;
  }
  const u = run.meta.units;
  const s = run.result.summary;
  const bad = s.routingErrorPct !== null && Math.abs(s.routingErrorPct) > 1;
  strip.innerHTML = `
    <div class="stat"><span>Peak outflow</span><strong>${fmtNum(s.peakOutfall, 1)}<em>${esc(u.flow)}</em></strong></div>
    <div class="stat"><span>Outfall volume</span><strong>${fmtNum(s.outfallVolume, 0)}<em>${esc(u.volume)}</em></strong></div>
    <div class="stat"><span>Flooding</span><strong>${fmtNum(s.floodVolume, 0)}<em>${esc(u.volume)}</em></strong></div>
    <div class="stat ${bad ? 'bad' : ''}"><span>Routing error</span><strong>${s.routingErrorPct === null ? '—' : (s.routingErrorPct > 0 ? '+' : '') + s.routingErrorPct.toFixed(2)}<em>%</em></strong></div>`;
}

function selectedConduit(run) {
  if (!run || state.tab !== 'selection' || !state.selection || state.selection.type !== 'link') return null;
  const link = run.meta.links.find((l) => l.id === state.selection.id);
  return link && link.type === 'conduit' ? link : null;
}

function profileVisible() {
  return !!selectedConduit(state.activeRun) && state.selectionView === 'profile';
}

function populateConduitSelect(meta) {
  const sel = $('#conduit-select');
  const conduits = meta.links.filter((l) => l.type === 'conduit');
  sel.innerHTML = '<option value="">Select conduit…</option>' + conduits.map((l) => (
    `<option value="${esc(l.id)}">${esc(l.id)} · ${esc(l.from)} → ${esc(l.to)}</option>`
  )).join('');
}

function updateConduitPicker() {
  const picker = $('#conduit-picker');
  const show = state.tab === 'selection' && !!state.activeRun;
  picker.classList.toggle('hidden', !show);
  if (!show) return;
  const sel = $('#conduit-select');
  sel.value = state.selection && state.selection.type === 'link' ? state.selection.id : '';
}

function updateViewToggle(show) {
  const toggle = $('#view-toggle');
  toggle.classList.toggle('hidden', !show);
  if (show) {
    $$('#view-toggle button').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === state.selectionView);
    });
  }
}

function profileLegendHtml() {
  const items = [
    ['HGL', '#0f766e', false],
    ['Max HGL', 'rgba(30,58,138,0.82)', true],
    ['Rim', '#a08a68', true],
    ['Invert', '#40555f', false],
  ];
  return items.map(([label, color, dashed]) => (
    `<span class="legend-chip"><span class="swatch ${dashed ? 'dashed' : ''}" style="${dashed ? `color:${color}` : `background:${color}`}"></span><span>${label}</span></span>`
  )).join('');
}

function renderProfile() {
  const run = state.activeRun;
  const link = selectedConduit(run);
  if (!link) return false;
  const data = buildProfileData(run.meta, link.id, run, state.timeIdx);
  if (!data) return false;

  $('#chart').classList.add('hidden');
  $('#profile').classList.remove('hidden');
  $('#chart-tip').classList.add('hidden');
  $('#drawer').classList.add('profile-mode');
  $('#chart-empty').classList.add('hidden');
  $('#chart-legend').innerHTML = profileLegendHtml();
  $('#chart-note').classList.remove('hidden');
  $('#chart-note').textContent = `HGL · ${fmtDistance(data.totalLength, data.unit)}`;
  profileChart.setData(data);
  return true;
}

function renderChart() {
  if (!chart) return;
  if (state.tab === 'data') return;

  const run = state.activeRun;
  const u = units();
  const empty = $('#chart-empty');
  const legend = $('#chart-legend');
  const note = $('#chart-note');
  const showProfileToggle = !!selectedConduit(run);
  updateConduitPicker();
  updateViewToggle(showProfileToggle);

  if (showProfileToggle && state.selectionView === 'profile') {
    if (renderProfile()) return;
  }

  $('#profile').classList.add('hidden');
  $('#profile-tip').classList.add('hidden');
  $('#chart').classList.remove('hidden');
  $('#drawer').classList.remove('profile-mode');

  if (!run) {
    chart.setSeries([], {});
    legend.innerHTML = '';
    note.textContent = '';
    empty.textContent = 'Run the model to see results';
    empty.classList.remove('hidden');
    return;
  }

  let series = [];
  let opts = {};
  let noteText = `${u.flow} · ${u.rain}`;

  if (state.tab === 'overview') {
    series = [
      { id: 'rain', label: 'Rain', color: '#3a7ca5', axis: 'rain', type: 'bar', points: run.result.rainSeries || [], width: 1 },
      { id: 'outfall', label: 'Outfall', color: run.color, points: run.result.system.outfallFlow.map((v, i) => [run.result.times[i], v]) },
      { id: 'runoff', label: 'Runoff', color: '#c77d2a', points: run.result.system.runoff.map((v, i) => [run.result.times[i], v]) },
    ];
    opts = { duration: run.result.times[run.result.times.length - 1] };
    noteText = `${u.flow} · ${u.rain}`;
  } else if (state.tab === 'selection') {
    const sel = state.selection;
    if (!sel) {
      chart.setSeries([], { emptyText: 'Click a conduit for its HGL profile' });
      legend.innerHTML = '';
      note.textContent = '';
      empty.textContent = 'Click a conduit for its HGL profile';
      empty.classList.remove('hidden');
      return;
    }
    if (sel.type === 'node') {
      const i = run.nodeIndex.get(sel.id);
      if (i !== undefined) {
        const full = run.result.nodeFull[i] || 0;
        series = [
          { id: 'depth', label: 'Depth', color: run.color, points: seriesFor(run, 'nodeDepth', i) },
          { id: 'capacity', label: 'Capacity', color: '#93a4ab', dash: true, points: [[0, full], [run.result.times[run.result.times.length - 1], full]] },
        ];
        const maxFlood = Math.max(...run.result.nodeFlood.map((row) => row[i] || 0));
        if (maxFlood > 0.0005) {
          series.push({ id: 'flood', label: 'Flooding', color: '#c2455e', points: seriesFor(run, 'nodeFlood', i) });
        }
      }
      noteText = `Node ${sel.id} · depth ${u.depth}`;
    } else if (sel.type === 'link') {
      const i = run.linkIndex.get(sel.id);
      if (i !== undefined) {
        series = [{ id: 'flow', label: 'Flow', color: run.color, points: seriesFor(run, 'linkFlow', i) }];
      }
      const link = run.meta.links.find((l) => l.id === sel.id);
      noteText = link ? `${link.id} · ${link.from} → ${link.to} · flow ${u.flow}` : `Link ${sel.id} · flow ${u.flow}`;
    } else if (sel.type === 'sub') {
      const i = run.subIndex.get(sel.id);
      if (i !== undefined) {
        series = [
          { id: 'rain', label: 'Rain', color: '#3a7ca5', axis: 'rain', type: 'bar', points: run.result.rainSeries || [], width: 1 },
          { id: 'runoff', label: 'Runoff', color: '#c77d2a', points: seriesFor(run, 'subRunoff', i) },
        ];
      }
      noteText = `Subcatchment ${sel.id} · runoff ${u.flow}`;
    }
    opts = { duration: run.result.times[run.result.times.length - 1] };
  } else if (state.tab === 'compare') {
    let duration = 0;
    for (const r of state.runs) duration = Math.max(duration, r.result.times[r.result.times.length - 1]);
    series = state.runs.map((r) => ({
      id: 'run-' + r.id,
      label: `${r.label} · ${engineShort(r)}`,
      color: r.color,
      points: r.result.system.outfallFlow.map((v, i) => [r.result.times[i], v]),
      width: 1.7,
    }));
    opts = { duration, emptyText: 'Run a model to compare' };
    noteText = `${state.runs.length} run${state.runs.length === 1 ? '' : 's'} · outfall ${u.flow}`;
  }

  note.textContent = noteText;
  empty.classList.add('hidden');
  chart.setSeries(series, opts);
  renderLegend(series);
}

function renderLegend(series) {
  const legend = $('#chart-legend');
  legend.innerHTML = series.map((s) => {
    const hidden = state.legendHidden.has(s.id);
    const cls = s.axis === 'rain' ? 'square' : (s.dash ? 'dashed' : '');
    const style = s.axis === 'rain' ? `background:${s.color}` : (s.dash ? `color:${s.color}` : `background:${s.color}`);
    return `<button class="legend-chip ${hidden ? 'off' : ''}" data-series-id="${esc(s.id)}" title="Toggle">
      <span class="swatch ${cls}" style="${style}"></span><span>${esc(s.label)}</span>
    </button>`;
  }).join('');

  $$('.legend-chip', legend).forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.seriesId;
      if (state.legendHidden.has(id)) state.legendHidden.delete(id);
      else state.legendHidden.add(id);
      chart.draw();
      renderLegend(chart.series);
    });
  });
}

/* ------------------------------------------------------------------ */
/* Tables                                                              */
/* ------------------------------------------------------------------ */

function renderTables() {
  const wrap = $('#tables');
  const run = state.activeRun;
  if (!run) {
    wrap.innerHTML = '<p class="mini">No run selected.</p>';
    return;
  }
  const u = run.meta.units;
  const tables = run.result.tables || {};

  const outfalls = (tables.outfalls || []).map((r) => `
    <tr class="outfall"><td class="name">${esc(r.id)}</td><td class="num">${fmtNum(r.peak, 1)}</td><td class="num">${fmtNum(r.volume, 0)}</td><td class="num">${r.peakTime ? clockAt(r.peakTime) : '—'}</td></tr>
  `).join('');

  const flooded = (tables.flooded || []).map((r) => `
    <tr class="flood"><td class="name">${esc(r.id)}</td><td class="num">${fmtNum(r.peak, 2)}</td><td class="num">${fmtNum(r.volume, 0)}</td><td class="num">${fmtNum(r.maxDepth, 2)}</td></tr>
  `).join('');

  const links = (tables.peakLinks || []).map((r) => `
    <tr><td class="name">${esc(r.id)}</td><td>${esc(r.from)} → ${esc(r.to)}</td><td class="num">${fmtNum(r.peak, 1)}</td></tr>
  `).join('');

  const warnings = run.result.warnings || [];
  const warningItems = warnings.slice(0, 40).map((w) => `<li>${esc(w)}</li>`).join('');

  wrap.innerHTML = `
    <div class="data-actions">
      <span>${esc(engineShort(run))}</span>
      <span class="spacer"></span>
      <a href="${run.artifactUrls ? run.artifactUrls.rpt : `/api/run/${encodeURIComponent(run.id)}/report`}" target="_blank" rel="noopener">Download .rpt</a>
      <a href="${run.artifactUrls ? run.artifactUrls.out : `/api/run/${encodeURIComponent(run.id)}/out`}" target="_blank" rel="noopener">Download .out</a>
    </div>
    <div class="table-grid">
      <section class="table-card">
        <h4>Outfalls <span>· peak / volume</span></h4>
        <table class="data">
          <thead><tr><th>Name</th><th class="num">${esc(u.flow)}</th><th class="num">${esc(u.volume)}</th><th class="num">At</th></tr></thead>
          <tbody>${outfalls || '<tr><td colspan="4">No outfall flow.</td></tr>'}</tbody>
        </table>
      </section>
      <section class="table-card">
        <h4>Flooded nodes <span>· top 25</span></h4>
        <table class="data">
          <thead><tr><th>Name</th><th class="num">${esc(u.flow)}</th><th class="num">${esc(u.volume)}</th><th class="num">${esc(u.depth)}</th></tr></thead>
          <tbody>${flooded || '<tr><td colspan="4">No flooding.</td></tr>'}</tbody>
        </table>
      </section>
      <section class="table-card">
        <h4>Peak links <span>· top 25</span></h4>
        <table class="data">
          <thead><tr><th>Link</th><th>Route</th><th class="num">${esc(u.flow)}</th></tr></thead>
          <tbody>${links || '<tr><td colspan="3">No link flow.</td></tr>'}</tbody>
        </table>
      </section>
    </div>
    <details class="warnings">
      <summary>Engine warnings · ${warnings.length}</summary>
      ${warningItems ? `<ul class="warning-list">${warningItems}</ul>` : '<p class="mini">None.</p>'}
    </details>`;
}

/* ------------------------------------------------------------------ */
/* Popovers, loading, toast                                            */
/* ------------------------------------------------------------------ */

function openPopover(id) {
  closePopover();
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove('hidden');
  $('#pop-backdrop').classList.remove('hidden');
  state.openPopover = id;
}

function closePopover() {
  if (state.openPopover) {
    const el = document.getElementById(state.openPopover);
    if (el) el.classList.add('hidden');
  }
  $('#pop-backdrop').classList.add('hidden');
  state.openPopover = null;
}

function togglePopover(id) {
  if (state.openPopover === id) closePopover();
  else openPopover(id);
}

function showLoading(title, sub) {
  $('#loading-title').textContent = title;
  $('#loading-sub').textContent = sub || '';
  $('#loading').classList.remove('hidden');
}

function hideLoading() {
  $('#loading').classList.add('hidden');
}

let toastTimer = null;
function toast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), isError ? 6500 : 3500);
}

async function uploadModel(file) {
  if (!file) return;
  const fd = new FormData();
  fd.append('file', file);
  showLoading('Uploading model', file.name);
  try {
    const res = await fetch('/api/upload', { method: 'POST', body: fd });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Upload failed');
    await fetchModels();
    const sel = $('#model-select');
    if ($$('option', sel).some((o) => o.value === data.id)) {
      sel.value = data.id;
      await loadModel(data.id);
    }
    closePopover();
    toast('Model uploaded');
  } catch (err) {
    toast(err.message || String(err), true);
  } finally {
    hideLoading();
  }
}

/* ------------------------------------------------------------------ */
/* Wire-up                                                             */
/* ------------------------------------------------------------------ */

function bindEvents() {
  $('#model-select').addEventListener('change', (e) => loadModel(e.target.value));
  $('#btn-run').addEventListener('click', runSimulation);

  $('#btn-run-options').addEventListener('click', () => togglePopover('pop-run'));
  $('#btn-run-sheet').addEventListener('click', () => {
    closePopover();
    runSimulation();
  });
  $('#btn-runs').addEventListener('click', () => { renderRuns(); togglePopover('pop-runs'); });
  $('#btn-info').addEventListener('click', () => togglePopover('pop-info'));
  $('#btn-layers').addEventListener('click', () => togglePopover('pop-layers'));
  $('#btn-fit').addEventListener('click', () => {
    if (!state.model) return;
    const pts = Array.from(nodeLayers.values()).map((m) => m.getLatLng()).filter(Boolean);
    if (pts.length) map.fitBounds(L.latLngBounds(pts), { padding: [22, 22], maxZoom: 16 });
  });

  $$('.pop-close').forEach((b) => b.addEventListener('click', closePopover));

  document.addEventListener('pointerdown', (e) => {
    if (!state.openPopover) return;
    const pop = document.getElementById(state.openPopover);
    if (pop && pop.contains(e.target)) return;
    if (e.target.closest('#btn-run-options, #btn-runs, #btn-info, #btn-layers')) return;
    closePopover();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePopover();
  });

  $('#btn-upload').addEventListener('click', () => $('#file-input').click());
  $('#file-input').addEventListener('change', (e) => {
    uploadModel(e.target.files && e.target.files[0]);
    e.target.value = '';
  });

  $('#btn-play').addEventListener('click', togglePlay);
  $('#time-slider').addEventListener('input', (e) => {
    stopPlayback();
    setTime(Number(e.target.value));
  });
  $('#speed').addEventListener('change', (e) => { state.speed = Number(e.target.value); });

  $$('#chart-tabs button').forEach((btn) => {
    btn.addEventListener('click', () => setTab(btn.dataset.tab));
  });

  $('#view-toggle').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-view]');
    if (!btn) return;
    state.selectionView = btn.dataset.view;
    renderChart();
  });

  $('#conduit-select').addEventListener('change', (e) => {
    if (e.target.value) selectObject('link', e.target.value);
  });

  $('#btn-collapse').addEventListener('click', () => {
    const drawer = $('#drawer');
    drawer.classList.toggle('collapsed');
    $('#btn-collapse').textContent = drawer.classList.contains('collapsed') ? '▴' : '▾';
    setTimeout(() => chart.draw(), 200);
  });

  $('#lyr-nodes').addEventListener('change', (e) => { state.layers.nodes = e.target.checked; applyLayerVisibility(); });
  $('#lyr-links').addEventListener('change', (e) => { state.layers.links = e.target.checked; applyLayerVisibility(); });
  $('#lyr-subs').addEventListener('change', (e) => {
    state.layers.subs = e.target.checked;
    applyLayerVisibility();
    updateMapLegend();
  });

  $('#lyr-2d').addEventListener('change', (e) => {
    state.layers.twoD = e.target.checked;
    if (e.target.checked) {
      if (state.layers.subs) {
        state.twoDSavedSubs = true;
        state.layers.subs = false;
        $('#lyr-subs').checked = false;
        applyLayerVisibility();
      }
      ensure2DLayer();
    } else {
      if (state.twoDSavedSubs) {
        state.layers.subs = true;
        $('#lyr-subs').checked = true;
        state.twoDSavedSubs = null;
        applyLayerVisibility();
      }
      update2DFrame();
    }
    updateFrame();
    updateMapLegend();
  });

  $('#basemap-select').addEventListener('change', (e) => setBasemap(e.target.value));

  $('#utm-zone').addEventListener('change', (e) => {
    const z = Math.max(1, Math.min(60, Number(e.target.value) || 43));
    state.utmZone = z;
    localStorage.setItem('swmm-viewer-utm-zone', String(z));
    buildMap();
  });

  window.addEventListener('keydown', (e) => {
    if (e.target.matches('input, select, textarea')) return;
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    if (e.code === 'ArrowRight') { stopPlayback(); setTime(state.timeIdx + 1); }
    if (e.code === 'ArrowLeft') { stopPlayback(); setTime(state.timeIdx - 1); }
  });
}

async function init() {
  initMap();
  chart = new TimeChart($('#chart'), $('#chart-tip'));
  profileChart = new ProfileChart($('#profile'), $('#profile-tip'));
  bindEvents();
  if (STATIC_MODE) {
    $('#btn-upload').classList.add('hidden');
    $('#run-options-note').textContent = 'Runs locally in this browser with the SWMM WebAssembly engine.';
  }
  $('#utm-zone').value = state.utmZone;
  $('#basemap-select').value = state.basemap;

  try {
    await fetchHealth();
  } catch (err) {
    toast(err.message || String(err), true);
    return;
  }
  try {
    await fetchModels();
  } catch (err) {
    toast(err.message || String(err), true);
    $('#map-empty').textContent = 'Could not reach the pySWMM server.';
  }
}

document.addEventListener('DOMContentLoaded', init);

