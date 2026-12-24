/**
 * 도배 가드 — 일반 채널에서 한 유저가 짧은 시간에 쏟아내는 도배를 잡는다.
 * `/spamsetting setting:on` 한 서버에서만 동작 (기본 꺼짐). 글 삭제 여부와 제재도 그 명령으로 정한다.
 *
 * 단타(문장을 짧게 끊어 빠르게 치는 채팅)는 내용이 매번 다르므로 걸리지 않는다.
 * "빨리 많이 쳤다"만으로는 판정하지 않고, 최근 WINDOW_MS 안의 글 중에서:
 *  - 도배: 지금 글과 내용이 같은/비슷한 글이 FLOOD_COUNT 개 이상이거나, FLOOD_CHANNELS 개 이상 채널에 뿌려짐
 *          → 해당 글 삭제 + 제재 (기본 5분 타임아웃)
 *  - 멘션 도배: 멘션이 든 글이 MENTION_MESSAGES 개 이상이거나, 멘션 합계가 MENTION_TOTAL 개 이상
 *          → 해당 글 삭제 + 제재 (기본 10분 타임아웃) + 로그 채널에 '멘션 도배'로 따로 공지
 * 멘션 도배가 우선한다. 메시지 관리 권한이 있는 운영진은 검사하지 않는다.
 *
 * 글 내용은 메모리에만 WINDOW_MS 동안 들고 있다가 버린다 (저장·학습 없음).
 * 판정(detect)은 부수효과 없는 순수 함수라 단위 테스트가 가능하다.
 */
const { EmbedBuilder, PermissionsBitField } = require('discord.js');
const logger = require('../utils/logger');
const guildLogger = require('./guildLogger');
const guildConfigStore = require('./guildConfigStore');
const spamSweeper = require('./spamSweeper');
const scamResponder = require('./scamResponder');
const { tl } = require('./i18n');

const WINDOW_MS = 10 * 1000; // 이 시간 안의 글만 본다
const FLOOD_COUNT = 5; // 같은/비슷한 글이 이만큼이면 도배
const FLOOD_CHANNELS = 3; // 같은/비슷한 글이 이만큼의 채널에 뿌려지면 도배
const SIMILARITY = 0.85; // 글자 바이그램 Dice — 이 이상이면 비슷한 글
const MIN_SIMILAR_LEN = 5; // 이보다 짧은 글은 완전히 같을 때만 같은 글로 본다 (짧은 글 오탐 방지)
const MENTION_MESSAGES = 4; // 멘션이 든 글이 이만큼이면 멘션 도배
const MENTION_TOTAL = 8; // 멘션 합계가 이만큼이면 멘션 도배 (한 글에 몰아 넣어도 잡힘)

// /spamsetting 에서 time 을 안 정했을 때의 타임아웃 기간
const FLOOD_TIMEOUT_MS = 5 * 60 * 1000;
const MENTION_TIMEOUT_MS = 10 * 60 * 1000;
const REASON = { flood: 'antihacker+ 도배 감지', mention: 'antihacker+ 멘션 도배 감지' };

const MENTION_RE = /<@[!&]?\d{17,20}>/g;

/** 유저별 최근 글: `${guildId}:${userId}` → { entries: [...], flagged: null | {type, key, until} } */
const recent = new Map();

/** 비교용 내용 키. 글이 없으면 첨부·스티커 구성으로 대신한다. 아무것도 없으면 null(비교 안 함). */
function contentKey(message) {
  const raw = String(message.content || '').trim().toLowerCase();
  const norm = spamSweeper.normalize(raw);
  if (norm) return norm;
  if (raw) return raw; // "??" 처럼 기호만 있는 글
  const parts = [
    ...[...(message.attachments?.values() || [])].map((a) => `a${a.size}`),
    ...[...(message.stickers?.values() || [])].map((s) => `s${s.id}`),
  ];
  return parts.length ? `\u0000${parts.sort().join(',')}` : null;
}

/** 실제로 알림이 가는 멘션 수 (답장 핑은 세지 않는다 — 글에 직접 적은 멘션만) */
function countMentions(message) {
  const inText = (String(message.content || '').match(MENTION_RE) || []).length;
  return inText + (message.mentions?.everyone ? 1 : 0);
}

function sameContent(a, b) {
  if (a === null || b === null) return false;
  if (a === b) return true;
  if (a.length < MIN_SIMILAR_LEN || b.length < MIN_SIMILAR_LEN) return false;
  return spamSweeper.similarity(a, b) >= SIMILARITY;
}

/**
 * 최근 글 목록(오래된 순, 마지막이 지금 글)으로 도배 여부를 판정한다.
 * @param {Array<{key:string|null, channelId:string, mentions:number}>} entries
 * @returns {null | {type:'flood'|'mention', matched:Array}}
 */
function detect(entries) {
  const current = entries[entries.length - 1];
  if (!current) return null;

  if (current.mentions > 0) {
    const withMentions = entries.filter((e) => e.mentions > 0);
    const total = withMentions.reduce((n, e) => n + e.mentions, 0);
    if (withMentions.length >= MENTION_MESSAGES || total >= MENTION_TOTAL) {
      return { type: 'mention', matched: withMentions };
    }
  }

  const similar = entries.filter((e) => sameContent(e.key, current.key));
  const channels = new Set(similar.map((e) => e.channelId));
  if (similar.length >= FLOOD_COUNT || channels.size >= FLOOD_CHANNELS) {
    return { type: 'flood', matched: similar };
  }
  return null;
}

/**
 * 글을 기록하고 도배인지 판정한다.
 * followUp: 방금 적발한 도배의 뒤따라 도착한 글 — 지우기만 하고 다시 제재·공지하지 않는다.
 * @returns {null | {type:'flood'|'mention', matched:Array, followUp?:boolean}}
 */
function observe(message) {
  const id = `${message.guild.id}:${message.author.id}`;
  const now = message.createdTimestamp;
  let state = recent.get(id);
  if (!state) {
    state = { entries: [], flagged: null };
    recent.set(id, state);
  }
  state.entries = state.entries.filter((e) => now - e.ts < WINDOW_MS);

  const entry = {
    message,
    ts: now,
    channelId: message.channel.id,
    key: contentKey(message),
    mentions: countMentions(message),
  };

  const f = state.flagged;
  if (f && now < f.until) {
    if (f.type === 'mention' ? entry.mentions > 0 : sameContent(entry.key, f.key)) {
      return { type: f.type, matched: [entry], followUp: true };
    }
  } else {
    state.flagged = null;
  }

  state.entries.push(entry);
  const verdict = detect(state.entries);
  if (!verdict) return null;

  state.entries = state.entries.filter((e) => !verdict.matched.includes(e));
  state.flagged = { type: verdict.type, key: entry.key, until: now + WINDOW_MS };
  return verdict;
}

// 글을 멈춘 유저의 기록을 주기적으로 비운다
setInterval(() => {
  const now = Date.now();
  for (const [id, state] of recent) {
    const last = state.entries[state.entries.length - 1];
    const alive = (last && now - last.ts < WINDOW_MS) || (state.flagged && now < state.flagged.until);
    if (!alive) recent.delete(id);
  }
}, 60 * 1000).unref();

/** 걸린 글들을 채널별로 묶어 삭제. @returns 삭제한 수 */
async function deleteMatched(matched) {
  const byChannel = new Map();
  for (const e of matched) {
    const list = byChannel.get(e.message.channel) || [];
    list.push(e.message);
    byChannel.set(e.message.channel, list);
  }
  let deleted = 0;
  for (const [channel, messages] of byChannel) deleted += await spamSweeper.deleteMessages(channel, messages);
  return deleted;
}

/**
 * 메시지를 검사해 도배면 서버 설정대로 삭제·제재·로그까지 처리한다.
 * @param {import('discord.js').Message} message 길드 메시지
 * @returns {Promise<boolean>} 글을 지웠으면 true (호출부는 이후 검사를 건너뛴다)
 */
async function check(message) {
  const cfg = guildConfigStore.getFlood(message.guild.id);
  if (!cfg.enabled) return false;
  if (message.member?.permissions?.has(PermissionsBitField.Flags.ManageMessages)) return false;

  const verdict = observe(message);
  if (!verdict) return false;

  const deleted = cfg.remove ? await deleteMatched(verdict.matched) : 0;
  if (verdict.followUp) return cfg.remove;

  const isMention = verdict.type === 'mention';
  const total = verdict.matched.length;
  const channels = [...new Set(verdict.matched.map((e) => e.channelId))];
  logger.warn(`${isMention ? '멘션 도배' : '도배'} 감지 — ${total}건${cfg.remove ? ` 중 ${deleted}건 삭제` : ' (삭제 꺼짐)'}`, {
    author: message.author.tag,
    guild: message.guild.name,
    channels,
  });

  const lang = guildConfigStore.getLanguage(message.guild.id);
  const embed = new EmbedBuilder()
    .setTitle(await tl(lang, isMention ? 'title.mentionFlood' : 'title.flood'))
    .setColor(isMention ? 0xe67e22 : 0xed4245)
    .setThumbnail(message.author.displayAvatarURL())
    .addFields(
      { name: await tl(lang, 'field.author'), value: `${message.author.tag} (<@${message.author.id}>)`, inline: true },
      { name: await tl(lang, 'field.channel'), value: channels.map((c) => `<#${c}>`).join(' '), inline: true },
    )
    .setTimestamp();
  if (cfg.remove) {
    embed.addFields({ name: await tl(lang, 'field.deleted'), value: await tl(lang, 'flood.deleted', { n: deleted, total }), inline: true });
  }
  if (isMention) {
    const mentions = verdict.matched.reduce((n, e) => n + e.mentions, 0);
    embed.addFields({ name: await tl(lang, 'field.mentions'), value: String(mentions), inline: true });
  }
  embed.addFields({
    name: await tl(lang, 'field.content'),
    value: (message.content || (await tl(lang, 'content.none'))).slice(0, 1024),
  });

  // time 미지정 타임아웃은 도배 5분 / 멘션 도배 10분. kick·ban 은 설정 그대로(ban 은 0 이면 영구).
  const defaultMs = cfg.type === 'timeout' ? (isMention ? MENTION_TIMEOUT_MS : FLOOD_TIMEOUT_MS) : 0;
  await scamResponder.addSanctionField(embed, message, lang, {
    type: cfg.type,
    durationMs: cfg.durationMs || defaultMs,
    reason: REASON[verdict.type],
  });

  await guildLogger.logToGuild(message.client, message.guild.id, { embeds: [embed] });
  return cfg.remove;
}

module.exports = {
  check,
  FLOOD_TIMEOUT_MS, MENTION_TIMEOUT_MS,
  // 단위 테스트용
  detect, observe, contentKey, countMentions,
  _reset: () => recent.clear(),
};
