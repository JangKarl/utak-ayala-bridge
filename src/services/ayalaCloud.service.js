// UTAK cloud reprocess endpoints (fun/functions/mall/<mall>). Each paired
// account proves itself with the bridge key its POS handed over (/cloud/credential).
const BASE =
  process.env.AYALA_CLOUD_URL || "https://us-central1-posfire-8d2cb.cloudfunctions.net/";
const TIMEOUT_MS = 60 * 1000;

async function call(mall, fn, { uid, key }, { query = {}, body } = {}) {
  const url = new URL(`mall-${mall}-${fn}`, BASE);
  url.search = new URLSearchParams({ user: uid, ...query }).toString();
  const res = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: {
      "x-bridge-key": key,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify({ user: uid, ...body }) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text();
    let message = text;
    try { message = JSON.parse(text)?.data?.message || text; } catch { /* plain text */ }
    const err = new Error(`${fn}: ${message} (HTTP ${res.status})`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

const cloudService = (mall) => ({
  pending: (cred, version) => call(mall, "pending", cred, { query: { version } }),
  download: (cred, shift) => call(mall, "download", cred, { query: { shift } }),
  ack: (cred, ack) => call(mall, "ack", cred, { body: ack }),
});

module.exports = { ...cloudService("ayala"), cloudService };
