const goUsageUrl = 'https://opencode.ai/inference/go/v1/usage';

const defaultPayload = {
  status: 200,
  body: {
    usage: {
      rolling: { status: 'ok', percent: 10, resetsAt: '2038-01-19T03:14:07.000Z' },
      weekly: { status: 'ok', percent: 20, resetsAt: '2038-01-25T00:00:00.000Z' },
      monthly: { status: 'ok', percent: 30, resetsAt: '2038-02-01T00:00:00.000Z' },
    },
  },
};

function resolveResponse(init) {
  const raw = process.env.SWITCHBOARD_TEST_GO_USAGE;
  if (!raw) return defaultPayload;
  const spec = JSON.parse(raw);
  if (spec && typeof spec === 'object' && spec.byKey && typeof spec.byKey === 'object') {
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const key = auth.replace(/^Bearer\s+/i, '');
    return spec.byKey[key] ?? spec.default ?? defaultPayload;
  }
  return spec;
}

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url !== goUsageUrl) return originalFetch(input, init);
  const spec = resolveResponse(init);
  if (spec.error) throw new Error(spec.error);
  const status = spec.status ?? 200;
  const body = typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body ?? {});
  return new Response(body, { status, headers: { 'content-type': 'application/json' } });
};
