import assert from 'node:assert/strict';
import test from 'node:test';

import { listAllTools, maxListPages, maxListTools, toolListRequestId } from '../dist/mcp-tool-list.js';

const tool = (name, extra = {}) => ({ name, inputSchema: { type: 'object', properties: {} }, annotations: undefined, ...extra });

test('tool listing follows the listing table', async t => {
  const cases = [
    {
      name: 'L1: single page forwards undefined cursor and succeeds',
      pages: [() => ({ jsonrpc: '2.0', id: 'switchboard-list-1', result: { tools: [tool('alpha_one')] } })],
      expected: { ok: true, tools: [tool('alpha_one')] },
      expectedCalls: 1,
      expectedCursors: [undefined],
    },
    {
      name: 'L1: multi-page forwards each nextCursor in order',
      pages: [
        () => ({ result: { tools: [tool('alpha_one')], nextCursor: 'c1' } }),
        () => ({ result: { tools: [tool('alpha_two')], nextCursor: 'c2' } }),
        () => ({ result: { tools: [tool('beta_one')] } }),
      ],
      expected: { ok: true, tools: [tool('alpha_one'), tool('alpha_two'), tool('beta_one')] },
      expectedCalls: 3,
      expectedCursors: [undefined, 'c1', 'c2'],
    },
    {
      name: 'L2: undefined reply fails as request (no reply)',
      pages: [() => undefined],
      expected: { ok: false, reason: 'request', message: 'no reply' },
      expectedCalls: 1,
    },
    {
      name: 'L2: JSON-RPC error object with string message fails as request',
      pages: [() => ({ error: { code: -32000, message: 'boom' } })],
      expected: { ok: false, reason: 'request', message: 'boom' },
      expectedCalls: 1,
    },
    {
      name: 'L2: JSON-RPC error object without string message falls back to request failed',
      pages: [() => ({ error: { code: -32000, message: 123 } })],
      expected: { ok: false, reason: 'request', message: 'request failed' },
      expectedCalls: 1,
    },
    {
      name: 'L2: error object next to valid result still fails as request',
      pages: [() => ({ error: { code: -32000, message: 'boom' }, result: { tools: [tool('alpha_one')] } })],
      expected: { ok: false, reason: 'request', message: 'boom' },
      expectedCalls: 1,
    },
    {
      name: 'L2: non-object error (null or string) next to valid result is ignored',
      pages: [
        () => ({ error: null, result: { tools: [tool('alpha_one')], nextCursor: 'c1' } }),
        () => ({ error: 'ignored', result: { tools: [tool('beta_one')] } }),
      ],
      expected: { ok: true, tools: [tool('alpha_one'), tool('beta_one')] },
      expectedCalls: 2,
    },
    {
      name: 'L3: empty reply object fails as unusable reply',
      pages: [() => ({})],
      expected: { ok: false, reason: 'reply' },
      expectedCalls: 1,
    },
    {
      name: 'L3: null result fails as unusable reply',
      pages: [() => ({ result: null })],
      expected: { ok: false, reason: 'reply' },
      expectedCalls: 1,
    },
    {
      name: 'L3: array result fails as unusable reply',
      pages: [() => ({ result: [] })],
      expected: { ok: false, reason: 'reply' },
      expectedCalls: 1,
    },
    {
      name: 'L3: result without tools array fails as unusable reply',
      pages: [() => ({ result: { tools: null } })],
      expected: { ok: false, reason: 'reply' },
      expectedCalls: 1,
    },
    {
      name: 'L3: result with object tools fails as unusable reply',
      pages: [() => ({ result: { tools: {} } })],
      expected: { ok: false, reason: 'reply' },
      expectedCalls: 1,
    },
    {
      name: 'L3: valid page 1 followed by page 2 missing tools fails as unusable reply',
      pages: [
        () => ({ result: { tools: [tool('alpha_one')], nextCursor: 'c1' } }),
        () => ({ result: {} }),
      ],
      expected: { ok: false, reason: 'reply' },
      expectedCalls: 2,
    },
    {
      name: 'L4: skips non-object and non-string-name entries, counts empty string, keeps object schemas/annotations',
      pages: [() => ({
        result: {
          tools: [
            null,
            'alpha_text',
            7,
            [],
            {},
            { name: 5 },
            { name: null },
            { name: '' },
            { name: 'alpha_one', inputSchema: 'not-object', annotations: ['bad'] },
            { name: 'alpha_two', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
          ],
        },
      })],
      expected: {
        ok: true,
        tools: [
          { name: '', inputSchema: undefined, annotations: undefined },
          { name: 'alpha_one', inputSchema: undefined, annotations: undefined },
          { name: 'alpha_two', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
        ],
      },
      expectedCalls: 1,
    },
    {
      name: 'L5: exactly 1,000 counted entries (plus junk) on one page succeeds',
      pages: [() => ({
        result: {
          tools: [null, { name: 9 }, ...Array.from({ length: maxListTools }, (_, i) => tool(`t_${i}`))],
        },
      })],
      check: res => {
        assert.equal(res.ok, true);
        assert.equal(res.tools.length, maxListTools);
      },
      expectedCalls: 1,
    },
    {
      name: 'L5: 1,001 counted entries on one page fails as too many tools',
      pages: [() => ({
        result: {
          tools: Array.from({ length: maxListTools + 1 }, (_, i) => tool(`t_${i}`)),
        },
      })],
      expected: { ok: false, reason: 'tools' },
      expectedCalls: 1,
    },
    {
      name: 'L5: 1,000 counted entries split across two pages succeeds',
      pages: [
        () => ({ result: { tools: Array.from({ length: 500 }, (_, i) => tool(`p1_${i}`)), nextCursor: 'c1' } }),
        () => ({ result: { tools: Array.from({ length: 500 }, (_, i) => tool(`p2_${i}`)) } }),
      ],
      check: res => {
        assert.equal(res.ok, true);
        assert.equal(res.tools.length, maxListTools);
      },
      expectedCalls: 2,
    },
    {
      name: 'L5: 1,001 counted entries split across two pages fails as too many tools',
      pages: [
        () => ({ result: { tools: Array.from({ length: 500 }, (_, i) => tool(`p1_${i}`)), nextCursor: 'c1' } }),
        () => ({ result: { tools: Array.from({ length: 501 }, (_, i) => tool(`p2_${i}`)) } }),
      ],
      expected: { ok: false, reason: 'tools' },
      expectedCalls: 2,
    },
    {
      name: 'L5: 1,000 entries on page 1 followed by empty page 2 succeeds',
      pages: [
        () => ({ result: { tools: Array.from({ length: maxListTools }, (_, i) => tool(`t_${i}`)), nextCursor: 'c1' } }),
        () => ({ result: { tools: [] } }),
      ],
      check: res => {
        assert.equal(res.ok, true);
        assert.equal(res.tools.length, maxListTools);
      },
      expectedCalls: 2,
    },
    {
      name: 'L5: repeated name as 1,001st entry on one page fails as too many tools',
      pages: [() => ({
        result: {
          tools: [...Array.from({ length: maxListTools }, (_, i) => tool(`t_${i}`)), tool('t_0')],
        },
      })],
      expected: { ok: false, reason: 'tools' },
      expectedCalls: 1,
    },
    {
      name: 'L5: repeated name as 1,001st entry on page 2 fails as too many tools',
      pages: [
        () => ({ result: { tools: Array.from({ length: maxListTools }, (_, i) => tool(`t_${i}`)), nextCursor: 'c1' } }),
        () => ({ result: { tools: [tool('t_0')] } }),
      ],
      expected: { ok: false, reason: 'tools' },
      expectedCalls: 2,
    },
    {
      name: 'L5: repeated names within 1,000 limit are kept in order',
      pages: [() => ({ result: { tools: [tool('a'), tool('b'), tool('a')] } })],
      expected: { ok: true, tools: [tool('a'), tool('b'), tool('a')] },
      expectedCalls: 1,
    },
    {
      name: 'L6: nextCursor null ends listing with success',
      pages: [() => ({ result: { tools: [tool('a')], nextCursor: null } })],
      expected: { ok: true, tools: [tool('a')] },
      expectedCalls: 1,
    },
    {
      name: 'L6: nextCursor empty string ends listing with success',
      pages: [() => ({ result: { tools: [tool('a')], nextCursor: '' } })],
      expected: { ok: true, tools: [tool('a')] },
      expectedCalls: 1,
    },
    {
      name: 'L7: cursor of exactly 4,096 UTF-16 code units succeeds',
      pages: [
        () => ({ result: { tools: [tool('a')], nextCursor: 'x'.repeat(4096) } }),
        () => ({ result: { tools: [tool('b')] } }),
      ],
      expected: { ok: true, tools: [tool('a'), tool('b')] },
      expectedCalls: 2,
      expectedCursors: [undefined, 'x'.repeat(4096)],
    },
    {
      name: 'L7: cursor of 4,097 UTF-16 code units fails as bad cursor',
      pages: [() => ({ result: { tools: [tool('a')], nextCursor: 'x'.repeat(4097) } })],
      expected: { ok: false, reason: 'cursor' },
      expectedCalls: 1,
    },
    ...([0, false, true, 7, { cursor: 'c1' }, ['c1']].map(badCursor => ({
      name: `L7: non-string cursor ${JSON.stringify(badCursor)} fails as bad cursor`,
      pages: [() => ({ result: { tools: [tool('a')], nextCursor: badCursor } })],
      expected: { ok: false, reason: 'cursor' },
      expectedCalls: 1,
    }))),
    {
      name: 'L7: repeating the cursor just sent fails as bad cursor',
      pages: [
        () => ({ result: { tools: [tool('a')], nextCursor: 'c1' } }),
        () => ({ result: { tools: [tool('b')], nextCursor: 'c1' } }),
      ],
      expected: { ok: false, reason: 'cursor' },
      expectedCalls: 2,
    },
    {
      name: 'L7: repeating an earlier cursor fails as bad cursor',
      pages: [
        () => ({ result: { tools: [tool('a')], nextCursor: 'c1' } }),
        () => ({ result: { tools: [tool('b')], nextCursor: 'c2' } }),
        () => ({ result: { tools: [tool('c')], nextCursor: 'c1' } }),
      ],
      expected: { ok: false, reason: 'cursor' },
      expectedCalls: 3,
    },
    {
      name: 'L8: 10 pages ending without nextCursor succeeds',
      pages: Array.from({ length: maxListPages }, (_, i) => () => ({
        result: { tools: [tool(`p_${i}`)], ...(i < maxListPages - 1 ? { nextCursor: `c${i + 1}` } : {}) },
      })),
      check: res => {
        assert.equal(res.ok, true);
        assert.equal(res.tools.length, maxListPages);
      },
      expectedCalls: maxListPages,
    },
    {
      name: 'L8: 10 pages ending with nextCursor null succeeds',
      pages: Array.from({ length: maxListPages }, (_, i) => () => ({
        result: { tools: [tool(`p_${i}`)], nextCursor: i < maxListPages - 1 ? `c${i + 1}` : null },
      })),
      check: res => {
        assert.equal(res.ok, true);
        assert.equal(res.tools.length, maxListPages);
      },
      expectedCalls: maxListPages,
    },
    {
      name: 'L8: 11 pages fails after 10 calls with reason pages',
      pages: Array.from({ length: maxListPages + 1 }, (_, i) => () => ({
        result: { tools: [tool(`p_${i}`)], nextCursor: `c${i + 1}` },
      })),
      expected: { ok: false, reason: 'pages' },
      expectedCalls: maxListPages,
    },
    {
      name: 'L9: order checks L2 before L3 (error object + non-object result -> request)',
      pages: [() => ({ error: { code: -32000, message: 'err' }, result: null })],
      expected: { ok: false, reason: 'request', message: 'err' },
      expectedCalls: 1,
    },
    {
      name: 'L9: order checks L5 before L7 (1,001 tools + bad cursor -> tools)',
      pages: [() => ({
        result: {
          tools: Array.from({ length: maxListTools + 1 }, (_, i) => tool(`t_${i}`)),
          nextCursor: 7,
        },
      })],
      expected: { ok: false, reason: 'tools' },
      expectedCalls: 1,
    },
    {
      name: 'L9: order checks L7 before L8 (10th page with bad cursor -> cursor)',
      pages: Array.from({ length: maxListPages }, (_, i) => () => ({
        result: { tools: [tool(`p_${i}`)], nextCursor: i < maxListPages - 1 ? `c${i + 1}` : 7 },
      })),
      expected: { ok: false, reason: 'cursor' },
      expectedCalls: maxListPages,
    },
  ];

  for (const tc of cases) {
    await t.test(tc.name, async () => {
      const cursors = [];
      const pageNumbers = [];
      let calls = 0;
      const result = await listAllTools(async (cursor, pageNumber) => {
        cursors.push(cursor);
        pageNumbers.push(pageNumber);
        const idx = calls++;
        return tc.pages[idx](cursor);
      });
      assert.equal(calls, tc.expectedCalls);
      assert.deepEqual(pageNumbers, Array.from({ length: tc.expectedCalls }, (_, i) => i + 1));
      if (tc.expectedCursors) assert.deepEqual(cursors, tc.expectedCursors);
      if (tc.expected) assert.deepEqual(result, tc.expected);
      if (tc.check) tc.check(result);
    });
  }

  await t.test('L1: toolListRequestId formats 1-based page numbers', () => {
    assert.equal(toolListRequestId(1), 'switchboard-list-1');
    assert.equal(toolListRequestId(2), 'switchboard-list-2');
    assert.equal(toolListRequestId(maxListPages), 'switchboard-list-10');
  });

  await t.test('L2: rejected page call propagates error after 1 call', async () => {
    let calls = 0;
    await assert.rejects(
      () => listAllTools(async () => {
        calls++;
        throw new Error('transport boom');
      }),
      /transport boom/,
    );
    assert.equal(calls, 1);
  });
});
