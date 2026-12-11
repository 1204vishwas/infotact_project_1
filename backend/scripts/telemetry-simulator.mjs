import { WebSocket } from 'ws';

const API_URL = (process.env.API_URL || 'http://localhost:5000').replace(/\/$/, '');
const WS_URL = process.env.WS_URL || `${API_URL.replace(/^http/, 'ws')}/ws`;
const WS_TOKEN = process.env.WS_TOKEN || '';
const TRANSPORT = (process.env.SIM_TRANSPORT || 'http').toLowerCase();
const DEVICE_ID = process.env.DEVICE_ID || 'turbine-01';
const METRIC = process.env.METRIC || 'temperature';
const UNIT = process.env.UNIT || 'C';
const INTERVAL_MS = Math.max(250, Number(process.env.SIM_INTERVAL_MS) || 1000);
const BATCH_SIZE = Math.max(1, Number(process.env.SIM_BATCH_SIZE) || 5);

let tick = 0;
let socket = null;

function buildPoints(source) {
  const now = Date.now();
  const points = Array.from({ length: BATCH_SIZE }, (_, i) => {
    const phase = (tick * BATCH_SIZE + i) % 40;
    const value = 72 + phase * 0.6 + (Math.random() - 0.5) * 2;
    return {
      deviceId: DEVICE_ID,
      metric: METRIC,
      value: Number(value.toFixed(2)),
      unit: UNIT,
      timestamp: new Date(now + i).toISOString(),
      source,
    };
  });
  tick += 1;
  return points;
}

async function sendHttpBatch() {
  const points = buildPoints('simulator-script');
  try {
    const res = await fetch(`${API_URL}/api/telemetry/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(points),
    });
    const json = await res.json().catch(() => ({}));
    console.log(`[sim:http] ${new Date().toISOString()} status=${res.status} ${JSON.stringify(json)}`);
  } catch (error) {
    console.error(`[sim:http] ingest failed: ${error.message}`);
  }
}

function sendWsBatch() {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    console.warn('[sim:ws] socket not ready, skipping batch');
    return;
  }
  const points = buildPoints('simulator-ws');
  socket.send(JSON.stringify({ type: 'telemetry', payload: points }));
}

let timer;
if (TRANSPORT === 'ws') {
  const url = WS_TOKEN ? `${WS_URL}?token=${encodeURIComponent(WS_TOKEN)}` : WS_URL;
  socket = new WebSocket(url);
  socket.on('open', () => {
    console.log(`[sim:ws] connected to ${WS_URL}; streaming ${BATCH_SIZE} points every ${INTERVAL_MS}ms`);
    timer = setInterval(sendWsBatch, INTERVAL_MS);
    sendWsBatch();
  });
  socket.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'telemetry.ack' || msg.type === 'alert' || msg.type === 'error') {
        console.log(`[sim:ws] ${msg.type}: ${JSON.stringify(msg.payload)}`);
      }
    } catch {}
  });
  socket.on('error', (err) => {
    console.error(`[sim:ws] error: ${err.message}`);
  });
} else {
  console.log(`[sim:http] posting ${BATCH_SIZE} points every ${INTERVAL_MS}ms to ${API_URL} (Ctrl+C to stop)`);
  timer = setInterval(sendHttpBatch, INTERVAL_MS);
  sendHttpBatch();
}

process.on('SIGINT', () => {
  if (timer) clearInterval(timer);
  try { socket?.close(); } catch {}
  console.log('\n[sim] stopped');
  process.exit(0);
});
