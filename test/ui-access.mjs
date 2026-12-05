import assert from 'node:assert/strict';

export function connectUi(origin, secret, headers = {}) {
  return fetch(origin + '/api/session', {
    method: 'POST', headers: { Origin: origin, Authorization: `Bearer ${secret}`, ...headers },
  });
}

export async function uiHeaders(url, secret) {
  const origin = new URL(url).origin;
  const response = await connectUi(origin, secret);
  assert.equal(response.status, 200);
  const { proof } = await response.json();
  return { Origin: origin, Cookie: response.headers.get('Set-Cookie').split(';')[0], 'Switchboard-Browser-Proof': proof };
}
