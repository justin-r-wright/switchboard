export const SCRIPTED_ORIGIN = 'https://gw.example';
export const SCRIPTED_RESOURCE = `${SCRIPTED_ORIGIN}/mcp`;

const T = (name, extra = {}) => ({ name, inputSchema: { type: 'object', properties: {} }, ...extra });
const LIST = T('gw_list_apps', { annotations: { readOnlyHint: true } });
const SEARCH = T('gw_search_tools');
const PAIR = [LIST, SEARCH];
const GWX = T('gw_call_read');
const ALPHA = [T('alpha_one'), T('alpha_two')];
const BETA = [T('beta_one')];
const healthy = [...PAIR, GWX, ...ALPHA, ...BETA];
const fillers = (count, prefix = 'zeta_f') => Array.from({ length: count }, (_, i) => T(prefix + String(i).padStart(4, '0')));
const catalog = [
  { id: 'alpha', name: 'Alpha', description: 'Alpha workspace', available: true },
  { id: 'beta', name: 'Beta', description: 'Beta analytics', available: true },
];

const J = (body, status = 200, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', ...headers },
});
const rpc = (id, result) => J({ jsonrpc: '2.0', id, result });
const catalogReply = apps => ({ content: [{ type: 'text', text: JSON.stringify({ apps }) }], structuredContent: { apps } });
const never = init => new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true }));

export const splitPages = count => (count === 1 ? [healthy] : count === 2 ? [[...PAIR, GWX, ALPHA[0]], [ALPHA[1], ...BETA]] : [[...PAIR, GWX], ALPHA, BETA])
  .map(tools => ({ tools }));

export const healthyPages = () => splitPages(1);

export function scriptedServer(scenario) {
  const log = [];
  const hits = new Map();
  let sessions = 0;
  const pageFor = cursor => {
    if (cursor === undefined) return 0;
    if (typeof cursor !== 'string') return -1;
    if (scenario.cursorMap && Object.hasOwn(scenario.cursorMap, cursor)) return scenario.cursorMap[cursor];
    const match = /^c(\d+)$/.exec(cursor);
    return match && Number(match[1]) < scenario.pages.length ? Number(match[1]) : -1;
  };
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== SCRIPTED_ORIGIN) throw new TypeError('fetch failed');
    if (url.pathname !== '/mcp') return J({ error: 'not_found' }, 404);
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    if (init.method !== 'POST') return J({}, 405);
    const body = JSON.parse(String(init.body));
    if (body.method === 'initialize') {
      if (scenario.initHang) return never(init);
      return J({ jsonrpc: '2.0', id: body.id, result: {
        protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'scripted', version: '1' },
      } }, 200, { 'mcp-session-id': 'session-' + ++sessions });
    }
    if (!Object.hasOwn(body, 'id')) return new Response(null, { status: 202 });
    if (body.method === 'tools/list') {
      const cursor = body.params?.cursor;
      const index = pageFor(cursor);
      const own = typeof body.id === 'string' && body.id.startsWith('switchboard-list-');
      log.push({ kind: 'list', index, own, first: cursor === undefined, idType: typeof body.id, id: body.id, body });
      if (scenario.listIds && typeof body.id !== scenario.listIds) return J({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request id' } });
      if (index < 0) return J({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'invalid cursor' } });
      const page = scenario.pages[index];
      if (page.hang) return never(init);
      const result = { tools: page.tools ?? [] };
      const next = Object.hasOwn(page, 'next') ? page.next : index < scenario.pages.length - 1 ? `c${index + 1}` : undefined;
      if (next !== undefined) result.nextCursor = next;
      const hit = (hits.get(index) ?? 0) + 1;
      hits.set(index, hit);
      return page.respond ? page.respond(body.id, result, hit) : rpc(body.id, result);
    }
    if (body.method === 'tools/call') {
      const name = body.params?.name;
      log.push({ kind: 'call', name });
      if (typeof name === 'string' && name.endsWith('_list_apps')) {
        if (scenario.catalogHang) return never(init);
        return scenario.catalog ? scenario.catalog(body.id) : rpc(body.id, catalogReply(catalog));
      }
      return rpc(body.id, { content: [{ type: 'text', text: JSON.stringify({ called: name }) }] });
    }
    return J({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'method not found' } });
  };
  return { fetch: fetchImpl, log };
}

const OK = (alpha = 2, extra = {}) => ({ discovery: 'ok', proxy: 'ok', alpha, ...extra });
const UNUSABLE = (extra = {}) => ({ discovery: 'not-gateway', proxy: 'fail', ...extra });
const FAILED = (extra = {}) => ({ discovery: 'error', proxy: 'fail', ...extra });

export function listingScenarios() {
  const scenarios = [];
  const add = (family, id, scenario, want) => scenarios.push({ family, id, ...scenario, want });

  // H. Healthy servers.
  add('H healthy', 'one page', { pages: splitPages(1) }, OK(2, { lists: 1 }));
  add('H healthy', 'three pages', { pages: splitPages(3) }, OK(2, { lists: 3 }));
  add('H healthy', 'gateway pair split across pages 1 and 3', { pages: [[LIST, GWX], ALPHA, [SEARCH, ...BETA]].map(tools => ({ tools })) }, OK(2));
  add('H healthy', 'reply sent as an event stream', { pages: [{ tools: healthy, respond: (id, result) =>
    new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } }) }] }, OK(2));
  add('H healthy', 'reply sent as a one-item batch', { pages: [{ tools: healthy, respond: (id, result) => J([{ jsonrpc: '2.0', id, result }]) }] }, OK(2));
  add('H healthy', 'session expires once on page 2 (HTTP 404, then fine)', { pages: splitPages(3).map((page, index) => index !== 1 ? page : {
    ...page, respond: (id, result, hit) => hit === 1 ? J({}, 404) : rpc(id, result),
  }) }, OK(2));
  add('H healthy', 'no tools at all', { pages: [{ tools: [] }] }, { discovery: 'not-gateway', proxy: 'ok' });
  add('H healthy', 'plain server, no gateway pair', { pages: [{ tools: [...ALPHA, ...BETA] }] }, { discovery: 'not-gateway', proxy: 'ok' });

  // W. The wire.
  add('W wire', 'server answers tools/list only for numeric ids', { pages: splitPages(1), listIds: 'number' }, FAILED());
  const big = megabytes => T('zeta_big', { description: 'x'.repeat(megabytes * 1024 ** 2) });
  add('W wire', "a 5 MiB page (over discovery's 4 MiB reply limit, under the run proxy's 32 MiB)", { pages: [{ tools: [...healthy, big(5)] }] }, { discovery: 'error', proxy: 'ok' });
  add('W wire', 'a 33 MiB page (over both reply limits)', { pages: [{ tools: [...healthy, big(33)] }] }, FAILED());

  // S. One reply is not a usable page.
  const replyFaults = [
    ['no tools key', (id, result) => rpc(id, { nextCursor: result.nextCursor }), UNUSABLE],
    ['tools is null', (id, result) => rpc(id, { ...result, tools: null }), UNUSABLE],
    ['tools is an object', (id, result) => rpc(id, { ...result, tools: { ...result.tools } }), UNUSABLE],
    ['tools is a string', (id, result) => rpc(id, { ...result, tools: 'none' }), UNUSABLE],
    ['tools is a number', (id, result) => rpc(id, { ...result, tools: 0 }), UNUSABLE],
    ['result is null', id => J({ jsonrpc: '2.0', id, result: null }), UNUSABLE],
    ['result is an array', (id, result) => J({ jsonrpc: '2.0', id, result: result.tools }), UNUSABLE],
    ['result is a string', id => J({ jsonrpc: '2.0', id, result: 'tools' }), UNUSABLE],
    ['neither result nor error', id => J({ jsonrpc: '2.0', id }), UNUSABLE],
    ['JSON-RPC error', id => J({ jsonrpc: '2.0', id, error: { code: -32000, message: 'boom' } }), FAILED],
    ['JSON-RPC error next to a good result', (id, result) => J({ jsonrpc: '2.0', id, error: { code: -32000, message: 'boom' }, result }), FAILED],
    ['HTTP 500', () => J({}, 500), FAILED],
    ['HTTP 202 with no body', () => new Response(null, { status: 202 }), FAILED],
    ['reply to another id', (id, result) => rpc('someone-else', result), FAILED],
    ['body is not JSON', () => J('<html>', 200), FAILED],
    ['empty body', () => J('', 200), FAILED],
    ['connection fails', () => { throw new TypeError('fetch failed'); }, FAILED],
    ['HTTP 404 every time', () => J({}, 404), FAILED],
    ['error is null next to a good result', (id, result) => J({ jsonrpc: '2.0', id, error: null, result }), OK],
    ['error is a string next to a good result', (id, result) => J({ jsonrpc: '2.0', id, error: 'boom', result }), OK],
    ['error is a string and there is no result', id => J({ jsonrpc: '2.0', id, error: 'boom' }), UNUSABLE],
    ['HTTP 401', () => J({}, 401), FAILED],
    ['HTTP 403', () => J({}, 403), FAILED],
    ['HTTP 429', () => J({}, 429), FAILED],
  ];
  for (const count of [1, 2, 3]) {
    for (let at = 1; at <= count; at++) {
      for (const [name, respond, want] of replyFaults) {
        const pages = splitPages(count);
        pages[at - 1] = { ...pages[at - 1], respond };
        add('S reply shape', `${name}, page ${at} of ${count}`, { pages }, want());
      }
    }
  }

  // C. nextCursor values.
  const long = length => 'y'.repeat(length);
  for (let at = 1; at <= 3; at++) {
    const cursorCase = (name, next, want, extra = {}) => {
      const pages = splitPages(3);
      pages[at - 1] = { ...pages[at - 1], next };
      if (extra.extraPage) pages.push({ tools: [] });
      add('C nextCursor', `${name}, page ${at} of 3`, { pages, ...(extra.cursorMap ? { cursorMap: extra.cursorMap } : {}) }, want);
    };
    const reachedAlpha = at >= 2 ? 2 : 0;
    cursorCase('number', 7, UNUSABLE());
    cursorCase('zero', 0, UNUSABLE());
    cursorCase('true', true, UNUSABLE());
    cursorCase('false', false, UNUSABLE());
    cursorCase('object', { cursor: 'c1' }, UNUSABLE());
    cursorCase('array', ['c1'], UNUSABLE());
    cursorCase('4,097 characters', long(4097), UNUSABLE(), { cursorMap: { [long(4097)]: at }, extraPage: at === 3 });
    cursorCase('4,096 characters', long(4096), OK(2), { cursorMap: { [long(4096)]: at }, extraPage: at === 3 });
    cursorCase('null (ends the list)', null, OK(reachedAlpha));
    cursorCase('empty string (ends the list)', '', OK(reachedAlpha));
    cursorCase('a cursor the server rejects', 'nowhere', FAILED());
    if (at >= 2) cursorCase('the cursor just sent', `c${at - 1}`, UNUSABLE());
    if (at === 3) cursorCase('an earlier cursor', 'c1', UNUSABLE());
  }

  // P. Page counts.
  for (const count of [9, 10, 11, 12, 20]) {
    for (const pairAt of new Set([1, 10, 11, count].filter(page => page <= count))) {
      const pages = Array.from({ length: count }, (_, index) => ({ tools: [
        T(`zeta_p${index + 1}`), ...(index === 0 ? ALPHA : []), ...(index === 1 ? BETA : []), ...(index === pairAt - 1 ? [...PAIR, GWX] : []),
      ] }));
      add('P pages', `${count} pages, gateway pair on page ${pairAt}`, { pages }, count <= 10 ? OK(2, { lists: count }) : UNUSABLE({ lists: 10 }));
    }
  }
  add('P pages', '11 pages, page 11 is empty', { pages: [...Array.from({ length: 10 }, (_, index) => ({ tools: index === 0 ? healthy : [T(`zeta_p${index + 1}`)] })), { tools: [] }] }, UNUSABLE({ lists: 10 }));
  add('P pages', '10 pages, page 10 ends with null', { pages: Array.from({ length: 10 }, (_, index) => ({ tools: index === 0 ? healthy : [T(`zeta_p${index + 1}`)], ...(index === 9 ? { next: null } : {}) })) }, OK(2, { lists: 10 }));

  // N. Entry counts around 1,000.
  function entries({ counted, pair, duplicates = 0, junk = 0 }) {
    const body = [...ALPHA, ...Array.from({ length: duplicates }, () => T('alpha_one')), ...fillers(counted - 4 - duplicates)];
    const list = pair === 'first' ? [...PAIR, ...body] : [...body, ...PAIR];
    const noise = [null, 'alpha_text', 7, [], {}, { name: 5 }, { name: null }];
    return [...Array.from({ length: junk }, (_, index) => noise[index % noise.length]), ...list];
  }
  const paged = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, index) => ({ tools: list.slice(index * size, (index + 1) * size) }));
  const countCases = [
    ['999 entries, pair first', { counted: 999, pair: 'first' }, OK],
    ['1,000 entries, pair first', { counted: 1000, pair: 'first' }, OK],
    ['1,000 entries, pair last (999 and 1,000)', { counted: 1000, pair: 'last' }, OK],
    ['1,001 entries, pair first', { counted: 1001, pair: 'first' }, UNUSABLE],
    ['1,001 entries, pair last (1,000 and 1,001)', { counted: 1001, pair: 'last' }, UNUSABLE],
    ['1,001 entries, one repeated name, pair last', { counted: 1001, pair: 'last', duplicates: 1 }, UNUSABLE],
    ['1,001 entries, one repeated name, pair first', { counted: 1001, pair: 'first', duplicates: 1 }, UNUSABLE],
    ['1,000 entries, one repeated name, pair last', { counted: 1000, pair: 'last', duplicates: 1 }, OK],
    ['1,500 entries, pair first', { counted: 1500, pair: 'first' }, UNUSABLE],
    ['1,500 entries, pair last', { counted: 1500, pair: 'last' }, UNUSABLE],
    ['1,200 entries, 300 repeated names, pair first', { counted: 1200, pair: 'first', duplicates: 300 }, UNUSABLE],
    ['1,000 entries, 300 repeated names, pair first', { counted: 1000, pair: 'first', duplicates: 300 }, OK],
    ['1,000 entries plus 50 without a name, pair last', { counted: 1000, pair: 'last', junk: 50 }, OK],
    ['1,001 entries plus 50 without a name, pair first', { counted: 1001, pair: 'first', junk: 50 }, UNUSABLE],
  ];
  for (const [name, shape, want] of countCases) {
    add('N entry count', `${name}, one page`, { pages: [{ tools: entries(shape) }] }, want());
    add('N entry count', `${name}, pages of 200`, { pages: paged(entries(shape), 200) }, want());
  }
  const full = entries({ counted: 1000, pair: 'first' });
  add('N entry count', '1,000 on page 1, page 2 empty', { pages: [{ tools: full }, { tools: [] }] }, OK(2, { lists: 2 }));
  add('N entry count', '1,000 on page 1, page 2 holds one entry without a name', { pages: [{ tools: full }, { tools: [{ title: 'x' }] }] }, OK(2, { lists: 2 }));
  add('N entry count', '1,000 on page 1, page 2 holds one more tool', { pages: [{ tools: full }, { tools: [T('alpha_late')] }] }, UNUSABLE({ lists: 2 }));
  add('N entry count', '1,000 on page 1, page 2 repeats a name', { pages: [{ tools: full }, { tools: [T('alpha_one')] }] }, UNUSABLE({ lists: 2 }));

  // E. Entry shapes on a healthy page.
  for (const [name, extra, alpha] of [
    ['null', [null], 2], ['a string', ['alpha_text'], 2], ['a number', [7], 2], ['true', [true], 2],
    ['an array holding a tool', [[T('alpha_wrapped')]], 2], ['an object with no name', [{ description: 'x' }], 2],
    ['a numeric name', [{ name: 5 }], 2], ['a null name', [{ name: null }], 2], ['an array name', [{ name: ['alpha_one'] }], 2],
    ['an empty name', [T('')], 2], ['alpha_one twice', [T('alpha_one')], 2], ['gw_list_apps and gw_search_tools twice', [...PAIR], 2],
    ['Alpha_three (other case)', [T('Alpha_three')], 2], ['alpha_ (nothing after the prefix)', [T('alpha_')], 3], ['alpha (no underscore)', [T('alpha')], 2],
  ]) add('E entry shape', `extra entry: ${name}`, { pages: [{ tools: [...healthy, ...extra] }] }, OK(alpha));

  return scenarios;
}

export function detectionScenarios() {
  const scenarios = [];
  const detect = (id, tools, discovery) => scenarios.push({
    id,
    pages: [{ tools }],
    want: { discovery, ...(discovery === 'ok' ? { alpha: 2 } : {}) },
  });
  const withList = (extra, rest = [SEARCH, GWX, ...ALPHA, ...BETA]) =>
    [{ name: 'gw_list_apps', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true }, ...extra }, ...rest];

  detect('required: []', withList({ inputSchema: { type: 'object', required: [] } }), 'ok');
  detect("required: ['q']", withList({ inputSchema: { type: 'object', required: ['q'] } }), 'not-gateway');
  detect('required: null', withList({ inputSchema: { type: 'object', required: null } }), 'not-gateway');
  detect("required: 'q'", withList({ inputSchema: { type: 'object', required: 'q' } }), 'not-gateway');
  detect('required: {}', withList({ inputSchema: { type: 'object', required: {} } }), 'not-gateway');
  detect('required: 0', withList({ inputSchema: { type: 'object', required: 0 } }), 'not-gateway');
  detect('required: false', withList({ inputSchema: { type: 'object', required: false } }), 'not-gateway');
  detect('no inputSchema', withList({ inputSchema: undefined }), 'ok');
  detect('inputSchema: null', withList({ inputSchema: null }), 'ok');
  detect("inputSchema: 'x'", withList({ inputSchema: 'x' }), 'ok');
  detect('inputSchema: []', withList({ inputSchema: [] }), 'ok');
  detect('no annotations', withList({ annotations: undefined }), 'ok');
  detect('annotations: null', withList({ annotations: null }), 'ok');
  detect("annotations: 'x'", withList({ annotations: 'x' }), 'ok');
  detect('annotations: []', withList({ annotations: [] }), 'ok');
  detect('readOnlyHint: false', withList({ annotations: { readOnlyHint: false } }), 'not-gateway');
  detect('destructiveHint: true', withList({ annotations: { destructiveHint: true } }), 'not-gateway');
  detect('readOnlyHint: true, destructiveHint: false', withList({ annotations: { readOnlyHint: true, destructiveHint: false } }), 'ok');
  detect("readOnlyHint: 'false' (string)", withList({ annotations: { readOnlyHint: 'false' } }), 'ok');
  detect('readOnlyHint: 0', withList({ annotations: { readOnlyHint: 0 } }), 'ok');
  detect('readOnlyHint: null', withList({ annotations: { readOnlyHint: null } }), 'ok');
  detect("destructiveHint: 'true' (string)", withList({ annotations: { destructiveHint: 'true' } }), 'ok');
  detect('destructiveHint: 1', withList({ annotations: { destructiveHint: 1 } }), 'ok');
  detect('gw_list_apps twice: first plain, second destructive', [...withList({}), T('gw_list_apps', { annotations: { destructiveHint: true } })], 'ok');
  detect('gw_list_apps twice: first destructive, second plain', [...withList({ annotations: { destructiveHint: true } }), T('gw_list_apps')], 'not-gateway');
  detect("gw_list_apps twice: first plain, second required: ['q']", [...withList({}), T('gw_list_apps', { inputSchema: { type: 'object', required: ['q'] } })], 'ok');
  detect('gw_search_tools marked destructive', withList({}, [T('gw_search_tools', { annotations: { destructiveHint: true } }), GWX, ...ALPHA, ...BETA]), 'ok');
  detect('two gateway pairs (gw and hub)', [...healthy, T('hub_list_apps'), T('hub_search_tools')], 'not-gateway');
  detect('GW_list_apps with gw_search_tools (case differs)', [T('GW_list_apps'), SEARCH, GWX, ...ALPHA, ...BETA], 'not-gateway');
  detect('_list_apps and _search_tools (empty prefix)', [T('_list_apps'), T('_search_tools'), ...ALPHA, ...BETA], 'not-gateway');
  detect('gw_list_apps without gw_search_tools', [LIST, GWX, ...ALPHA, ...BETA], 'not-gateway');
  detect('gw_search_tools without gw_list_apps', [SEARCH, GWX, ...ALPHA, ...BETA], 'not-gateway');

  return scenarios;
}

export function catalogReplyScenarios() {
  const scenarios = [];
  const text = value => ({ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) });
  const reads = (id, result, discovery, rows, expectedError) => scenarios.push({
    id,
    pages: splitPages(1),
    catalog: typeof result === 'function' ? result : rid => rpc(rid, result),
    want: {
      discovery,
      ...(discovery === 'ok' ? { alpha: rows === 0 ? undefined : 2, rows: rows ?? 2 } : {}),
      ...(expectedError ? { error: expectedError } : {}),
    },
  });
  const good = { apps: catalog };

  reads('structuredContent and text', catalogReply(catalog), 'ok');
  reads('text only', { content: [text(good)] }, 'ok');
  reads('structuredContent only', { structuredContent: good }, 'ok');
  reads('structuredContent: {} then text', { structuredContent: {}, content: [text(good)] }, 'ok');
  reads('structuredContent.apps: null then text', { structuredContent: { apps: null }, content: [text(good)] }, 'ok');
  reads("structuredContent.apps: 'x' then text", { structuredContent: { apps: 'x' }, content: [text(good)] }, 'ok');
  reads('structuredContent: null then text', { structuredContent: null, content: [text(good)] }, 'ok');
  reads('structuredContent: [] then text', { structuredContent: [], content: [text(good)] }, 'ok');
  reads('structuredContent.apps: [] next to text with apps', { structuredContent: { apps: [] }, content: [text(good)] }, 'ok', 0);
  reads('apps: []', catalogReply([]), 'ok', 0);
  reads('image item, then text', { content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }, text(good)] }, 'ok');
  reads('text item with a numeric text, then text', { content: [{ type: 'text', text: 5 }, text(good)] }, 'ok');
  reads('plain-words text, then catalog text', { content: [text('Here are your apps'), text(good)] }, 'error', undefined, 'invalid gateway app catalog');
  reads('text with apps: {}', { content: [text({ apps: {} })] }, 'error', undefined, 'invalid gateway app catalog');
  reads('text with a bare array', { content: [text(catalog)] }, 'error', undefined, 'invalid gateway app catalog');
  reads('no content and no structuredContent', {}, 'error', undefined, 'invalid gateway app catalog');
  reads("content: 'x'", { content: 'x' }, 'error', undefined, 'invalid gateway app catalog');
  reads('isError: true', { isError: true, content: [text('nope')] }, 'error');
  reads('isError: true next to a good catalog', { isError: true, ...catalogReply(catalog) }, 'error');
  reads("isError: 'true' (string) next to a good catalog", { isError: 'true', ...catalogReply(catalog) }, 'ok');
  reads('isError: false', { isError: false, ...catalogReply(catalog) }, 'ok');
  reads('isError: null', { isError: null, ...catalogReply(catalog) }, 'ok');
  reads('JSON-RPC error', id => J({ jsonrpc: '2.0', id, error: { code: -32000, message: 'boom' } }), 'error');
  reads('result: null', id => J({ jsonrpc: '2.0', id, result: null }), 'error');
  reads('HTTP 500', () => J({}, 500), 'error');

  return scenarios;
}
