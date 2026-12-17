/*
 Copyright 2026 Google LLC

 Licensed under the Apache License, Version 2.0 (the "License");
 you may not use this file except in compliance with the License.
 You may obtain a copy of the License at

      https://www.apache.org/licenses/LICENSE-2.0

 Unless required by applicable law or agreed to in writing, software
 distributed under the License is distributed on an "AS IS" BASIS,
 WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 See the License for the specific language governing permissions and
 limitations under the License.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function extractScript(relPath) {
  const lines = fs.readFileSync(path.join(repoRoot, relPath), 'utf8').split(/\r?\n/);
  const scripts = [];
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(\s*)script:\s*\|[-+]?\s*$/);
    if (!match) continue;
    const keyIndent = match[1].length;
    let blockIndent = null;
    const body = [];
    for (i = i + 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === '') {
        body.push('');
        continue;
      }
      const indent = line.match(/^(\s*)/)[1].length;
      if (indent <= keyIndent) {
        i--;
        break;
      }
      if (blockIndent === null) blockIndent = indent;
      body.push(line.slice(blockIndent));
    }
    scripts.push(body.join('\n'));
  }
  assert.equal(scripts.length, 1, `expected one script block in ${relPath}`);
  return scripts[0];
}

async function withEnv(overrides, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

const specialValue = 'sample "a" `b` ${undefinedVar}';

for (const relPath of [
  'actions/steps/get-job/action.yaml',
  'actions/steps/create-status/action.yaml',
]) {
  test(`${relPath} avoids workflow expressions inside script`, () => {
    const script = extractScript(relPath);
    assert.equal(script.includes('${{'), false);
    assert.doesNotThrow(() => new AsyncFunction('github', 'core', script));
  });
}

test('get-job treats input metacharacters as literal strings', async () => {
  const run = new AsyncFunction(
    'github',
    'core',
    extractScript('actions/steps/get-job/action.yaml'),
  );
  let failedMessage = null;
  const core = {setFailed: msg => { failedMessage = msg; }};
  const github = {
    rest: {
      actions: {
        listJobsForWorkflowRun: async ({owner, repo, run_id, page}) => {
          assert.equal(owner, 'owner"1');
          assert.equal(repo, 'repo`2');
          assert.equal(run_id, '123');
          if (page === 1) {
            return {
              data: {
                jobs: [{name: `ci / ${specialValue}`, id: 42, html_url: 'https://example.com/42'}],
              },
            };
          }
          return {data: {jobs: []}};
        },
      },
    },
  };

  const result = await withEnv(
    {
      JOB_NAME: specialValue,
      REPOSITORY_OWNER: 'owner"1',
      REPOSITORY_NAME: 'repo`2',
      RUN_ID: '123',
    },
    () => run(github, core),
  );
  assert.deepEqual(result, {id: 42, url: 'https://example.com/42'});
  assert.equal(failedMessage, null);

  await withEnv(
    {
      JOB_NAME: `missing ${specialValue}`,
      REPOSITORY_OWNER: 'owner"1',
      REPOSITORY_NAME: 'repo`2',
      RUN_ID: '123',
    },
    () => run(github, core),
  );
  assert.equal(failedMessage, `Job not found: 'missing ${specialValue}'`);
});

test('create-status preserves literal inputs, defaults, and strict if check', async () => {
  const run = new AsyncFunction(
    'github',
    'core',
    extractScript('actions/steps/create-status/action.yaml'),
  );
  const created = [];
  const listCalls = [];
  const core = {setFailed: msg => assert.fail(`unexpected setFailed: ${msg}`)};
  const github = {
    rest: {
      repos: {
        listCommitStatusesForRef: async args => {
          listCalls.push(args);
          if (args.page === 1) {
            return {
              data: [{state: 'pending', context: specialValue, description: 'Queued', updated_at: new Date().toISOString()}],
            };
          }
          return {data: []};
        },
        createCommitStatus: args => { created.push(args); },
      },
    },
  };

  const baseEnv = {
    CHECK_SHA: 'abc"123',
    CHECK_NAME: specialValue,
    CHECK_STATUS: 'queued',
    CHECK_TITLE: undefined,
    CHECK_URL: undefined,
    CHECK_IF: 'true',
    REPOSITORY_OWNER: 'owner"1',
    REPOSITORY_NAME: 'repo`2',
  };

  const queued = await withEnv(baseEnv, () => run(github, core));
  assert.deepEqual(queued, {
    sha: 'abc"123',
    name: specialValue,
    status: 'queued',
    title: '',
    url: '',
    'repository-name': 'repo`2',
    'repository-owner': 'owner"1',
    if: true,
  });
  assert.equal(created.length, 1);
  assert.equal(created[0].context, specialValue);
  assert.equal(created[0].description, 'Queued');
  assert.equal(created[0].target_url, undefined);

  const terminal = await withEnv(
    {...baseEnv, CHECK_STATUS: 'success', CHECK_TITLE: specialValue},
    () => run(github, core),
  );
  assert.equal(terminal.title, specialValue);
  assert.equal(listCalls[0].owner, 'owner"1');
  assert.equal(listCalls[0].repo, 'repo`2');
  assert.match(created[1].description, / in \d+s$/);

  for (const nonTrue of ['false', '', 'true || false']) {
    const skipped = await withEnv({...baseEnv, CHECK_IF: nonTrue}, () => run(github, core));
    assert.equal(skipped.if, false);
  }
  assert.equal(created.length, 2);

  await withEnv({...baseEnv, CHECK_STATUS: specialValue}, async () => {
    await assert.rejects(() => run(github, core), err => {
      assert.ok(err.message.includes(`Unknown status "${specialValue}"`));
      return true;
    });
  });
});
