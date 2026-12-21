// Exponential reconnect backoff for transient WhatsApp socket failures.
// Batch 10: ±25% jitter so the 4 sessions, which usually drop together,
// do not reconnect in lockstep and hammer the server at the same instant.
// The jittered value is clamped to [0, maxDelay] — it never exceeds the cap.
export function getReconnectDelay(attempt, baseDelay = 5000, maxDelay = 60000) {
    const count = Number.isFinite(Number(attempt)) ? Math.max(1, Math.floor(Number(attempt))) : 1;
    const base = Number.isFinite(Number(baseDelay)) && Number(baseDelay) > 0 ? Number(baseDelay) : 5000;
    const max = Number.isFinite(Number(maxDelay)) && Number(maxDelay) >= base ? Number(maxDelay) : 60000;
    const delay = Math.min(max, base * (2 ** Math.min(count - 1, 20)));
    const jittered = delay * (1 + (Math.random() - 0.5) * 0.5);
    return Math.min(max, Math.max(0, Math.round(jittered)));
}
