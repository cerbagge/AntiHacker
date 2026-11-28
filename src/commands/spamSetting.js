const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const guildConfigStore = require('../services/guildConfigStore');
const { MAX_TIMEOUT_MS } = require('../services/sanctionService');
const { parseDuration, humanizeDuration } = require('../utils/duration');
const { tl } = require('../services/i18n');

const ON_OFF = [{ name: 'on', value: 'on' }, { name: 'off', value: 'off' }];

module.exports = {
  data: new SlashCommandBuilder()
    // 슬래시 명령 이름은 소문자만 허용 → spamsetting
    .setName('spamsetting')
    .setDescription('Flood detection: repeated same/similar messages and mention floods. Default off.')
    .addStringOption((o) =>
      o
        .setName('setting')
        .setDescription('on = detect floods, off = do nothing')
        .setRequired(true)
        .addChoices(...ON_OFF))
    .addStringOption((o) =>
      o
        .setName('message-remove')
        .setDescription('Delete the flood messages (default on)')
        .setRequired(false)
        .addChoices(...ON_OFF))
    .addStringOption((o) =>
      o
        .setName('sanction')
        .setDescription('Sanction for the flooding user (default timeout)')
        .setRequired(false)
        .addChoices(
          { name: 'timeout', value: 'timeout' },
          { name: 'kick', value: 'kick' },
          { name: 'ban', value: 'ban' },
          { name: 'none', value: 'none' },
        ))
    .addStringOption((o) =>
      o
        .setName('time')
        .setDescription('Duration, e.g. 4h3m13s — Y M h m s. Empty: timeout 5m (mention flood 10m), ban permanent.')
        .setRequired(false))
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setDMPermission(false),

  async execute(interaction) {
    const guildId = interaction.guildId;
    const lang = guildConfigStore.getLanguage(guildId);
    const reply = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });

    // 생략한 옵션은 이전 설정을 유지한다. 단 sanction 을 바꾸면서 time 을 안 주면 기간은 기본값으로 돌아간다.
    const cur = guildConfigStore.getFlood(guildId);
    const enabled = interaction.options.getString('setting') === 'on';
    const removeOpt = interaction.options.getString('message-remove');
    const sanctionOpt = interaction.options.getString('sanction');
    const timeStr = interaction.options.getString('time');

    const remove = removeOpt ? removeOpt === 'on' : cur.remove;
    const type = sanctionOpt || cur.type;
    let durationMs = sanctionOpt ? 0 : cur.durationMs;
    if (timeStr) {
      durationMs = parseDuration(timeStr);
      if (durationMs === null) return reply(await tl(lang, 'cmd.sanctionBadTime', { time: timeStr }));
    }
    if (type !== 'timeout' && type !== 'ban') durationMs = 0; // kick·none 은 기간이 없다

    guildConfigStore.setFlood(guildId, { enabled, remove, type, durationMs });
    if (!enabled) return reply(await tl(lang, 'cmd.floodOff'));

    let sanction = type;
    if (type === 'timeout') {
      sanction = durationMs
        ? `timeout (${humanizeDuration(durationMs)})${durationMs > MAX_TIMEOUT_MS ? await tl(lang, 'cmd.sanctionRenewNote') : ''}`
        : await tl(lang, 'cmd.floodTimeoutDefault');
    } else if (type === 'ban') {
      sanction = durationMs
        ? `ban (${humanizeDuration(durationMs)}${await tl(lang, 'cmd.sanctionUnbanNote')})`
        : `ban (${await tl(lang, 'cmd.sanctionPermanent')})`;
    }
    return reply(await tl(lang, 'cmd.floodOn', { remove: remove ? 'on' : 'off', sanction }));
  },
};
