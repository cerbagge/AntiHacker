// 수정(edit)으로 나중에 붙인 첨부·글도 검사하는지 확인 — 실행: node scripts/test-message-update.js
// 디스코드·AI·디스크를 건드리지 않게 서비스 함수는 모두 가짜로 바꾼다.
const assert = require('assert');
const { EventEmitter } = require('events');

// config 는 freeze 되어 있으므로 불러오기 전에 환경변수로 정한다
process.env.SCAM_IMAGE_GUARD_ENABLED = 'true';
process.env.VIRUS_SCAN_ENABLED = 'false';
process.env.INVITE_GUARD_ENABLED = 'false';

const calls = { scan: 0, deleted: 0, observe: 0 };
const stub = (mod, fns) => Object.assign(require(`../src/services/${mod}`), fns);
stub('guildConfigStore', { getSpamChannel: () => null, getLanguage: () => 'ko', getAdGuard: () => false });
stub('optoutStore', { isOptedOut: () => false });
stub('chatModerator', { observe: () => { calls.observe++; } });
stub('hashGuard', { checkKnown: async () => null, learnDeleted: () => {} });
stub('adTextGuard', { check: async () => null });
stub('scamImageScanner', {
  scanMessageImages: async () => { calls.scan++; return { autoDelete: true, scanned: [] }; },
});
stub('scamResponder', { handleScamDelete: async () => { calls.deleted++; } });

const client = new EventEmitter();
require('../src/events/messageCreate')(client);

const image = { id: 'a1', url: 'https://cdn.example/a.png', name: 'a.png', contentType: 'image/png' };
function msg({ content = '', attachments = [], editedTimestamp = null, partial = false } = {}) {
  return {
    partial,
    content,
    editedTimestamp,
    attachments: new Map(attachments.map((a) => [a.id, a])),
    author: { bot: false, id: 'u1', tag: 'user' },
    guild: { id: 'g1', name: 'guild' },
    channel: { id: 'c1' },
  };
}
const reset = () => Object.keys(calls).forEach((k) => { calls[k] = 0; });
const emit = async (event, ...args) => {
  await Promise.all(client.listeners(event).map((fn) => fn(...args)));
};

(async () => {
  // 1) 새 메시지의 이미지는 검사한다 (기존 동작)
  await emit('messageCreate', msg({ attachments: [image] }));
  assert.deepStrictEqual(calls, { scan: 1, deleted: 1, observe: 1 }, '새 메시지 검사');

  // 2) "." 으로 올린 뒤 수정으로 이미지를 붙이면 검사·삭제한다 (이번 우회 수법)
  reset();
  await emit('messageUpdate', msg({ content: '.' }), msg({ attachments: [image], editedTimestamp: 1 }));
  assert.deepStrictEqual(calls, { scan: 1, deleted: 1, observe: 0 }, '수정으로 붙인 이미지 검사');

  // 3) 글·첨부가 그대로인 갱신(링크 미리보기 등)은 다시 검사하지 않는다
  reset();
  await emit('messageUpdate', msg({ attachments: [image] }), msg({ attachments: [image] }));
  assert.deepStrictEqual(calls, { scan: 0, deleted: 0, observe: 0 }, '내용 그대로면 건너뜀');

  // 4) 캐시에 없던(partial) 옛 메시지가 수정되면 검사한다
  reset();
  await emit('messageUpdate', msg({ partial: true }), msg({ attachments: [image], editedTimestamp: 1 }));
  assert.deepStrictEqual(calls, { scan: 1, deleted: 1, observe: 0 }, '캐시에 없던 메시지의 수정 검사');

  // 5) 캐시에 없던 메시지인데 수정된 적이 없으면(미리보기 갱신) 건너뛴다
  reset();
  await emit('messageUpdate', msg({ partial: true }), msg({ attachments: [image] }));
  assert.deepStrictEqual(calls, { scan: 0, deleted: 0, observe: 0 }, '수정 아닌 갱신은 건너뜀');

  console.log('OK — 5개 통과');
  process.exit(0); // 서비스 모듈의 파일 감시·타이머가 남아 있어 직접 끝낸다
})().catch((e) => {
  console.error('FAIL —', e.message);
  process.exit(1);
});
