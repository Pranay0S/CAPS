'use strict';
/* CAPS IV pump testbench - browser client. No dependencies. */

const WINDOW_MS = 60_000;
const MAX_TLM = 3000;      // ~5 min at 10 Hz kept client-side for charts
const MAX_EVENTS = 5000;
const MAX_LOG_ROWS = 1000;
const MAX_RUNS = 200;
const LEVELS = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };
const OCCLUSION_KPA = 40;  // PUMP_OCCLUSION_KPA in firmware/include/fw/fw_config.h
const PRESS_METER_MAX = 50;
const TITLE = document.title;

const $ = (id) => document.getElementById(id);

const state = {
  tlm: [],
  events: [],
  runs: [],          // one entry per ground-truth attack period, see trackRuns()
  latest: null,
  hoverTick: null,
};

// ---- formatting ------------------------------------------------------------------

const fmt = (v, d = 1) => (v == null || Number.isNaN(v) ? '—' : Number(v).toFixed(d));
const secs = (ms) => (ms == null ? '' : (ms / 1000).toFixed(1));
const signed = (v, d = 1) => (v == null || Number.isNaN(v) ? '' : (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(d));

function setBadge(el, text, tone) {
  el.textContent = text;
  if (tone) el.dataset.tone = tone;
  else delete el.dataset.tone;
}

function setDelta(el, delta, decimals, threshold) {
  if (delta == null || Number.isNaN(delta)) {
    el.textContent = '';
    return;
  }
  el.textContent = 'Δ ' + signed(delta, decimals);
  if (threshold != null && Math.abs(delta) > threshold) el.dataset.tone = 'warning';
  else delete el.dataset.tone;
}

function setMeter(fill, value, max, tone) {
  const pct = Math.max(0, Math.min(1, (value ?? 0) / max)) * 100;
  fill.style.width = pct + '%';
  const meter = fill.parentElement;
  meter.setAttribute('aria-valuenow', fmt(value, 1));
  if (tone) meter.dataset.tone = tone;
  else delete meter.dataset.tone;
}

const STATE_TONE = { RUNNING: 'good', COMPLETE: 'good', PAUSED: 'warning', ALARM: 'critical' };

function renderStatus(t) {
  if (!t) return;
  setBadge($('st-state'), t.state, STATE_TONE[t.state]);
  setBadge($('st-alarm'), t.alarm, t.alarm === 'NONE' ? null : 'critical');
  setBadge($('st-attack'), t.attack, t.attack === 'NONE' ? null : 'serious');
  setBadge($('st-anomaly'), t.anomaly.replaceAll('|', ' '), t.anomaly === 'NONE' ? null : 'warning');
  renderVerdict(t);
  $('st-time').textContent = `${secs(t.tick_ms)} s`;

  if (document.body.dataset.pump !== t.state) document.body.dataset.pump = t.state;
  const title = t.state === 'ALARM' ? 'ALARM ' + t.alarm + ' | ' + TITLE : TITLE;
  if (document.title !== title) document.title = title;

  $('t-target').textContent = fmt(t.target_rate, 1);
  $('t-vtbi').textContent = t.vtbi > 0 ? 'VTBI ' + fmt(t.vtbi, 1) + ' ml' : 'VTBI no limit';

  $('t-flow').textContent = fmt(t.flow_meas, 1);
  $('t-flow-true').textContent = fmt(t.flow_true, 1);
  setDelta($('t-flow-delta'), t.flow_meas - t.flow_true, 1, Math.max(5, 0.1 * t.target_rate));

  $('t-press').textContent = fmt(t.pressure_meas, 1);
  $('t-press-true').textContent = fmt(t.pressure_true, 1);
  setDelta($('t-press-delta'), t.pressure_meas - t.pressure_true, 1, 5);
  const p = t.pressure_meas ?? 0;
  setMeter($('m-press'), p, PRESS_METER_MAX,
    p >= OCCLUSION_KPA ? 'critical' : p >= 0.75 * OCCLUSION_KPA ? 'warning' : null);

  $('t-vol').textContent = fmt(t.volume_est, 3);
  $('t-vol-true').textContent = fmt(t.volume_true, 3);
  setDelta($('t-vol-delta'), t.volume_est - t.volume_true, 3);

  $('t-duty').textContent = fmt(t.duty * 100, 1);
  setMeter($('m-duty'), t.duty * 100, 100);
}

$('m-press-limit').style.left = (OCCLUSION_KPA / PRESS_METER_MAX) * 100 + '%';
$('m-press-limit').title = 'Occlusion limit ' + OCCLUSION_KPA + ' kPa';
$('m-press').parentElement.setAttribute('aria-valuemax', String(PRESS_METER_MAX));

// ---- attack runs & detection -------------------------------------------------------
//
// A run is one stretch of telemetry with the same ground-truth attack. It counts as
// detected at the first tick inside it where the firmware reacts: a monitor flag,
// or a new alarm (RAM tamper shows up as MEM_CORRUPT, not as a monitor flag).

let runsDirty = true;

function trackRuns(t, prev) {
  const last = state.runs[state.runs.length - 1];
  const live = last && last.end == null ? last : null;
  if (live && live.attack !== t.attack) {
    live.end = t.tick_ms;
    runsDirty = true;
  }
  if (t.attack === 'NONE') return;

  let run = live && live.end == null ? live : null;
  if (!run) {
    // compare against the alarm from before the attack: a tamper trips MEM_CORRUPT on its first frame
    run = { attack: t.attack, start: t.tick_ms, end: null, alarmBefore: prev ? prev.alarm : 'NONE', detectedAt: null, by: null };
    state.runs.push(run);
    if (state.runs.length > MAX_RUNS) state.runs.shift();
    runsDirty = true;
  }
  if (run.detectedAt == null) {
    if (t.anomaly !== 'NONE') {
      run.detectedAt = t.tick_ms;
      run.by = t.anomaly.replaceAll('|', ', ');
      runsDirty = true;
    } else if (t.alarm !== 'NONE' && t.alarm !== run.alarmBefore) {
      run.detectedAt = t.tick_ms;
      run.by = t.alarm + ' alarm';
      runsDirty = true;
    }
  }
}

function liveRun() {
  const last = state.runs[state.runs.length - 1];
  return last && last.end == null ? last : null;
}

function renderVerdict(t) {
  const el = $('st-verdict');
  const run = liveRun();
  if (run && run.detectedAt != null) {
    const lag = run.detectedAt - run.start;
    setBadge(el, lag === 0 ? 'Detected on first frame' : 'Detected after ' + secs(lag) + ' s', 'good');
  } else if (run) {
    setBadge(el, 'Undetected for ' + secs(t.tick_ms - run.start) + ' s', 'serious');
  } else if (t.anomaly !== 'NONE') {
    setBadge(el, 'Flags with no attack', 'warning');
  } else {
    setBadge(el, 'No attack', null);
  }
}

function runOutcome(run) {
  if (run.detectedAt != null) {
    const lag = run.detectedAt - run.start;
    return ['detected', lag === 0 ? 'Detected on the first attacked frame' : 'Detected after ' + secs(lag) + ' s'];
  }
  if (run.end == null) return ['pending', 'Not detected yet'];
  return ['missed', 'Missed'];
}

function renderRuns() {
  if (!runsDirty) return;
  runsDirty = false;
  const list = $('runs');
  const items = state.runs.slice().reverse().map((run) => {
    const li = document.createElement('li');
    li.className = 'run';
    const [outcome, text] = runOutcome(run);
    li.dataset.outcome = outcome;
    if (run.end == null) li.dataset.live = '';
    const name = document.createElement('span');
    name.className = 'run-name';
    name.textContent = run.attack;
    const time = document.createElement('span');
    time.className = 'run-time';
    time.textContent = run.end == null ? 'from ' + secs(run.start) + ' s' : secs(run.start) + '–' + secs(run.end) + ' s';
    const out = document.createElement('span');
    out.className = 'run-outcome';
    out.textContent = text;
    li.append(name, time, out);
    if (run.by) {
      const by = document.createElement('span');
      by.className = 'run-by';
      by.textContent = 'by ' + run.by;
      by.title = by.textContent;
      li.append(by);
    }
    return li;
  });
  list.replaceChildren(...items);
  $('runs-empty').hidden = items.length > 0;
  const done = state.runs.filter((r) => r.end != null || r.detectedAt != null);
  const caught = done.filter((r) => r.detectedAt != null).length;
  $('runs-score').textContent = done.length ? caught + ' of ' + done.length + ' detected' : '';
}

// ---- charts --------------------------------------------------------------------------

const charts = [];
let drawPending = false;
function requestDraw() {
  if (drawPending) return;
  drawPending = true;
  requestAnimationFrame(() => {
    drawPending = false;
    for (const c of charts) c.draw(state.tlm);
  });
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function niceStep(span, target = 5) {
  const raw = span / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  return (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
}

class LineChart {
  constructor(canvas, legendEl, { series, thresholds = [], minMax = 10, decimals = 1 }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.series = series;
    this.thresholds = thresholds;
    this.minMax = minMax;
    this.decimals = decimals;
    this.pad = { l: 44, r: 12, t: 16, b: 22 };   // top padding holds the monitor-flag lane
    this.renderLegend(legendEl);
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
  }

  renderLegend(el) {
    const items = this.series.map((s) =>
      `<li><span class="swatch${s.dash ? ' dashed' : ''}" style="border-color:var(${s.color})"></span>${s.label}</li>`);
    for (const th of this.thresholds) {
      items.push(`<li><span class="swatch dashed" style="border-color:var(${th.color})"></span>${th.label}</li>`);
    }
    items.push('<li><span class="swatch band"></span>attack active</li>');
    items.push('<li><span class="swatch flag"></span>monitor flag</li>');
    el.innerHTML = items.join('');
  }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    const { clientWidth: w, clientHeight: h } = this.canvas;
    this.w = w;
    this.h = h;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    requestDraw();
  }

  xOf(tick) {
    return this.pad.l + ((tick - this.t0) / WINDOW_MS) * (this.w - this.pad.l - this.pad.r);
  }

  tickAt(x) {
    return this.t0 + ((x - this.pad.l) / (this.w - this.pad.l - this.pad.r)) * WINDOW_MS;
  }

  yOf(v) {
    return this.pad.t + (1 - v / this.yMax) * (this.h - this.pad.t - this.pad.b);
  }

  draw(data) {
    const { ctx, w, h, pad } = this;
    if (!w || !h) return;
    ctx.clearRect(0, 0, w, h);

    const last = data.length ? data[data.length - 1].tick_ms : 0;
    this.t0 = Math.max(0, last - WINDOW_MS);
    const visible = data.filter((d) => d.tick_ms >= this.t0);

    let max = this.minMax;
    for (const d of visible) for (const s of this.series) if (d[s.key] > max) max = d[s.key];
    for (const th of this.thresholds) max = Math.max(max, th.value);
    const step = niceStep(max * 1.08);
    this.yMax = Math.ceil((max * 1.08) / step) * step;

    const colors = {
      grid: cssVar('--grid'), text: cssVar('--text-3'), band: cssVar('--attack-band'), surface: cssVar('--surface'),
      flag: cssVar('--warning'),
    };
    const plotR = w - pad.r;

    // attack bands (ground truth); a new band starts whenever the attack changes
    const bands = [];
    for (const d of visible) {
      const open = bands[bands.length - 1];
      if (open && open.end == null && open.name !== d.attack) open.end = d.tick_ms;
      if (d.attack !== 'NONE' && (!open || open.end != null)) bands.push({ name: d.attack, start: d.tick_ms, end: null });
    }
    ctx.font = '11px ' + cssVar('--mono');
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    bands.forEach((b, i) => {
      const x0 = Math.max(pad.l, this.xOf(b.start));
      const x1 = Math.min(plotR, this.xOf(b.end ?? last));
      ctx.fillStyle = colors.band;
      ctx.fillRect(x0, pad.t, Math.max(2, x1 - x0), h - pad.t - pad.b);
      // label it if the text fits before the next band (narrow spikes still get a name)
      const room = (i + 1 < bands.length ? this.xOf(bands[i + 1].start) : plotR) - x0;
      if (ctx.measureText(b.name).width + 8 <= room) {
        ctx.fillStyle = colors.text;
        ctx.fillText(b.name, x0 + 4, pad.t + 13);
      }
    });

    // monitor-flag lane above the plot: one mark per flagged control period
    if (visible.length > 1) {
      const period = Math.max(1, visible[1].tick_ms - visible[0].tick_ms);
      const pw = Math.max(2, (period / WINDOW_MS) * (w - pad.l - pad.r));
      ctx.fillStyle = colors.flag;
      for (const d of visible) {
        if (d.anomaly === 'NONE') continue;
        const x = this.xOf(d.tick_ms) - pw;
        ctx.fillRect(Math.max(pad.l, x), pad.t - 11, pw, 6);
      }
    }

    // grid + y axis
    ctx.strokeStyle = colors.grid;
    ctx.fillStyle = colors.text;
    ctx.lineWidth = 1;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let v = 0; v <= this.yMax + 1e-9; v += step) {
      const y = Math.round(this.yOf(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(w - pad.r, y);
      ctx.stroke();
      ctx.fillText(String(+v.toFixed(2)), pad.l - 6, y);
    }
    // x axis labels: seconds of sim time
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const firstSec = Math.ceil(this.t0 / 10_000) * 10;
    for (let s = firstSec; s * 1000 <= this.t0 + WINDOW_MS; s += 10) {
      ctx.fillText(`${s}s`, this.xOf(s * 1000), h - pad.b + 6);
    }

    // thresholds
    for (const th of this.thresholds) {
      const y = Math.round(this.yOf(th.value)) + 0.5;
      ctx.strokeStyle = cssVar(th.color);
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(w - pad.r, y);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // series
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (const s of this.series) {
      ctx.strokeStyle = cssVar(s.color);
      ctx.setLineDash(s.dash ? [6, 4] : []);
      ctx.beginPath();
      let started = false;
      for (const d of visible) {
        const v = d[s.key];
        if (v == null) {
          started = false;
          continue;
        }
        const x = this.xOf(d.tick_ms);
        const y = this.yOf(Math.min(v, this.yMax));
        if (started) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
        started = true;
      }
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // crosshair
    if (state.hoverTick != null && state.hoverTick >= this.t0) {
      const rec = nearest(visible, state.hoverTick);
      if (rec) {
        const x = Math.round(this.xOf(rec.tick_ms)) + 0.5;
        ctx.strokeStyle = colors.text;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, pad.t);
        ctx.lineTo(x, h - pad.b);
        ctx.stroke();
        for (const s of this.series) {
          if (rec[s.key] == null) continue;
          ctx.fillStyle = cssVar(s.color);
          ctx.strokeStyle = colors.surface;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(x, this.yOf(Math.min(rec[s.key], this.yMax)), 4, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
    }
  }
}

function nearest(arr, tick) {
  if (!arr.length) return null;
  let lo = 0;
  let hi = arr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].tick_ms < tick) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(arr[lo - 1].tick_ms - tick) < Math.abs(arr[lo].tick_ms - tick)) lo--;
  return arr[lo];
}

const flowChart = new LineChart($('chart-flow'), $('legend-flow'), {
  series: [
    { key: 'target_rate', label: 'target', color: '--series-ref', dash: true },
    { key: 'flow_meas', label: 'measured (firmware view)', color: '--series-1' },
    { key: 'flow_true', label: 'true (plant)', color: '--series-2' },
  ],
  minMax: 50,
});
const pressChart = new LineChart($('chart-press'), $('legend-press'), {
  series: [
    { key: 'pressure_meas', label: 'measured', color: '--series-1' },
    { key: 'pressure_true', label: 'true', color: '--series-2' },
  ],
  thresholds: [{ value: 40, label: 'occlusion limit 40 kPa', color: '--critical' }],
  minMax: 20,
});
charts.push(flowChart, pressChart);

// hover: shared crosshair, per-chart tooltip
const tooltip = $('tooltip');
for (const chart of charts) {
  chart.canvas.addEventListener('mousemove', (ev) => {
    const r = chart.canvas.getBoundingClientRect();
    const x = ev.clientX - r.left;
    const tick = chart.tickAt(x);
    const rec = nearest(state.tlm, tick);
    // nothing under the pointer (left of the axis, or past the newest sample)
    if (!rec || x < chart.pad.l || Math.abs(rec.tick_ms - tick) > 500) {
      if (state.hoverTick != null) {
        state.hoverTick = null;
        requestDraw();
      }
      tooltip.hidden = true;
      return;
    }
    state.hoverTick = tick;
    const rows = chart.series.map((s) =>
      `<div class="tt-row"><span><i class="tt-key" style="background:var(${s.color})"></i>${s.label}</span><b>${fmt(rec[s.key], 2)}</b></div>`).join('');
    tooltip.innerHTML = '<div class="tt-time">t = ' + secs(rec.tick_ms) + ' s, ' + rec.state + '</div>' + rows +
      (rec.attack !== 'NONE' || rec.anomaly !== 'NONE'
        ? '<div class="tt-attack">attack ' + rec.attack + ', flags ' + rec.anomaly.replaceAll('|', ' ') + '</div>' : '');
    tooltip.hidden = false;
    const host = chart.canvas.closest('.charts').getBoundingClientRect();
    const left = ev.clientX - host.left + 14;
    const maxLeft = host.width - tooltip.offsetWidth - 8;
    tooltip.style.left = `${left > maxLeft ? ev.clientX - host.left - tooltip.offsetWidth - 14 : left}px`;
    tooltip.style.top = `${ev.clientY - host.top + 12}px`;
    requestDraw();
  });
  chart.canvas.addEventListener('mouseleave', () => {
    state.hoverTick = null;
    tooltip.hidden = true;
    requestDraw();
  });
}

// ---- event log ------------------------------------------------------------------------

const logBody = $('log-body');
const logWrap = $('log-wrap');
const levelSel = $('log-level');
const follow = $('log-follow');

function logRow(e) {
  const tr = document.createElement('tr');
  tr.dataset.level = e.level;
  tr.dataset.type = e.type;
  for (const v of [secs(e.tick_ms), e.type, e.level, e.module, e.message]) {
    const td = document.createElement('td');
    td.textContent = v ?? '';
    tr.appendChild(td);
  }
  return tr;
}

function passesFilter(e) {
  return (LEVELS[e.level] ?? 1) >= LEVELS[levelSel.value];
}

function appendLog(e) {
  if (!passesFilter(e)) return;
  logBody.appendChild(logRow(e));
  while (logBody.childElementCount > MAX_LOG_ROWS) logBody.firstElementChild.remove();
  if (follow.checked) logWrap.scrollTop = logWrap.scrollHeight;
}

function rebuildLog() {
  logBody.replaceChildren(...state.events.filter(passesFilter).slice(-MAX_LOG_ROWS).map(logRow));
  logWrap.scrollTop = logWrap.scrollHeight;
}
levelSel.addEventListener('change', rebuildLog);

// ---- terminal ------------------------------------------------------------------------------

const termOut = $('term-out');
const termInput = $('term-input');
const cmdHistory = [];
let histIdx = 0;

const COMPLETIONS = [
  'attack spike', 'attack drift', 'attack replay', 'attack freeze', 'attack dropout', 'attack noise',
  'attack tamper', 'attack clear', 'fault occlusion on', 'fault occlusion off',
  'start', 'pause', 'stop', 'clear', 'status', 'rate', 'vtbi', 'ids on', 'ids off',
  'rnn on', 'rnn off',
  'loglevel debug', 'loglevel info', 'loglevel warn', 'help', 'cls',
];

const HELP = [
  ['attack spike   [mag=60] [samples=6]', 'transient on flow & pressure'],
  ['attack drift   [rate=0.4] [samples]', 'growing bias, ml/h per sample'],
  ['attack replay  [window=50] [samples]', 'loop recorded frames (old seq)'],
  ['attack freeze  [-] [samples]', 'hold last reading'],
  ['attack dropout [-] [samples]', 'swallow frames (jamming)'],
  ['attack noise   [sigma=25] [samples]', 'heavy Gaussian noise'],
  ['attack tamper  <rate>', 'overwrite setpoint RAM'],
  ['attack clear', 'stop active attack'],
  ['fault occlusion on|off', 'physical occlusion (not an attack)'],
  ['start pause stop clear status', 'pump console'],
  ['rate <ml/h>  vtbi <ml>  ids on|off', ''],
  ['rnn on|off', 'GRU detector: on = alarm, off = log only'],
  ['loglevel debug|info|warn|error', ''],
  ['cls', 'clear this terminal'],
];

function tprint(text, cls) {
  const div = document.createElement('div');
  if (cls) div.className = cls;
  div.textContent = text;
  const atBottom = termOut.scrollHeight - termOut.scrollTop - termOut.clientHeight < 30;
  termOut.appendChild(div);
  while (termOut.childElementCount > 800) termOut.firstElementChild.remove();
  if (atBottom) termOut.scrollTop = termOut.scrollHeight;
}

function termEvent(e) {
  const t = e.tick_ms != null ? `${secs(e.tick_ms).padStart(6)}s ` : '        ';
  if (e.type === 'CMD') tprint(`${t}${e.module === 'cli' ? '[cli] ' : '› '}${e.message}`, 'cmd');
  else if (e.type === 'ACK') tprint(`${t}✓ ${e.module}: ${e.message}`, 'ok');
  else if (e.type === 'ERR') tprint(`${t}✗ ${e.module}: ${e.message}`, 'err');
  else if (e.level === 'ERROR') tprint(`${t}■ ${e.module}: ${e.message}`, 'err');
  else if (e.level === 'WARN') tprint(`${t}▲ ${e.module}: ${e.message}`, 'warn');
  else if (e.module === 'SIM' || e.module === 'SERVER') tprint(`${t}  ${e.module}: ${e.message}`, 'dim');
}

async function send(line) {
  try {
    const r = await fetch('/api/cmd', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ line, source: 'gui' }),
    });
    const body = await r.json();
    if (!body.ok) tprint(`✗ ${body.error}`, 'err');
    return body.ok;
  } catch (err) {
    tprint(`✗ server unreachable (${err.message})`, 'err');
    return false;
  }
}

$('term-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const line = termInput.value.trim();
  termInput.value = '';
  if (!line) return;
  if (cmdHistory[cmdHistory.length - 1] !== line) cmdHistory.push(line);
  histIdx = cmdHistory.length;

  if (line === 'help' || line === '?') {
    tprint('commands:', 'dim');
    for (const [c, d] of HELP) tprint(`  ${c.padEnd(38)}${d}`, 'dim');
  } else if (line === 'cls') {
    termOut.replaceChildren();
  } else {
    send(line);
  }
});

termInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'ArrowUp' && histIdx > 0) {
    termInput.value = cmdHistory[--histIdx];
    ev.preventDefault();
  } else if (ev.key === 'ArrowDown') {
    histIdx = Math.min(cmdHistory.length, histIdx + 1);
    termInput.value = cmdHistory[histIdx] ?? '';
    ev.preventDefault();
  } else if (ev.key === 'Tab') {
    const v = termInput.value;
    const hits = COMPLETIONS.filter((c) => c.startsWith(v));
    if (hits.length === 1) termInput.value = hits[0] + ' ';
    else if (hits.length > 1) tprint(hits.join('   '), 'dim');
    ev.preventDefault();
  }
});

$('quick').addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-line]');
  if (btn) send(btn.dataset.line);
});

// ---- controls -------------------------------------------------------------------------------

document.querySelectorAll('[data-cmd]').forEach((b) => b.addEventListener('click', () => send(b.dataset.cmd)));
document.querySelectorAll('[data-cmd-form]').forEach((f) => f.addEventListener('submit', (ev) => {
  ev.preventDefault();
  send(`${f.dataset.cmdForm} ${f.querySelector('input').value}`);
}));
$('tg-ids').addEventListener('change', (ev) => send(`ids ${ev.target.checked ? 'on' : 'off'}`));
$('tg-occl').addEventListener('change', (ev) => send(`fault occlusion ${ev.target.checked ? 'on' : 'off'}`));

// keep the toggles honest when the same setting is changed from a terminal
function syncIdsToggle(e) {
  if (e.type !== 'ACK') return;
  const m = /\bids=(on|off)\b/.exec(e.message);
  if (m) $('tg-ids').checked = m[1] === 'on';
}

// download menu: close on choice, outside click or Escape
const exportMenu = $('export-menu');
exportMenu.addEventListener('click', (ev) => {
  if (ev.target.closest('.menu-item')) exportMenu.open = false;
});
document.addEventListener('click', (ev) => {
  if (exportMenu.open && !exportMenu.contains(ev.target)) exportMenu.open = false;
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && exportMenu.open) {
    exportMenu.open = false;
    exportMenu.querySelector('summary').focus();
  }
});

$('restart').addEventListener('click', async () => {
  $('restart').disabled = true;
  try {
    const r = await fetch('/api/restart', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const body = await r.json();
    if (!body.ok) tprint(`✗ restart failed: ${body.error}`, 'err');
  } finally {
    $('restart').disabled = false;
  }
});

// ---- live stream ------------------------------------------------------------------------------

function resetSession(info) {
  state.tlm = [];
  state.events = [];
  state.runs = [];
  state.latest = null;
  runsDirty = true;
  logBody.replaceChildren();
  $('tg-ids').checked = false;
  $('tg-occl').checked = false;
  $('session-id').textContent = info ? ', session ' + info.id + ', seed ' + info.seed : '';
  delete document.body.dataset.pump;
  document.title = TITLE;
  renderRuns();
  requestDraw();
}

function pushTlm(t) {
  const prev = state.latest;
  state.tlm.push(t);
  if (state.tlm.length > MAX_TLM) state.tlm.splice(0, state.tlm.length - MAX_TLM);
  state.latest = t;
  trackRuns(t, prev);
  // follow the fault column on change only, so a click is not undone by a frame in flight
  if (!prev || prev.fault !== t.fault) $('tg-occl').checked = t.fault === 'OCCLUSION';
}

function pushEvent(e) {
  state.events.push(e);
  if (state.events.length > MAX_EVENTS) state.events.splice(0, state.events.length - MAX_EVENTS);
  appendLog(e);
  termEvent(e);
  syncIdsToggle(e);
}

function setConn(text, tone) {
  const el = $('conn');
  el.className = `pill ${tone}`;
  el.lastElementChild.textContent = text;
}

let renderPending = false;
function scheduleStatus() {
  if (renderPending) return;
  renderPending = true;
  requestAnimationFrame(() => {
    renderPending = false;
    renderStatus(state.latest);
    renderRuns();
  });
}

function connect() {
  const es = new EventSource('/events');
  es.addEventListener('hello', (m) => {
    const d = JSON.parse(m.data);
    resetSession(d.session);
    d.history.forEach(pushTlm);
    termOut.replaceChildren();
    tprint('connected · type help for commands · Tab completes · ↑↓ history', 'dim');
    d.events.forEach(pushEvent);
    setConn(d.running ? 'sim running' : 'sim stopped', d.running ? 'pill-good' : 'pill-bad');
    scheduleStatus();
    requestDraw();
  });
  es.addEventListener('session', (m) => {
    resetSession(JSON.parse(m.data));
    tprint('— new session —', 'dim');
  });
  es.addEventListener('status', (m) => {
    const d = JSON.parse(m.data);
    setConn(d.running ? 'sim running' : 'sim stopped', d.running ? 'pill-good' : 'pill-bad');
  });
  es.addEventListener('tlm', (m) => {
    pushTlm(JSON.parse(m.data));
    scheduleStatus();
    requestDraw();
  });
  es.addEventListener('event', (m) => pushEvent(JSON.parse(m.data)));
  es.onerror = () => setConn('server offline', 'pill-bad');
}

connect();
