import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

test('tracked source and fixtures contain no personal paths, emails, UUIDs, or Multica issue links', () => {
  const paths = execFileSync('git', ['ls-files', '--cached', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  const privatePath = new RegExp(['Users', 'home'].map(segment => '/' + segment + '/').join('|') + '|~/' + '\\.claude-');
  // Ignore URL ref qualifiers and npm scope names.
  const email = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?=[\s"'<>),]|$)/;
  const uuid = new RegExp([8, 4, 4, 4, 12].map(n => `[0-9a-f]{${n}}`).join('-'), 'i');
  const multicaIssue = new RegExp(['multica', 'ai'].join('\\.') + '/[^/\\s]+/' + 'issues/', 'i');
  for (const path of paths) {
    const contents = readFileSync(path, 'utf8');
    assert.doesNotMatch(contents, privatePath, path);
    assert.doesNotMatch(contents, email, path);
    assert.doesNotMatch(contents, multicaIssue, path);
    if (path.endsWith('.md') || (path.startsWith('templates/') && path.endsWith('.json'))) {
      assert.doesNotMatch(contents, uuid, path);
    }
  }
});
