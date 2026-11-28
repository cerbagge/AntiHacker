const test = require('node:test');
const assert = require('node:assert');
const guildConfigStore = require('../src/services/guildConfigStore');
const commands = require('../src/commands');
const spamSetting = require('../src/commands/spamSetting');

let stored;
let saved;
test.beforeEach(() => {
  stored = { enabled: false, remove: true, type: 'timeout', durationMs: 0 };
  saved = null;
  guildConfigStore.getFlood = () => stored;
  guildConfigStore.setFlood = (_g, v) => { saved = v; stored = v; };
});

async function run(opts) {
  let content;
  await spamSetting.execute({
    guildId: 'g1',
    options: { getString: (name) => opts[name] ?? null },
    reply: async (r) => { content = r.content; },
  });
  return content;
}

test('명령 등록: /spamhoneypot, /spamsetting 이 있고 /spamchannel 은 없다', () => {
  const names = commands.map((c) => c.data.name);
  assert.ok(names.includes('spamhoneypot'));
  assert.ok(names.includes('spamsetting'));
  assert.ok(!names.includes('spamchannel'));
  const json = spamSetting.data.toJSON();
  assert.deepStrictEqual(json.options.map((o) => [o.name, o.required]), [
    ['setting', true], ['message-remove', false], ['sanction', false], ['time', false],
  ]);
  assert.deepStrictEqual(json.options[2].choices.map((c) => c.value), ['timeout', 'kick', 'ban', 'none']);
});

test('setting:on 만 주면 기본값(삭제 on, timeout 기본 기간)', async () => {
  const content = await run({ setting: 'on' });
  assert.deepStrictEqual(saved, { enabled: true, remove: true, type: 'timeout', durationMs: 0 });
  assert.match(content, /timeout \(flood 5m, mention flood 10m\)/);
});

test('전체 옵션: message-remove off + ban + time', async () => {
  const content = await run({ setting: 'on', 'message-remove': 'off', sanction: 'ban', time: '1h30m' });
  assert.deepStrictEqual(saved, { enabled: true, remove: false, type: 'ban', durationMs: 90 * 60 * 1000 });
  assert.match(content, /removal: \*\*off\*\*/);
  assert.match(content, /ban \(1h30m/);
});

test('생략한 옵션은 이전 설정 유지, sanction 만 바꾸면 기간은 기본으로', async () => {
  await run({ setting: 'on', 'message-remove': 'off', sanction: 'timeout', time: '1h' });
  await run({ setting: 'on' });
  assert.deepStrictEqual(saved, { enabled: true, remove: false, type: 'timeout', durationMs: 60 * 60 * 1000 });
  await run({ setting: 'on', sanction: 'ban' });
  assert.deepStrictEqual(saved, { enabled: true, remove: false, type: 'ban', durationMs: 0 });
});

test('kick 은 time 을 줘도 기간을 저장하지 않는다', async () => {
  await run({ setting: 'on', sanction: 'kick', time: '1h' });
  assert.deepStrictEqual(saved, { enabled: true, remove: true, type: 'kick', durationMs: 0 });
});

test('time 형식이 틀리면 저장하지 않고 안내', async () => {
  const content = await run({ setting: 'on', time: '5분' });
  assert.strictEqual(saved, null);
  assert.match(content, /Could not read the time/);
});

test('setting:off', async () => {
  const content = await run({ setting: 'off' });
  assert.strictEqual(saved.enabled, false);
  assert.match(content, /off/);
});
