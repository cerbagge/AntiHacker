// 수정(edit)으로 나중에 붙인 첨부·글도 검사하는지 확인 — 실행: node scripts/test-message-update.js
// 디스코드·AI·디스크를 건드리지 않게 서비스 함수는 모두 가짜로 바꾼다.
const assert = require('assert');
const { EventEmitter } = require('events');

// config 는 freeze 되어 있으므로 불러오기 전에 환경변수로 정한다
process.env.SCAM_IMAGE_GUARD_ENABLED = 'true';
process.env.VIRUS_SCAN_ENABLED = 'false';
process.env.INVITE_GUARD_ENABLED = 'false';
process.env.EDIT_RESCAN_INTERVAL_MS = '30';

const calls = { scan: 0, deleted: 0, observe: 0, textJudge: 0, alert: 0, honeypot: 0 };
let trapId = null; // 허니팟 채널 ID
let adImageImpl = async () => null;
let scanned = []; // 이미지 검사에 넘어간 첨부 ID
let scanImpl = async () => ({ autoDelete: true, scanned: [] });
let textImpl = async () => null;
let alertImpl = async () => {};
const stub = (mod, fns) => Object.assign(require(`../src/services/${mod}`), fns);
stub('guildConfigStore', { getSpamChannel: () => trapId, getLanguage: () => 'ko', getAdGuard: () => false });
stub('optoutStore', { isOptedOut: () => false });
stub('chatModerator', { observe: () => { calls.observe++; } });
stub('hashGuard', { checkKnown: async () => null, learnDeleted: () => {} });
stub('adTextGuard', {
  // opts 가 있으면 이미지 판정(글 판정 아님), 없으면 글 판정
  check: async (message, text, lang, opts) => {
    if (opts) return adImageImpl();
    calls.textJudge++;
    return textImpl(text);
  },
});
stub('scamImageScanner', {
  scanMessageImages: async (images) => {
    calls.scan++;
    scanned.push(...images.map((a) => a.id));
    return scanImpl();
  },
});
stub('scamResponder', {
  handleScamDelete: async () => { calls.deleted++; },
  handleHoneypot: async () => { calls.honeypot++; },
});
stub('responseHandler', { handleResponse: async () => { calls.alert++; return alertImpl(); } });

const client = new EventEmitter();
require('../src/events/messageCreate')(client);

const img = (id) => ({ id, url: `https://cdn.example/${id}.png`, name: `${id}.png`, contentType: 'image/png' });
const image = img('a1');
let nextId = 0;
function msg({ id, content = '', attachments = [], editedTimestamp = null, partial = false, fetch } = {}) {
  return {
    id: id || `m${++nextId}`,
    partial,
    content,
    editedTimestamp,
    fetch,
    attachments: new Map(attachments.map((a) => [a.id, a])),
    author: { bot: false, id: 'u1', tag: 'user' },
    guild: { id: 'g1', name: 'guild' },
    channel: { id: 'c1' },
  };
}
const reset = () => {
  Object.keys(calls).forEach((k) => { calls[k] = 0; });
  scanned = [];
  scanImpl = async () => ({ autoDelete: true, scanned: [] });
  textImpl = async () => null;
  alertImpl = async () => {};
  adImageImpl = async () => null;
  trapId = null;
};
const emit = (event, ...args) => Promise.all(client.listeners(event).map((fn) => fn(...args)));
const expect = (want, label) => {
  for (const [k, v] of Object.entries(want)) assert.strictEqual(calls[k], v, `${label} — ${k}`);
};
const suspicious = (dangerPercent) => async () => ({ trigger: { dangerPercent, reason: 'ad' } });
const clean = async () => ({ autoDelete: false, scanned: [] });

const tests = {
  '새 메시지의 이미지는 검사한다 (기존 동작)': async () => {
    await emit('messageCreate', msg({ attachments: [image] }));
    expect({ scan: 1, deleted: 1, observe: 1 }, '새 메시지');
  },
  '"." 으로 올린 뒤 수정으로 이미지를 붙이면 검사·삭제한다 (이번 우회 수법)': async () => {
    await emit('messageUpdate', msg({ id: 'x', content: '.' }), msg({ id: 'x', attachments: [image], editedTimestamp: 1 }));
    expect({ scan: 1, deleted: 1, observe: 0 }, '수정으로 붙인 이미지');
  },
  '글·첨부가 그대로인 갱신(링크 미리보기 등)은 다시 검사하지 않는다': async () => {
    await emit('messageUpdate', msg({ id: 'x', attachments: [image] }), msg({ id: 'x', attachments: [image] }));
    expect({ scan: 0, deleted: 0, textJudge: 0 }, '내용 그대로');
  },
  '캐시에 없던(partial) 옛 메시지가 수정되면 전부 검사한다': async () => {
    await emit('messageUpdate', msg({ id: 'x', partial: true }), msg({ id: 'x', attachments: [image], editedTimestamp: 1 }));
    expect({ scan: 1, deleted: 1 }, '캐시에 없던 메시지');
  },
  '캐시에 없던 메시지인데 수정된 적이 없으면(미리보기 갱신) 건너뛴다': async () => {
    await emit('messageUpdate', msg({ id: 'x', partial: true }), msg({ id: 'x', attachments: [image] }));
    expect({ scan: 0, deleted: 0 }, '수정 아닌 갱신');
  },
  '글만 고치면 이미 검사한 이미지는 다시 검사하지 않고 글만 본다': async () => {
    await emit('messageUpdate', msg({ id: 'x', content: 'a', attachments: [image] }),
      msg({ id: 'x', content: 'b', attachments: [image], editedTimestamp: 1 }));
    expect({ scan: 0, textJudge: 1 }, '글만 수정');
  },
  '이미지를 더 붙이면 새로 붙은 이미지만 검사하고 그대로인 글은 다시 판정하지 않는다': async () => {
    scanImpl = clean;
    await emit('messageUpdate', msg({ id: 'x', content: 'a', attachments: [image] }),
      msg({ id: 'x', content: 'a', attachments: [image, img('a2')], editedTimestamp: 1 }));
    expect({ scan: 1, textJudge: 0 }, '첨부 추가');
    assert.deepStrictEqual(scanned, ['a2'], '새 첨부만 검사');
  },
  '첨부를 지우기만 한 수정은 검사하지 않는다': async () => {
    await emit('messageUpdate', msg({ id: 'x', attachments: [image, img('a2')] }),
      msg({ id: 'x', attachments: [image], editedTimestamp: 1 }));
    expect({ scan: 0, deleted: 0 }, '첨부 삭제');
  },
  '검사 중인 메시지가 삭제 처리되면 겹쳐 온 수정은 다시 처리하지 않는다 (알림·제재 중복 방지)': async () => {
    let release;
    scanImpl = () => new Promise((r) => { release = () => r({ autoDelete: true, scanned: [] }); });
    const created = emit('messageCreate', msg({ id: 'x', content: 'a', attachments: [image] }));
    await new Promise((r) => setImmediate(r)); // 생성 쪽 검사가 이미지 검사에서 멈춰 있다
    const updated = emit('messageUpdate', msg({ id: 'x', content: 'a', attachments: [image] }),
      msg({ id: 'x', content: 'b', attachments: [image, img('a2')], editedTimestamp: 1 }));
    release();
    await Promise.all([created, updated]);
    expect({ scan: 1, deleted: 1 }, '겹친 검사');
  },
  '검사 중에 수정이 여러 번 와도 끝난 뒤 한 번만, 바뀐 것을 합쳐서 다시 검사한다': async () => {
    let release;
    scanImpl = () => new Promise((r) => { release = () => r({ autoDelete: false, scanned: [] }); });
    const m = msg({ id: 'x', content: 'a', attachments: [image] });
    const created = emit('messageCreate', m);
    await new Promise((r) => setImmediate(r));
    scanImpl = clean;
    // discord.js 처럼 같은 메시지 객체가 제자리에서 갱신된다
    const old1 = msg({ id: 'x', content: 'a', attachments: [image] });
    m.attachments.set('a2', img('a2')); m.editedTimestamp = 1;
    const u1 = emit('messageUpdate', old1, m);
    const old2 = msg({ id: 'x', content: 'a', attachments: [image, img('a2')] });
    m.attachments.set('a3', img('a3')); m.editedTimestamp = 2;
    const u2 = emit('messageUpdate', old2, m);
    release();
    await Promise.all([created, u1, u2]);
    expect({ scan: 2 }, '합쳐서 한 번');
    assert.deepStrictEqual(scanned, ['a1', 'a2', 'a3'], '생성 때 a1, 재검사 때 a2·a3');
  },
  '검사 중에 온 수정이 다른 메시지 객체여도(캐시에서 밀려난 경우) 그 최신 객체로 다시 검사한다': async () => {
    let release;
    scanImpl = () => new Promise((r) => { release = () => r({ autoDelete: false, scanned: [] }); });
    const created = emit('messageCreate', msg({ id: 'x', attachments: [image] })); // 이 객체는 갱신되지 않는다
    await new Promise((r) => setImmediate(r));
    scanImpl = clean;
    const updated = emit('messageUpdate', msg({ id: 'x', attachments: [image] }),
      msg({ id: 'x', attachments: [image, img('a2')], editedTimestamp: 1 }));
    release();
    await Promise.all([created, updated]);
    assert.deepStrictEqual(scanned, ['a1', 'a2'], '낡은 객체가 아니라 최신 객체의 새 첨부를 검사');
  },
  '의심 알림은 수정할 때마다 다시 올리지 않고, 위험도가 높아졌을 때만 다시 올린다': async () => {
    textImpl = suspicious(70);
    await emit('messageCreate', msg({ id: 'dup', content: 'ad 1' }));
    await emit('messageUpdate', msg({ id: 'dup', content: 'ad 1' }), msg({ id: 'dup', content: 'ad 2', editedTimestamp: 1 }));
    expect({ textJudge: 2, alert: 1 }, '같은 위험도');
    textImpl = suspicious(80);
    await emit('messageUpdate', msg({ id: 'dup', content: 'ad 2' }), msg({ id: 'dup', content: 'ad 3', editedTimestamp: 2 }));
    expect({ alert: 2 }, '더 높은 위험도');
  },
  '글 광고 의심을 이미 알렸어도 수정으로 붙인 새 이미지의 의심은 위험도가 낮아도 알린다': async () => {
    textImpl = suspicious(70);
    await emit('messageCreate', msg({ id: 'img', content: 'ad' }));
    expect({ alert: 1 }, '글 광고 의심');
    scanImpl = async () => ({ autoDelete: false, suspicious: true, trigger: { dangerPercent: 45, reason: 'scam' }, scanned: [] });
    await emit('messageUpdate', msg({ id: 'img', content: 'ad' }), msg({ id: 'img', content: 'ad', attachments: [image], editedTimestamp: 1 }));
    expect({ scan: 1, alert: 2 }, '새 이미지 의심');
  },
  '글 광고 의심을 이미 알렸어도 같은 수정에서 새 이미지가 광고 의심이면 알린다': async () => {
    textImpl = suspicious(70);
    await emit('messageCreate', msg({ id: 'adimg', content: 'ad 1' }));
    scanImpl = clean;
    adImageImpl = suspicious(50);
    await emit('messageUpdate', msg({ id: 'adimg', content: 'ad 1' }),
      msg({ id: 'adimg', content: 'ad 2', attachments: [image], editedTimestamp: 1 }));
    expect({ alert: 2 }, '글 + 이미지 광고 의심');
  },
  '허니팟 채널은 새 글만 함정으로 본다 — 원래 있던 글을 수정해도 삭제·제재하지 않는다': async () => {
    trapId = 'c1';
    await emit('messageCreate', msg({ content: 'spam' }));
    expect({ honeypot: 1 }, '새 글');
    await emit('messageUpdate', msg({ id: 'notice', partial: true }), msg({ id: 'notice', content: '안내문 수정', editedTimestamp: 1 }));
    expect({ honeypot: 1, textJudge: 1 }, '수정된 글은 일반 검사만');
  },
  '글을 계속 고쳐도 재검사는 간격에 한 번 — 사이에 온 수정은 합치고 마지막 글은 반드시 검사한다': async () => {
    const seen = [];
    textImpl = async (text) => { seen.push(text); return null; };
    const edit = (from, to, at) => emit('messageUpdate', msg({ id: 'rate', content: from }), msg({ id: 'rate', content: to, editedTimestamp: at }));
    const all = [edit('a', 'b', 1)];
    await new Promise((r) => setImmediate(r)); // 첫 재검사가 끝나고 쉬는 중
    all.push(edit('b', 'c', 2), edit('c', 'd', 3), edit('d', 'e', 4));
    await Promise.all(all);
    assert.deepStrictEqual(seen, ['b', 'e'], '4번 고쳤지만 판정은 2번, 마지막 글 포함');
  },
  '새 메시지가 partial 이면 받아 와서 검사하고, 그새 지워졌으면 조용히 건너뛴다': async () => {
    const full = msg({ id: 'x', attachments: [image], editedTimestamp: 1 });
    await emit('messageUpdate', msg({ id: 'x', partial: true }), msg({ id: 'x', partial: true, fetch: async () => full }));
    expect({ scan: 1, deleted: 1 }, 'fetch 성공');
    reset();
    await emit('messageUpdate', msg({ id: 'y', partial: true }),
      msg({ id: 'y', partial: true, fetch: async () => { throw new Error('Unknown Message'); } }));
    expect({ scan: 0, deleted: 0 }, 'fetch 실패');
  },
  '알림 전송이 실패하면 알린 것으로 치지 않아 다음 수정에서 다시 알린다': async () => {
    textImpl = suspicious(70);
    alertImpl = async () => { throw new Error('send failed'); };
    // 알림 기록은 메시지 ID 별로 남으므로 다른 테스트와 겹치지 않는 ID 를 쓴다
    await emit('messageCreate', msg({ id: 'fail', content: 'ad 1' }));
    alertImpl = async () => {};
    await emit('messageUpdate', msg({ id: 'fail', content: 'ad 1' }), msg({ id: 'fail', content: 'ad 2', editedTimestamp: 1 }));
    expect({ alert: 2 }, '실패 뒤 재알림');
  },
};

(async () => {
  for (const [name, fn] of Object.entries(tests)) {
    reset();
    await fn();
    console.log('PASS', name);
  }
  console.log(`OK — ${Object.keys(tests).length}개 통과`);
  process.exit(0); // 서비스 모듈의 파일 감시·타이머가 남아 있어 직접 끝낸다
})().catch((e) => {
  console.error('FAIL —', e.message);
  process.exit(1);
});
