const test = require('node:test');
const assert = require('node:assert');
const guildLogger = require('../src/services/guildLogger');
const guildConfigStore = require('../src/services/guildConfigStore');
const floodGuard = require('../src/services/floodGuard');

const U1 = '<@111111111111111111>';
const U2 = '<@222222222222222222>';
let seq = 0;

/** 가짜 길드 + 메시지 공장. deleted/timeouts 로 집행 결과를 본다. */
function world({ staff = false } = {}) {
  const w = { deleted: [], timeouts: [], kicks: 0, bans: 0 };
  const member = {
    id: 'u1',
    permissions: { has: () => staff },
    moderatable: true,
    kickable: true,
    bannable: true,
    timeout: async (ms, reason) => { w.timeouts.push({ ms, reason }); },
    kick: async () => { w.kicks++; },
    ban: async () => { w.bans++; },
  };
  const guild = { id: 'g1', name: 'G', members: { fetch: async () => member } };
  const channels = {};
  const channel = (id) => (channels[id] ||= {
    id,
    bulkDelete: async (msgs) => { for (const m of msgs) w.deleted.push(m.id); return { size: msgs.length }; },
  });
  w.msg = (content, ts, { ch = 'c1', user = 'u1', everyone = false, attachments = [] } = {}) => {
    const m = {
      id: `m${++seq}`,
      content,
      createdTimestamp: ts,
      guild,
      channel: channel(ch),
      author: { id: user, tag: user, displayAvatarURL: () => 'https://example.com/a.png' },
      member,
      mentions: { everyone },
      attachments: new Map(attachments.map((size, i) => [String(i), { size }])),
      stickers: new Map(),
      client: {},
      delete: async () => { w.deleted.push(m.id); },
    };
    return m;
  };
  return w;
}

/** 글들을 차례로 check 에 넣고 처리 여부 목록을 돌려준다 */
async function feed(w, list) {
  const out = [];
  for (const m of list) out.push(await floodGuard.check(m));
  return out;
}

/** 이 서버의 /spamsetting 설정 (테스트용 — 파일에 쓰지 않는다) */
let flood;
const realGetFlood = guildConfigStore.getFlood;

test.beforeEach(() => {
  floodGuard._reset();
  flood = { enabled: true, remove: true, type: 'timeout', durationMs: 0 };
  guildConfigStore.getFlood = () => flood;
  guildLogger.logToGuild = async (_client, _guildId, payload) => { test.logs.push(payload.embeds[0].data); };
  test.logs = [];
});

const T0 = Date.now(); // 삭제는 14일 이내 글만 bulkDelete 하므로 현재 시각 기준

test('단타: 서로 다른 짧은 글을 빠르게 쳐도 도배가 아니다', async () => {
  const w = world();
  const lines = ['아니', '근데 그게', '진짜임?', 'ㅋㅋㅋㅋ', '와 미쳤다', '나도 봄', '어제 그거', 'ㄹㅇ', '대박', '헐'];
  const res = await feed(w, lines.map((s, i) => w.msg(s, T0 + i * 500)));
  assert.ok(res.every((r) => r === false));
  assert.strictEqual(w.deleted.length, 0);
  assert.strictEqual(w.timeouts.length, 0);
});

test('도배: 같은 글 5번 → 5건 삭제 + 5분 타임아웃 + 도배 로그', async () => {
  const w = world();
  const res = await feed(w, [0, 1, 2, 3, 4].map((i) => w.msg('무료 나눔 받아가세요', T0 + i * 1000)));
  assert.deepStrictEqual(res, [false, false, false, false, true]);
  assert.strictEqual(w.deleted.length, 5);
  assert.deepStrictEqual(w.timeouts.map((t) => t.ms), [5 * 60 * 1000]);
  assert.strictEqual(test.logs.length, 1);
  assert.strictEqual(test.logs[0].title, 'Message flood detected');
});

test('도배: 조금씩 바꾼 비슷한 글도 잡는다', async () => {
  const w = world();
  const res = await feed(w, [1, 2, 3, 4, 5].map((i) => w.msg(`지금 바로 들어오세요 선착순 이벤트 진행중 ${i}`, T0 + i * 1000)));
  assert.strictEqual(res[4], true);
  assert.strictEqual(w.deleted.length, 5);
});

test('도배: 같은 글을 3개 채널에 뿌리면 3건만으로도 잡는다', async () => {
  const w = world();
  const res = await feed(w, ['c1', 'c2', 'c3'].map((ch, i) => w.msg('이 서버 놀러오세요 여기 재밌음', T0 + i * 1000, { ch })));
  assert.deepStrictEqual(res, [false, false, true]);
  assert.strictEqual(w.deleted.length, 3);
  assert.deepStrictEqual(w.timeouts.map((t) => t.ms), [5 * 60 * 1000]);
});

test('같은 글이라도 10초 넘게 띄엄띄엄 쓰면 도배가 아니다', async () => {
  const w = world();
  const res = await feed(w, [0, 1, 2, 3, 4, 5].map((i) => w.msg('안녕하세요 반갑습니다', T0 + i * 4000)));
  assert.ok(res.every((r) => r === false));
});

test('같은 이미지(글 없음) 5번도 도배', async () => {
  const w = world();
  const res = await feed(w, [0, 1, 2, 3, 4].map((i) => w.msg('', T0 + i * 1000, { attachments: [12345] })));
  assert.strictEqual(res[4], true);
});

test('멘션 도배: 멘션 글 4번 → 삭제 + 10분 타임아웃 + 멘션 도배 로그', async () => {
  const w = world();
  const res = await feed(w, ['야', '대답해', '어디야', '?'].map((s, i) => w.msg(`${U1} ${s}`, T0 + i * 1000)));
  assert.deepStrictEqual(res, [false, false, false, true]);
  assert.strictEqual(w.deleted.length, 4);
  assert.deepStrictEqual(w.timeouts.map((t) => t.ms), [10 * 60 * 1000]);
  assert.strictEqual(test.logs.length, 1);
  assert.strictEqual(test.logs[0].title, 'Mention flood detected');
});

test('멘션 도배: 한 글에 멘션 8개', async () => {
  const w = world();
  const res = await feed(w, [w.msg(`${U1} ${U2} `.repeat(4), T0)]);
  assert.deepStrictEqual(res, [true]);
  assert.deepStrictEqual(w.timeouts.map((t) => t.ms), [10 * 60 * 1000]);
});

test('멘션 도배가 일반 도배보다 우선한다 (같은 멘션 글 5번 → 4번째에 멘션 도배)', async () => {
  const w = world();
  const res = await feed(w, [0, 1, 2, 3].map((i) => w.msg(`${U1} 나와라`, T0 + i * 1000)));
  assert.strictEqual(res[3], true);
  assert.strictEqual(test.logs[0].title, 'Mention flood detected');
});

test('평범한 멘션은 통과: 친구 몇 명 부르기, 멘션 섞인 대화', async () => {
  const w = world();
  const res = await feed(w, [
    w.msg(`${U1} ${U2} 겜하자`, T0),
    w.msg('지금 들어와', T0 + 1000),
    w.msg(`${U1} 너도`, T0 + 2000),
    w.msg('ㄱㄱ', T0 + 3000),
  ]);
  assert.ok(res.every((r) => r === false));
  assert.strictEqual(w.timeouts.length, 0);
});

test('적발 직후 뒤따라 온 같은 글은 지우기만 하고 다시 제재·공지하지 않는다', async () => {
  const w = world();
  const res = await feed(w, [0, 1, 2, 3, 4, 5, 6].map((i) => w.msg('무료 나눔 받아가세요', T0 + i * 300)));
  assert.deepStrictEqual(res.slice(4), [true, true, true]);
  assert.strictEqual(w.deleted.length, 7);
  assert.strictEqual(w.timeouts.length, 1);
  assert.strictEqual(test.logs.length, 1);
});

test('운영진(메시지 관리 권한)은 검사하지 않는다', async () => {
  const w = world({ staff: true });
  const res = await feed(w, [0, 1, 2, 3, 4, 5].map((i) => w.msg('공지 확인해 주세요 여러분', T0 + i * 500)));
  assert.ok(res.every((r) => r === false));
});

test('유저별로 따로 센다: 여러 사람이 같은 말을 해도 도배가 아니다', async () => {
  const w = world();
  const res = await feed(w, [0, 1, 2, 3, 4, 5].map((i) => w.msg('ㅋㅋㅋㅋㅋㅋ', T0 + i * 300, { user: `u${i}` })));
  assert.ok(res.every((r) => r === false));
});

test('기본은 꺼짐: /spamsetting 을 안 한 서버는 도배도 그대로 둔다', async () => {
  guildConfigStore.getFlood = realGetFlood;
  assert.strictEqual(realGetFlood('g1').enabled, false);
  const w = world();
  const res = await feed(w, [0, 1, 2, 3, 4, 5].map((i) => w.msg('무료 나눔 받아가세요', T0 + i * 300)));
  assert.ok(res.every((r) => r === false));
  assert.strictEqual(w.deleted.length + w.timeouts.length + test.logs.length, 0);
});

test('message-remove off: 지우지 않고 제재·로그만', async () => {
  flood.remove = false;
  const w = world();
  const res = await feed(w, [0, 1, 2, 3, 4, 5].map((i) => w.msg('무료 나눔 받아가세요', T0 + i * 300)));
  assert.ok(res.every((r) => r === false)); // 안 지웠으니 이후 검사도 그대로 진행
  assert.strictEqual(w.deleted.length, 0);
  assert.strictEqual(w.timeouts.length, 1);
  assert.strictEqual(test.logs.length, 1);
  assert.ok(!test.logs[0].fields.some((f) => f.name === 'Deleted'));
});

test('sanction + time: 지정한 기간이 도배·멘션 도배 모두에 적용된다', async () => {
  flood.durationMs = 60 * 60 * 1000;
  const w = world();
  await feed(w, [0, 1, 2, 3, 4].map((i) => w.msg('무료 나눔 받아가세요', T0 + i * 300)));
  await feed(w, [0, 1, 2, 3].map((i) => w.msg(`${U1} 나와 ${i}`, T0 + 20000 + i * 300)));
  assert.deepStrictEqual(w.timeouts.map((t) => t.ms), [60 * 60 * 1000, 60 * 60 * 1000]);
});

test('sanction kick / ban / none', async () => {
  for (const [type, expect] of [['kick', [1, 0]], ['ban', [0, 1]], ['none', [0, 0]]]) {
    floodGuard._reset();
    flood.type = type;
    const w = world();
    await feed(w, [0, 1, 2, 3, 4].map((i) => w.msg('무료 나눔 받아가세요', T0 + i * 300)));
    assert.deepStrictEqual([w.kicks, w.bans], expect, type);
    assert.strictEqual(w.timeouts.length, 0);
    assert.strictEqual(w.deleted.length, 5);
  }
});
