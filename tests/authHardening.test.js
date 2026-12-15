import { resetWorld, addUser, startApp, query, tokenFor } from './helpers.js';
import { test, describe, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { createAuthRouter } from '../src/routes/auth.js';
import { createAttemptLimiter } from '../src/middleware/rateLimit.js';
import adminRouter from '../src/routes/admin.js';
import picksRouter from '../src/routes/picks.js';
import { createApp } from '../src/app.js';

const MINUTE = 60 * 1000;
const PASSWORD = 'correct-horse';

// A user whose password we know (cost 4 keeps the tests fast).
function userWithPassword(username, password = PASSWORD, { admin = false, mustChange = false } = {}) {
  const id = Number(query(
    "INSERT INTO users (username, password_hash, full_name, is_admin, must_change_password) VALUES ($1, $2, $1, $3, $4)",
    [username, bcrypt.hashSync(password, 4), admin ? 1 : 0, mustChange ? 1 : 0]).lastInsertRowid);
  query('INSERT INTO season_entries (user_id, season) VALUES ($1, (SELECT MAX(year) FROM seasons))', [id]);
  return id;
}

// Fetches with an explicit cookie and a pretend client address (read from x-test-ip).
function client(app) {
  const call = async (method, path, { body, cookie, ip = '10.0.0.1' } = {}) => {
    const res = await fetch(`http://127.0.0.1:${app.port}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'x-test-ip': ip, ...(cookie ? { cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    const setCookie = res.headers.get('set-cookie');
    return { status: res.status, body: json, headers: res.headers, cookie: setCookie ? setCookie.split(';')[0] : null };
  };
  return {
    get: (p, o) => call('GET', p, o),
    post: (p, body, o) => call('POST', p, { ...o, body }),
    login: (username, password, o) => call('POST', '/auth/login', { ...o, body: { username, password } }),
  };
}

// Polls until `cond()` holds, failing instead of hanging if it never does.
async function until(cond, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await new Promise(r => setTimeout(r, 5));
  }
}

describe('registration rate limiting', () => {
  let app, api;
  const register = (name, o) => api.post('/auth/register', { username: name, password: 'hunter22', fullName: 'Some One' }, o);
  const start = async limits => {
    app = await startApp({ '/auth': createAuthRouter({ now: () => 1_000_000, clientIp: req => req.headers['x-test-ip'], limits }) });
    api = client(app);
  };
  after(() => app?.close());
  beforeEach(async () => { resetWorld(); await app?.close(); app = null; });

  test('one address gets a few sign-ups per window, then a 429', async () => {
    await start({ perPair: 3 });
    for (const name of ['a1', 'a2', 'a3']) assert.equal((await register(name)).status, 200);
    const blocked = await register('a4');
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    assert.equal(query('SELECT COUNT(*) AS n FROM users').rows[0].n, 3);
  });

  test('another address is unaffected', async () => {
    await start({ perPair: 1 });
    assert.equal((await register('b1')).status, 200);
    assert.equal((await register('b2')).status, 429);
    assert.equal((await register('b3', { ip: '10.0.0.2' })).status, 200);
  });

  test('with LOGIN_LIMIT_BY=username one address still cannot exhaust everyone else\'s sign-ups', async () => {
    await start({ by: 'username', perPair: 2 });
    assert.equal((await register('c1')).status, 200);
    assert.equal((await register('c2')).status, 200);
    assert.equal((await register('c3')).status, 429);
    assert.equal((await register('c4', { ip: '10.0.0.2' })).status, 200);
  });

  test('too many hashes at once are turned away at once, not locked out for the window', async () => {
    const release = [];
    app = await startApp({ '/auth': createAuthRouter({
      now: () => 1_000_000, clientIp: req => req.headers['x-test-ip'], limits: { perPair: 100, perIp: 100 },
      maxConcurrentHashes: 2, hashPassword: () => new Promise(resolve => release.push(() => resolve('hash'))),
    }) });
    api = client(app);
    const pending = ['d1', 'd2'].map(name => register(name, { ip: `10.0.1.${name.slice(1)}` }));
    await until(() => release.length >= 2);
    // Without a cap this request would wait on a hash that is never released.
    const turnedAway = await Promise.race([
      register('d3', { ip: '10.0.1.3' }),
      new Promise(resolve => setTimeout(() => resolve({ status: 'still waiting', headers: new Headers() }), 1500)),
    ]);
    assert.equal(turnedAway.status, 503);
    assert.ok(Number(turnedAway.headers.get('retry-after')) > 0);
    release.forEach(r => r());
    assert.deepEqual((await Promise.all(pending)).map(r => r.status), [200, 200]);
    // the slots are free again
    const again = register('d4', { ip: '10.0.1.4' });
    await until(() => release.length >= 3);
    release[2]();
    assert.equal((await again).status, 200);
  });
});

describe('login rate limiting', () => {
  let app, api, clock;
  const start = async (limits = {}, extra = {}) => {
    clock = 1_000_000;
    app = await startApp({ '/auth': createAuthRouter({ now: () => clock, clientIp: req => req.headers['x-test-ip'], limits, ...extra }) });
    api = client(app);
  };
  after(() => app?.close());
  beforeEach(async () => { resetWorld(); await app?.close(); app = null; });

  test('five wrong passwords lock that username from that address, even for the right password', async () => {
    await start();
    userWithPassword('alice');
    for (let i = 0; i < 5; i++) assert.equal((await api.login('alice', 'nope-nope-1')).status, 401);
    const locked = await api.login('alice', PASSWORD);
    assert.equal(locked.status, 429);
    assert.match(locked.body.error, /too many/i);
    assert.ok(Number(locked.headers.get('retry-after')) > 0);
  });

  test('the lock wears off after the window', async () => {
    await start();
    userWithPassword('alice');
    for (let i = 0; i < 5; i++) await api.login('alice', 'nope-nope-1');
    assert.equal((await api.login('alice', PASSWORD)).status, 429);
    clock += 15 * MINUTE + 1000;
    assert.equal((await api.login('alice', PASSWORD)).status, 200);
  });

  test('after the window passes the count starts fresh, and the same player can be locked again', async () => {
    await start();
    userWithPassword('alice');
    for (let i = 0; i < 5; i++) await api.login('alice', 'nope-nope-1');
    assert.equal((await api.login('alice', PASSWORD)).status, 429);
    clock += 15 * MINUTE + 1000;
    for (let i = 0; i < 4; i++) assert.equal((await api.login('alice', 'nope-nope-1')).status, 401); // 4 is not 5 again
    assert.equal((await api.login('alice', 'nope-nope-1')).status, 401);                             // the 5th failure of the new window
    assert.equal((await api.login('alice', PASSWORD)).status, 429);                                  // locked again
  });

  test('a successful login clears the failures, so a typo or two never adds up', async () => {
    await start();
    userWithPassword('alice');
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 4; i++) await api.login('alice', 'nope-nope-1');
      assert.equal((await api.login('alice', PASSWORD)).status, 200);
    }
  });

  test('locking one username from one address does not lock other players or other addresses', async () => {
    await start();
    userWithPassword('alice'); userWithPassword('bob');
    for (let i = 0; i < 5; i++) await api.login('alice', 'nope-nope-1', { ip: '10.0.0.1' });
    assert.equal((await api.login('bob', PASSWORD, { ip: '10.0.0.1' })).status, 200);
    assert.equal((await api.login('alice', PASSWORD, { ip: '10.0.0.2' })).status, 200);
  });

  test('guessing one username from many addresses is still stopped', async () => {
    await start({ perUser: 6 });
    userWithPassword('alice');
    for (let i = 0; i < 6; i++) await api.login('alice', 'nope-nope-1', { ip: `10.0.1.${i}` });
    assert.equal((await api.login('alice', PASSWORD, { ip: '10.0.9.9' })).status, 429);
  });

  test('one address trying many usernames is stopped, including names that do not exist', async () => {
    await start({ perIp: 4 });
    userWithPassword('alice');
    for (let i = 0; i < 4; i++) assert.equal((await api.login(`ghost${i}`, 'nope-nope-1')).status, 401);
    assert.equal((await api.login('alice', PASSWORD)).status, 429);
  });

  test('usernames differing only in case share one counter', async () => {
    await start();
    userWithPassword('alice');
    for (const name of ['alice', 'ALICE', 'Alice', 'aLiCe', 'alice']) await api.login(name, 'nope-nope-1');
    assert.equal((await api.login('Alice', PASSWORD)).status, 429);
  });

  test('a locked attempt is refused before any password hashing', async () => {
    await start();
    userWithPassword('alice');
    for (let i = 0; i < 5; i++) await api.login('alice', 'nope-nope-1');
    const compare = mock.method(bcrypt, 'compare');
    await api.login('alice', PASSWORD);
    assert.equal(compare.mock.calls.length, 0);
    compare.mock.restore();
  });

  describe('where the address comes from', () => {
    const post = (port, username, password, headers = {}) => fetch(`http://127.0.0.1:${port}/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ username, password }) }).then(r => r.status);

    test('a client-supplied X-Forwarded-For does not let it escape the address limits', async () => {
      clock = 1_000_000;
      app = await startApp({ '/auth': createAuthRouter({ now: () => clock, limits: { perIp: 3 } }) });
      const warn = mock.method(console, 'warn', () => {});
      userWithPassword('alice');
      // Six guesses, each claiming a different origin. Express ignores the header without TRUST_PROXY, and so do we.
      for (let i = 0; i < 3; i++) assert.equal(await post(app.port, `ghost${i}`, 'nope-nope-1', { 'X-Forwarded-For': `198.51.100.${i}` }), 401);
      assert.equal(await post(app.port, 'alice', PASSWORD, { 'X-Forwarded-For': '198.51.100.99' }), 429);
      warn.mock.restore();
    });

    test('says once that the proxy address is what is being counted, and how to fix it', async () => {
      clock = 1_000_000;
      app = await startApp({ '/auth': createAuthRouter({ now: () => clock }) });
      const warn = mock.method(console, 'warn', () => {});
      userWithPassword('alice');
      for (let i = 0; i < 3; i++) await post(app.port, 'alice', PASSWORD, { 'X-Forwarded-For': '203.0.113.7, 10.1.1.1' });
      const hints = warn.mock.calls.map(c => String(c.arguments[0])).filter(m => /TRUST_PROXY/.test(m));
      assert.equal(hints.length, 1);
      assert.match(hints[0], /LOGIN_LIMIT_BY=username/);
      warn.mock.restore();
    });

    test('limiting by username only is an explicit setting, and then address limits are off', async () => {
      clock = 1_000_000;
      app = await startApp({ '/auth': createAuthRouter({ now: () => clock, limits: { by: 'username', perIp: 3, perUser: 4 } }) });
      userWithPassword('alice');
      for (let i = 0; i < 10; i++) assert.equal(await post(app.port, `ghost${i}`, 'nope-nope-1', { 'X-Forwarded-For': '203.0.113.7' }), 401);
      assert.equal(await post(app.port, 'alice', PASSWORD), 200);          // many guesses at other names did not lock alice
      for (let i = 0; i < 4; i++) await post(app.port, 'alice', 'nope-nope-1');
      assert.equal(await post(app.port, 'alice', PASSWORD), 429);          // but the per-username limit still holds
    });

    test('without a proxy header the per-address limit applies as normal', async () => {
      clock = 1_000_000;
      app = await startApp({ '/auth': createAuthRouter({ now: () => clock, limits: { perIp: 3 } }) });
      userWithPassword('alice');
      for (let i = 0; i < 3; i++) await post(app.port, `ghost${i}`, 'nope-nope-1');
      assert.equal(await post(app.port, 'alice', PASSWORD), 429);
    });
  });

  describe('counting attempts', () => {
    test('overlapping guesses are counted as they start, so a burst cannot all get password hashing', async () => {
      await start();
      userWithPassword('alice');
      const compare = mock.method(bcrypt, 'compare');
      const results = await Promise.all(Array.from({ length: 12 }, () => api.login('alice', 'nope-nope-1')));
      assert.equal(results.filter(r => r.status === 401).length, 5);
      assert.equal(results.filter(r => r.status === 429).length, 7);
      assert.equal(compare.mock.calls.length, 5); // not 12
      compare.mock.restore();
    });

    test('a correct password in a burst is not charged against the address budget', async () => {
      await start({ perIp: 3 });
      userWithPassword('alice');
      for (let i = 0; i < 10; i++) assert.equal((await api.login('alice', PASSWORD)).status, 200);
    });

    test('a correct password clears the lock at every address, not just the one it came from', async () => {
      await start();
      userWithPassword('alice');
      for (let i = 0; i < 5; i++) await api.login('alice', 'nope-nope-1', { ip: '10.0.0.1' }); // locked at home
      assert.equal((await api.login('alice', PASSWORD, { ip: '10.0.0.1' })).status, 429);
      assert.equal((await api.login('alice', PASSWORD, { ip: '10.0.0.2' })).status, 200);       // signs in elsewhere
      assert.equal((await api.login('alice', PASSWORD, { ip: '10.0.0.1' })).status, 200);       // and home works again
    });

    test('accounts that differ only in case or padding never share a counter', async () => {
      await start();
      query('DROP INDEX IF EXISTS idx_users_username_nocase'); // legacy data the unique index would normally prevent
      userWithPassword('Sam'); userWithPassword('sam'); userWithPassword('sam ');
      for (let i = 0; i < 5; i++) await api.login('sam', 'nope-nope-1');
      assert.equal((await api.login('sam', PASSWORD)).status, 429);   // that one is locked...
      assert.equal((await api.login('Sam', PASSWORD)).status, 200);   // ...its look-alikes are not
      assert.equal((await api.login('sam ', PASSWORD)).status, 200);
    });

    test('a name that does not exist is limited like one that does, whatever its capitalisation', async () => {
      await start();
      for (const name of ['ghost', 'GHOST', 'Ghost', 'gHoSt', 'ghost']) assert.equal((await api.login(name, 'nope-nope-1')).status, 401);
      assert.equal((await api.login('Ghost', 'nope-nope-1')).status, 429);
    });
  });
});

describe('the attempt limiter itself', () => {
  test('memory stays bounded when flooded with distinct names, and the newest still lock', () => {
    let clock = 0;
    const limiter = createAttemptLimiter({ now: () => clock, limits: { maxBuckets: 20 } });
    for (let i = 0; i < 500; i++) limiter.begin('203.0.113.9', `name:flood${i}`);
    assert.ok(limiter.size() <= 20, `size ${limiter.size()}`);
    for (let i = 0; i < 5; i++) limiter.begin('203.0.113.9', 'name:victim');
    assert.equal(limiter.begin('203.0.113.9', 'name:victim').blocked, true);
  });

  test('expired buckets are cleaned out as new ones arrive', () => {
    let clock = 0;
    const limiter = createAttemptLimiter({ now: () => clock, limits: { maxBuckets: 10 } });
    for (let i = 0; i < 10; i++) limiter.begin(null, `name:old${i}`);
    clock += 16 * MINUTE;
    limiter.begin(null, 'name:new');
    assert.ok(limiter.size() <= 10);
    assert.equal(limiter.begin(null, 'name:old0').blocked, false);
  });

  test('keys are bounded in length, so a huge username cannot be used to bloat memory', () => {
    const limiter = createAttemptLimiter();
    const long = 'x'.repeat(100_000);
    for (let i = 0; i < 5; i++) limiter.begin('203.0.113.9', `name:${long}`);
    assert.equal(limiter.begin('203.0.113.9', `name:${long}y`).blocked, true); // same first 80 characters, same bucket
  });
});

describe('login timing', () => {
  let app;
  before(async () => { app = await startApp({ '/auth': createAuthRouter() }); });
  after(() => app.close());
  beforeEach(resetWorld);

  test('an unknown username costs a password hash comparison, like a known one', async () => {
    userWithPassword('alice');
    const compare = mock.method(bcrypt, 'compare');
    const api = client(app);
    await api.login('alice', 'nope-nope-1', { ip: '10.9.0.1' });
    const known = compare.mock.calls.length;
    await api.login('nobody', 'nope-nope-1', { ip: '10.9.0.2' });
    assert.equal(compare.mock.calls.length, known * 2);
    assert.equal(known, 1);
    // ...and it must be real work: comparing against an empty or malformed hash returns at once.
    // Production hashes are bcrypt cost 10 (the test users use 4 only to run fast).
    const placeholder = compare.mock.calls[1].arguments[1];
    assert.match(placeholder, /^\$2[aby]\$10\$.{53}$/);
    compare.mock.restore();
  });
});

describe('sessions are tied to the account', () => {
  let app, api;
  before(async () => { app = await startApp({ '/auth': createAuthRouter(), '/admin': adminRouter, '/picks': picksRouter }); api = client(app); });
  after(() => app.close());
  beforeEach(resetWorld);

  const loginCookie = async (username, password = PASSWORD, ip = '10.7.0.1') => (await api.login(username, password, { ip })).cookie;
  const me = cookie => api.get('/auth/me', { cookie });
  const guarded = cookie => api.get('/picks/my-teams?season=2027', { cookie });

  test('changing your password ends your other sessions but keeps this one signed in', async () => {
    userWithPassword('alice');
    const phone = await loginCookie('alice');
    const laptop = await loginCookie('alice');
    const changed = await api.post('/auth/change-password', { currentPassword: PASSWORD, newPassword: 'a-new-passphrase' }, { cookie: phone });
    assert.equal(changed.status, 200);
    assert.ok(changed.cookie, 'a fresh cookie is issued');
    assert.equal((await me(laptop)).status, 401);
    assert.equal((await guarded(laptop)).status, 401);
    assert.equal((await me(phone)).status, 401);                // the old token for this device is dead too...
    assert.equal((await me(changed.cookie)).status, 200);       // ...the new one is the one that works
  });

  test('an admin resetting a password signs that player out everywhere', async () => {
    const alice = userWithPassword('alice');
    const admin = userWithPassword('boss', PASSWORD, { admin: true });
    const session = await loginCookie('alice');
    const adminCookie = await loginCookie('boss', PASSWORD, '10.7.0.2');
    assert.equal((await me(session)).status, 200);
    const reset = await api.post(`/admin/users/${alice}/reset-password`, { tempPassword: 'temporary-pass' }, { cookie: adminCookie });
    assert.equal(reset.status, 200);
    assert.equal((await me(session)).status, 401);
    assert.equal((await me(adminCookie)).status, 200); // the admin's own session is untouched
    void admin;
  });

  test('a deleted account stops working at once, not when its token expires', async () => {
    const alice = userWithPassword('alice');
    const session = await loginCookie('alice');
    assert.equal((await guarded(session)).status, 200);
    query('DELETE FROM season_entries WHERE user_id = $1', [alice]);
    query('DELETE FROM users WHERE id = $1', [alice]);
    assert.equal((await guarded(session)).status, 401);
  });

  test('an admin who is demoted loses admin rights immediately', async () => {
    const boss = userWithPassword('boss', PASSWORD, { admin: true });
    userWithPassword('victim');
    const cookie = await loginCookie('boss');
    assert.equal((await api.get('/admin/not-joined', { cookie })).status, 200);
    query('UPDATE users SET is_admin = 0 WHERE id = $1', [boss]);
    assert.equal((await api.get('/admin/not-joined', { cookie })).status, 403);
  });

  test('tokens issued before sessions were versioned keep working until the password changes, then stop', async () => {
    const alice = userWithPassword('alice');
    const legacy = `token=${tokenFor(alice)}`; // no version claim = version 0
    assert.equal((await me(legacy)).status, 200);
    const phone = await loginCookie('alice');
    assert.equal((await api.post('/auth/change-password', { currentPassword: PASSWORD, newPassword: 'a-new-passphrase' }, { cookie: phone })).status, 200);
    assert.equal((await me(legacy)).status, 401);
  });

  test('an ended session does not clear the cookie, since the device may already hold the new one', async () => {
    const alice = userWithPassword('alice');
    const stale = await loginCookie('alice');
    query('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [alice]);
    const res = await me(stale);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('set-cookie'), null);
  });

  test('a deleted account is cleared (nothing newer can exist)', async () => {
    const alice = userWithPassword('alice');
    const session = await loginCookie('alice');
    query('DELETE FROM season_entries WHERE user_id = $1', [alice]);
    query('DELETE FROM users WHERE id = $1', [alice]);
    assert.match((await me(session)).headers.get('set-cookie') ?? '', /token=;/);
  });

  test('a password change that loses a race with an admin reset does not overwrite the reset', async () => {
    const alice = userWithPassword('alice');
    const session = await loginCookie('alice');
    const realHash = bcrypt.hash;
    // While the new password is being hashed, an admin resets the account.
    const hash = mock.method(bcrypt, 'hash', async (...args) => {
      query("UPDATE users SET password_hash = 'RESET-BY-ADMIN', must_change_password = 1, token_version = token_version + 1 WHERE id = $1", [alice]);
      return realHash.apply(bcrypt, args);
    });
    const res = await api.post('/auth/change-password', { currentPassword: PASSWORD, newPassword: 'a-new-passphrase' }, { cookie: session });
    hash.mock.restore();
    assert.equal(res.status, 409);
    assert.equal(res.cookie, null, 'no fresh session is issued');
    const row = query('SELECT password_hash, must_change_password FROM users WHERE id = $1', [alice]).rows[0];
    assert.equal(row.password_hash, 'RESET-BY-ADMIN');
    assert.equal(row.must_change_password, 1);
  });
});

describe('changing your own password', () => {
  let app, api;
  before(async () => { app = await startApp({ '/auth': createAuthRouter() }); api = client(app); });
  after(() => app.close());
  beforeEach(resetWorld);

  const as = async (username, password = PASSWORD) => (await api.login(username, password, { ip: `10.8.0.${Math.floor(Math.random() * 200)}` })).cookie;
  const change = (cookie, body) => api.post('/auth/change-password', body, { cookie });

  test('needs the current password, and the new one works afterwards', async () => {
    userWithPassword('alice');
    const cookie = await as('alice');
    assert.equal((await change(cookie, { newPassword: 'a-new-passphrase' })).status, 400);            // missing current
    assert.equal((await change(cookie, { currentPassword: 'wrong-wrong', newPassword: 'a-new-passphrase' })).status, 403);
    assert.equal((await change(cookie, { currentPassword: PASSWORD, newPassword: 'a-new-passphrase' })).status, 200);
    assert.equal((await api.login('alice', 'a-new-passphrase', { ip: '10.8.1.1' })).status, 200);
    assert.equal((await api.login('alice', PASSWORD, { ip: '10.8.1.2' })).status, 401);
  });

  test('rejects a new password that is too short, not a string, or the same as the current one', async () => {
    userWithPassword('alice');
    const cookie = await as('alice');
    for (const newPassword of ['short', 12345678, null, { a: 1 }]) {
      assert.equal((await change(cookie, { currentPassword: PASSWORD, newPassword })).status, 400, String(newPassword));
    }
    assert.equal((await change(cookie, { currentPassword: PASSWORD, newPassword: PASSWORD })).status, 400);
    assert.equal((await change(cookie, { currentPassword: 12345678, newPassword: 'a-new-passphrase' })).status, 400);
  });

  test('repeated wrong current passwords are rate limited, so a stolen session cannot guess the password', async () => {
    userWithPassword('alice');
    const cookie = await as('alice');
    for (let i = 0; i < 5; i++) assert.equal((await change(cookie, { currentPassword: 'wrong-wrong', newPassword: 'a-new-passphrase' })).status, 403);
    const locked = await change(cookie, { currentPassword: PASSWORD, newPassword: 'a-new-passphrase' });
    assert.equal(locked.status, 429);
  });

  test('a player on a temporary password can set their own without knowing it again', async () => {
    userWithPassword('newbie', 'temporary-pass', { mustChange: true });
    const cookie = await as('newbie', 'temporary-pass');
    const res = await change(cookie, { newPassword: 'my-own-passphrase' });
    assert.equal(res.status, 200);
    assert.equal(query("SELECT must_change_password AS m FROM users WHERE username = 'newbie'").rows[0].m, 0);
  });

  test('the forced flow still refuses to reuse the temporary password', async () => {
    userWithPassword('newbie', 'temporary-pass', { mustChange: true });
    const cookie = await as('newbie', 'temporary-pass');
    assert.equal((await change(cookie, { newPassword: 'temporary-pass' })).status, 400);
  });

  test('requires being signed in', async () => {
    assert.equal((await change(undefined, { currentPassword: PASSWORD, newPassword: 'a-new-passphrase' })).status, 401);
  });
});

describe('password length', () => {
  let app, api;
  before(async () => { app = await startApp({ '/auth': createAuthRouter(), '/admin': adminRouter }); api = client(app); });
  after(() => app.close());
  beforeEach(resetWorld);

  test('sign-up needs 8 characters', async () => {
    const body = (password, username) => ({ username, password, fullName: 'Some One' });
    assert.equal((await api.post('/auth/register', body('1234567', 'a1'), { ip: '10.6.0.1' })).status, 400);
    assert.equal((await api.post('/auth/register', body('12345678', 'a2'), { ip: '10.6.0.2' })).status, 200);
  });

  test('a password reset tells the admin the real minimum', async () => {
    const boss = userWithPassword('boss', PASSWORD, { admin: true });
    const target = userWithPassword('someone');
    const cookie = (await api.login('boss', PASSWORD, { ip: '10.6.0.9' })).cookie;
    const res = await api.post(`/admin/users/${target}/reset-password`, { tempPassword: 'abcde' }, { cookie });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /at least 8 characters/);
    void boss;
  });

  test('an admin-set temporary password needs 8 characters too', async () => {
    const admin = userWithPassword('boss', PASSWORD, { admin: true });
    const cookie = (await api.login('boss', PASSWORD, { ip: '10.6.0.3' })).cookie;
    const create = tempPassword => api.post('/admin/users', { username: 'newbie', fullName: 'New Bie', tempPassword }, { cookie });
    assert.equal((await create('1234567')).status, 400);
    assert.equal((await create('12345678')).status, 200);
    void admin;
  });

  test('existing players with shorter passwords can still sign in', async () => {
    userWithPassword('oldtimer', 'abcd');
    assert.equal((await api.login('oldtimer', 'abcd', { ip: '10.6.0.4' })).status, 200);
  });
});

describe('response headers', () => {
  let server;
  before(async () => { server = await new Promise(r => { const s = createApp().listen(0, () => r(s)); }); });
  after(() => new Promise(r => server.close(r)));

  test("does not advertise the framework, and sets the basic hardening headers", async () => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  });
});
