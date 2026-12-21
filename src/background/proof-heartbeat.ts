import { logDev } from '@/lib/env';

// Keeps the MV3 service worker alive for the whole duration of a proof (~100s),
// which far exceeds the 30s idle timeout. The older keepalive pings from a timer
// inside the X data-source tab, which mobile browsers throttle or freeze when the
// tab is backgrounded, so the worker dies mid-proof and the run is reported as
// proof_engine_stalled. Two tab-independent layers run here instead:
//   - a worker-side interval that calls a cheap extension API every 20s; each
//     call resets the idle timer, and 20s leaves margin under the 30s timeout.
//     This is Chrome's documented keepalive for long-running operations and is
//     the primary mechanism (it covers every proof stage, not just attestation).
//   - a chrome.alarms fallback: the only layer that is not a JS timer, so it can
//     still fire if the worker's own timers are throttled. Its period is clamped
//     to 30s on packaged Chrome 120+, which is why it only backs up the interval.
// Neither survives the OS suspending the whole browser (e.g. a long screen lock).
const HEARTBEAT_ALARM = 'kaito-proof-heartbeat';
const HEARTBEAT_ALARM_PERIOD_MINUTES = 0.5;
const HEARTBEAT_INTERVAL_MS = 20_000;

let heartbeatActive = false;
let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

function petWorker(): void {
  // Any extension API call resets the worker idle timer; getPlatformInfo is cheap
  // and needs no permission.
  void chrome.runtime.getPlatformInfo().catch(() => undefined);
}

chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name !== HEARTBEAT_ALARM) {
    return;
  }
  if (!heartbeatActive) {
    // The worker restarted and the proof this alarm guarded is gone; stop it from
    // waking the worker any further.
    void chrome.alarms?.clear(HEARTBEAT_ALARM).catch(() => undefined);
    return;
  }
  petWorker();
});

export function startProofHeartbeat(): void {
  if (heartbeatActive) {
    return;
  }
  heartbeatActive = true;
  if (heartbeatTimer === undefined) {
    heartbeatTimer = setInterval(petWorker, HEARTBEAT_INTERVAL_MS);
  }
  void Promise.resolve(
    chrome.alarms?.create(HEARTBEAT_ALARM, { periodInMinutes: HEARTBEAT_ALARM_PERIOD_MINUTES }),
  ).catch(() => undefined);
  logDev('proof heartbeat started');
}

export function stopProofHeartbeat(): void {
  if (!heartbeatActive) {
    return;
  }
  heartbeatActive = false;
  if (heartbeatTimer !== undefined) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  }
  void chrome.alarms?.clear(HEARTBEAT_ALARM).catch(() => undefined);
  logDev('proof heartbeat stopped');
}
