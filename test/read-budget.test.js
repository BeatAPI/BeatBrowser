import test from 'node:test';
import assert from 'node:assert/strict';
import {createReadBudget} from '../extension/read-budget.js';

test('only identical simultaneous observations share work, actions can always stop', async () => {
  let time = 0, calls = 0;
  const gate = createReadBudget(() => time);
  const run = (cmd, sid = 'owner') => gate.run(7, sid, cmd, {}, async () => ++calls);
  const [a, b, c] = await Promise.all([run('network'), run('network'), run('network', 'other')]);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(await run('eval'), await run('eval'));
  await run('eval');
  await run('eval');
  assert.throws(() => run('eval'), { code: 'RATE_LIMITED', message: /budget/ });
  // Non-observation commands always bypass the read budget.
  await run('spaces');
  time = 1000;
  await run('eval');
});

test('steady slow long-running reads beyond 60 seconds are never rate-limited', async () => {
  let time = 0, calls = 0;
  const gate = createReadBudget(() => time);
  const run = cmd => gate.run(7, 'owner', cmd, {}, async () => ++calls);
  // Read every 3 seconds for 3 minutes (60 reads over 180 seconds).
  for (let i = 0; i < 60; i++) {
    await run(i % 2 === 0 ? 'snapshot' : 'read_text');
    time += 3000;
  }
  assert.equal(calls, 60);
});

test('rejected retries during cooldown never self-lock token bucket or sliding window', async () => {
  let time = 0, calls = 0;
  const gate = createReadBudget(() => time);
  const run = cmd => gate.run(7, 'owner', cmd, {}, async () => ++calls);

  // Exhaust burst of 6 reads at t=0.
  for (let i = 0; i < 6; i++) await run('eval');
  assert.throws(() => run('eval'), { code: 'RATE_LIMITED' });

  // Aggressive retries every 100ms must not reset tab.last or prolong the 500ms refill.
  for (let t = 100; t < 500; t += 100) {
    time = t;
    assert.throws(() => run('eval'), { code: 'RATE_LIMITED' });
  }
  time = 500;
  await run('eval');
  assert.equal(calls, 7);

  // Fill the 60-second sliding window (remaining 53 reads at 600ms intervals).
  for (let i = 0; i < 53; i++) {
    time += 600;
    await run('eval');
  }
  assert.equal(calls, 60);

  // Next read hits the 60s window limit even though tokens are available.
  time += 600;
  assert.throws(() => run('eval'), { code: 'RATE_LIMITED' });

  // Retrying repeatedly before the earliest timestamp expires must not extend the lock.
  for (let t = time + 2000; t < 60000; t += 2000) {
    time = t;
    assert.throws(() => run('eval'), { code: 'RATE_LIMITED' });
  }

  // Once the first burst at t=0 falls out of the 60s window, reads recover immediately.
  time = 60000;
  await run('eval');
  assert.equal(calls, 61);
});
