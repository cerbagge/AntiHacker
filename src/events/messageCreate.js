const config = require('../config');
const linkScanner = require('../services/linkScanner');
const fileScanner = require('../services/fileScanner');
const optoutStore = require('../services/optoutStore');
const { handleResponse } = require('../services/responseHandler');
const scamImageScanner = require('../services/scamImageScanner');
const scamResponder = require('../services/scamResponder');
const inviteScanner = require('../services/inviteScanner');
const virusScanner = require('../services/virusScanner');
const guildConfigStore = require('../services/guildConfigStore');
const imageQueue = require('../services/imageQueue');
const chatModerator = require('../services/chatModerator');
const adTextGuard = require('../services/adTextGuard');
const hashGuard = require('../services/hashGuard');
const floodGuard = require('../services/floodGuard');
const logger = require('../utils/logger');

// antihacker+는 완전 로컬: 모든 위협은 S(스팸/사기) 카테고리로 본다 (Gemini 미사용)
const SCAM_BREAKDOWN = { A: 0, V: 0, H: 0, P: 0, S: 100 };

/** 일반 첨부파일 + 전달(forward) 메시지의 첨부파일·원문을 합침 */
function collect(message) {
  const attachments = [...message.attachments.values()];
  let content = message.content || '';
  if (message.messageSnapshots?.size > 0) {
    for (const snapshot of message.messageSnapshots.values()) {
      if (snapshot.attachments?.size > 0) attachments.push(...snapshot.attachments.values());
      if (snapshot.content) content += '\n' + snapshot.content;
    }
  }
  return { attachments, content };
}

/**
 * 수정 이벤트에서 다시 검사할 범위. 글·첨부가 그대로면(링크 미리보기 갱신 등) null.
 * 이미 검사한 첨부는 다시 보지 않는다 — 수정을 반복해 검사 대기열·AI 비용을 쓰게 하는 것을 막는다.
 * 캐시에 없던 메시지(partial)는 이전 내용을 모르므로, 수정된 적이 있으면 전부 검사한다.
 */
function editScope(oldMessage, newMessage) {
  if (oldMessage.partial) {
    return newMessage.editedTimestamp ? { all: true, newIds: new Set(), textChanged: true } : null;
  }
  const newIds = new Set([...newMessage.attachments.keys()].filter((id) => !oldMessage.attachments.has(id)));
  const textChanged = oldMessage.content !== newMessage.content;
  return newIds.size > 0 || textChanged ? { all: false, newIds, textChanged } : null;
}

/** 검사 중에 수정이 또 오면 범위를 합쳐 한 번만 다시 검사한다 */
function mergeScope(a, b) {
  if (!a) return b;
  return { all: a.all || b.all, newIds: new Set([...a.newIds, ...b.newIds]), textChanged: a.textChanged || b.textChanged };
}

const ALERTED_MAX = 5000;

module.exports = (client) => {
  const alertedAdText = new Map(); // messageId -> 글 광고 의심으로 알린 위험도 (수정 재검사의 중복 알림 방지)

  // edit: 수정된 메시지를 다시 검사할 때의 범위(editScope). 새 메시지는 null.
  // 메시지를 삭제 처리했으면 true 를 돌려준다 (대기 중인 재검사를 돌리지 않게).
  const handleMessage = async (message, edit = null) => {
    if (!message.author || message.author.bot) return;

    // ── 허니팟(스팸 함정) 채널 ──
    // `/spamhoneypot` 로 지정한 채널에 올라온 메시지는 도배 매크로/스팸봇으로 보고 즉시 처리.
    // 일반 유저는 이 채널에 글을 쓰지 않으므로(안내), 글이 올라오면 스팸일 확률이 매우 높다.
    if (message.guild) {
      const trapId = guildConfigStore.getSpamChannel(message.guild.id);
      // 수정된 글은 함정에 걸린 것으로 보지 않는다 — 이 채널에 원래 있던 글(안내문 등)을 고쳤다고
      // 삭제·제재하면 안 된다. 수정본은 아래 일반 검사를 받는다.
      if (!edit && trapId && message.channel.id === trapId) {
        // 삭제 전에 학습(첨부 다운로드)을 먼저 시작 — 삭제된 메시지의 첨부는 곧 내려간다
        const { attachments, content } = collect(message);
        hashGuard.learnDeleted(content, attachments);
        await scamResponder.handleHoneypot(message);
        return true;
      }
    }

    // ── 도배 가드 (/spamsetting 으로 켠 서버만) ──
    // 같은/비슷한 글 반복·멘션 쏟아내기 → 삭제 + 제재. 글을 저장·학습하지 않으므로 학습거부 유저도 검사한다.
    if (message.guild) {
      try {
        if (await floodGuard.check(message)) return;
      } catch (e) {
        logger.warn('도배 가드 오류', { error: e.message, guild: message.guild.name });
      }
    }

    // 학습거부 유저는 수집하지 않음
    if (optoutStore.isOptedOut(message.author.id)) return;

    // ── 채팅 모더레이터 (실험 기능, experimentalGuilds.json 서버만) ──
    // 최근 6줄 흐름을 Claude 가 판정 → 유해하면 삭제 + 10분 타임아웃. 대기열로 따로 돌아서 아래 검사를 막지 않는다.
    // 수정된 글은 새 줄이 아니므로 대화 흐름에 넣지 않는다
    if (!edit) chatModerator.observe(message);

    try {
      const collected = collect(message);
      const allContent = collected.content; // 이미지 판정의 맥락으로는 언제나 전체 글을 쓴다
      // 수정 재검사: 새로 붙은 첨부만, 글 검사는 글이 바뀌었을 때만
      const allAttachments = edit && !edit.all
        ? collected.attachments.filter((a) => edit.newIds.has(a.id))
        : collected.attachments;
      const text = edit && !edit.textChanged ? '' : allContent;

      const hasAttachments = allAttachments.length > 0;
      const hasUrls = linkScanner.extractUrls(text).length > 0;
      const hasText = text.trim().length > 0;
      if (!hasAttachments && !hasUrls && !hasText) return;

      // 이 서버의 로그 언어 (기본 en) — 감지 사유를 해당 언어로 생성
      const lang = guildConfigStore.getLanguage(message.guild?.id);

      // ── 해시 즉시삭제 ──
      // 전에 삭제 처리한 글/이미지와 똑같으면 대기열·바이러스 검사·OCR/AI 없이 바로 삭제.
      if (message.guild) {
        const known = await hashGuard.checkKnown(allContent, allAttachments, lang);
        if (known) {
          hashGuard.learnDeleted(allContent, allAttachments); // 같이 온 다른 글/이미지도 학습
          await scamResponder.handleScamDelete(message, known);
          return true;
        }
      }

      // ── [안정장치] 이미지 처리 동시성 상한 + 대기열 ──
      // 다운로드 전에 슬롯을 잡아, 대기 메시지는 버퍼를 안 들게 한다(메모리=동시처리 수로 고정).
      // 대기열까지 가득 차면 과부하로 보고 검사를 건너뛴다(fail-open).
      let scamSuspicious = null;
      let adSuspicious = null; // 광고성 글 가드(이미지·글)의 알림 대상 판정
      let adFromText = false; // 글 판정이 adSuspicious 로 뽑혔는지
      let adFromImage = false; // 이미지에서도 광고 의심이 나왔는지
      let slot = false;
      if (allAttachments.length > 0) {
        slot = await imageQueue.acquire();
        if (!slot) {
          logger.warn('이미지 처리 과부하 — 검사 스킵(대기열 가득)', imageQueue.stats());
          return;
        }
      }
      try {
        // ── 첨부 바이러스 검사 (ClamAV 로컬 데몬, 최우선·저비용 ~10ms) ──
        // 모든 첨부를 먼저 검사 → 감염 시 즉시 삭제(악성코드가 스캠보다 우선).
        // 받은 버퍼는 아래 스캠 가드와 공유해 중복 다운로드를 막는다. ClamAV 없으면 통째로 스킵.
        const attachmentBuffers = new Map(); // url -> buffer
        if (config.VIRUS_SCAN_ENABLED && message.guild && allAttachments.length > 0
            && (await virusScanner.isAvailable())) {
          for (const att of allAttachments) {
            const buffer = await scamImageScanner.downloadAttachment(att.url);
            if (!buffer) continue;
            attachmentBuffers.set(att.url, buffer);
            const scan = await virusScanner.scanBuffer(buffer, att.name);
            if (!scan.clean) {
              hashGuard.learnDeleted(allContent, allAttachments, attachmentBuffers);
              await scamResponder.handleVirusDelete(message, att, scan);
              return true; // 악성코드 감지 → 삭제 + 알림 완료, 종료
            }
          }
        }

        // ── 로컬 코인 스캠 이미지 감지 (완전 로컬) ──
        // 마스터 스위치 ON + 길드 메시지일 때만. 고신뢰 → 즉시 삭제. 임계값 미만 의심 → 알림만.
        if (config.SCAM_IMAGE_GUARD_ENABLED && message.guild) {
          const scamImages = allAttachments.filter(scamImageScanner.isImageAttachment);
          if (scamImages.length > 0) {
            const scamResult = await scamImageScanner.scanMessageImages(scamImages, allContent, attachmentBuffers, lang);
            if (scamResult.autoDelete) {
              hashGuard.learnDeleted(allContent); // 이미지 해시는 스캐너가 이미 학습
              await scamResponder.handleScamDelete(message, scamResult);
              return true; // 삭제 + 로그 완료 → 종료
            }
            if (scamResult.suspicious && scamResult.trigger) {
              scamSuspicious = scamResult.trigger;
              logger.info('코인 스캠 의심(자동삭제 임계값 미만) → 관리자 알림 대상', {
                author: message.author.tag,
                danger: scamSuspicious.dangerPercent,
                signals: scamSuspicious.signals,
              });
            }

            // ── 광고 이미지 (/adguard on 서버) — 이미지 버퍼를 쓰므로 이 슬롯 안에서 판정 (동시성 상한 유지) ──
            // 스캐너가 뽑은 OCR 글자·QR 로 1차 필터 → 걸린 이미지만 Claude. 글 판정·글 속 디스코드 링크는 초대 가드 뒤에서 본다.
            const imageScans = scamResult.scanned.map((s) => s.result).filter(Boolean);
            const adImage = await adTextGuard.check(message, allContent, lang, { images: imageScans, judgeText: false });
            if (adImage?.autoDelete) {
              await scamResponder.handleScamDelete(message, adImage, { sanction: adImage.sanction });
              return true;
            }
            if (adImage) {
              adSuspicious = adImage.trigger;
              adFromImage = true;
            }
          }
        }
      } finally {
        if (slot) imageQueue.release();
      }

      // ── 디스코드 초대 가드 ──
      // 메시지의 디스코드 링크(초대/채널)를 검사 — 링크 자체로는 차단하지 않고 언제나 대상 서버로 판단.
      // ① 초대 링크는 멘션/문구와 무관하게 대상 서버를 해석해 19+(성인)/스팸일 때만,
      // ② 채널 딥링크는 서버ID로 대상 길드를 해석(봇 공동 가입 서버만)해 성인/스팸일 때만 삭제.
      //    DM 딥링크(@me)·미가입 외부 서버는 해석 불가라 통과. (링크가 없으면 비용 0으로 통과)
      if (config.INVITE_GUARD_ENABLED && message.guild) {
        const inviteVerdict = await inviteScanner.scanMessageInvites(message.client, text, message.guild.id, lang);
        if (inviteVerdict) {
          if (!inviteVerdict.advisory) hashGuard.learnDeleted(allContent, allAttachments); // advisory 는 삭제 안 함
          await scamResponder.handleNsfwInviteDelete(message, inviteVerdict);
          // advisory(알림만)여도 광고 차단(/adguard on) 서버에선 아래 광고성 글 가드가 다른 서버 링크로 지운다
          if (!inviteVerdict.advisory) return true;
          if (!guildConfigStore.getAdGuard(message.guild.id)) return;
        }
      }

      // ── 광고성 글 가드 (/adguard on 한 서버만) ──
      // 다른 서버 디스코드 링크 → 바로 삭제. 링크·"프로필 확인"·DM/텔레그램 유도 문구가 있는 글은 AI(Claude)에
      // 광고인지 묻는다: 확신도 0.9 이상 → 삭제, 0.7 이상 → 아래 관리자 알림에 포함. (유도 문구가 없으면 비용 0으로 통과)
      // 이미지 광고는 위 이미지 처리 슬롯 안에서 이미 봤다. 해시 학습은 하지 않는다 — 학습은 전 서버 공통이라,
      // 광고를 허용하는 서버에서 같은 글이 지워지면 안 된다.
      if (hasText) {
        const adResult = await adTextGuard.check(message, text, lang);
        if (adResult?.autoDelete) {
          await scamResponder.handleScamDelete(message, adResult, { sanction: adResult.sanction });
          return true;
        }
        if (adResult && (!adSuspicious || adResult.trigger.dangerPercent > adSuspicious.dangerPercent)) {
          adSuspicious = adResult.trigger;
          adFromText = true;
        }
      }

      // ── 로컬 위협 검사 (Gemini 미사용): 링크 피싱 패턴 + 파일 확장자 스캐너 ──
      const collectedLinks = [];
      const collectedFiles = [];

      // 링크: 로컬 피싱 패턴만 (안전 도메인 스킵). 패턴에 안 걸리면 그냥 통과.
      for (const url of linkScanner.extractUrls(text)) {
        if (linkScanner.isSafeDomain(url)) continue;
        const localResult = linkScanner.checkLocalPatterns(url, lang);
        if (localResult) {
          collectedLinks.push({
            url,
            dangerPercent: localResult.dangerPercent,
            breakdown: { ...SCAM_BREAKDOWN },
            categories: ['S2'],
            reason: localResult.reason,
            confidence: 0.9,
          });
        }
      }

      // 파일: 로컬 확장자/이름 스캐너 (위협 판정된 것만). 파일 내용 검사는 위 ClamAV 단계가 담당.
      const fileAttachments = allAttachments.filter(
        (a) => !a.contentType || !a.contentType.startsWith('image/')
      );
      for (const file of fileAttachments) {
        const [scanResult] = fileScanner.scanFiles([file], lang);
        if (!scanResult) continue;
        collectedFiles.push({
          originalName: file.name,
          mimeType: file.contentType || 'application/octet-stream',
          dangerPercent: scanResult.confidence >= 0.95 ? 75 : 50,
          breakdown: { ...SCAM_BREAKDOWN },
          categories: ['S3'],
          reason: scanResult.reason,
        });
      }

      // 위협(스캠 의심/광고 의심/악성 링크/악성 파일)이 하나도 없으면 종료
      if (!scamSuspicious && !adSuspicious && collectedLinks.length === 0 && collectedFiles.length === 0) return;

      // 알림용 이미지 항목 (스캠 의심 1건) — responseHandler 포맷에 맞춰 top-level dangerPercent/reason
      const scamImagesForAlert = scamSuspicious
        ? [{
            originalName: scamSuspicious.attachmentName || 'image',
            mimeType: 'image/*',
            buffer: scamSuspicious.buffer,
            dangerPercent: scamSuspicious.dangerPercent,
            breakdown: { ...SCAM_BREAKDOWN },
            categories: ['S2'],
            reason: scamSuspicious.reason,
          }]
        : [];
      const adTextForAlert = adSuspicious
        ? { dangerPercent: adSuspicious.dangerPercent, breakdown: { ...SCAM_BREAKDOWN }, categories: ['S2'], reason: adSuspicious.reason }
        : null;

      const allItems = [
        ...(adTextForAlert ? [{ d: adTextForAlert.dangerPercent, b: adTextForAlert.breakdown }] : []),
        ...scamImagesForAlert.map((i) => ({ d: i.dangerPercent, b: i.breakdown })),
        ...collectedLinks.map((l) => ({ d: l.dangerPercent, b: l.breakdown })),
        ...collectedFiles.map((f) => ({ d: f.dangerPercent, b: f.breakdown })),
      ];
      const overallDangerPercent = allItems.reduce((m, it) => Math.max(m, it.d), 0);
      const topItem = allItems.reduce((max, it) => (it.d > max.d ? it : max), { d: -1, b: { ...SCAM_BREAKDOWN } });
      const overallBreakdown = topItem.b || { A: 0, V: 0, H: 0, P: 0, S: 0 };

      const analysisDetails = {
        images: scamImagesForAlert,
        links: collectedLinks,
        files: collectedFiles,
        text: adTextForAlert,
      };
      // 글을 고칠 때마다 같은 광고 의심 알림을 또 올리지 않는다 (위험도가 더 높아졌을 때만 다시).
      // 새 이미지·링크·파일에서 나온 의심은 새 위협이므로 언제나 알린다.
      const onlyAdText = adFromText && !adFromImage && !scamSuspicious
        && collectedLinks.length === 0 && collectedFiles.length === 0;
      if (edit && onlyAdText && (alertedAdText.get(message.id) ?? -1) >= adSuspicious.dangerPercent) return;

      await handleResponse(message, overallDangerPercent, overallBreakdown, analysisDetails);
      if (adFromText) {
        alertedAdText.set(message.id, Math.max(alertedAdText.get(message.id) ?? -1, adSuspicious.dangerPercent));
        if (alertedAdText.size > ALERTED_MAX) alertedAdText.delete(alertedAdText.keys().next().value);
      }

      logger.info(`로컬 검사 완료: ${message.author.tag} | 위험도: ${overallDangerPercent}%`, {
        scamSuspicious: !!scamSuspicious,
        adSuspicious: !!adSuspicious,
        links: collectedLinks.length,
        files: collectedFiles.length,
      });
    } catch (error) {
      logger.error('메시지 처리 중 오류', {
        error: error.message,
        guild: message.guild?.name,
        author: message.author?.tag,
      });
    }
  };

  // 같은 메시지의 검사는 한 번에 하나만 — 검사 중에 수정이 오면 끝난 뒤 한 번만 다시 검사하고,
  // 그 사이 삭제 처리됐으면 건너뛴다 (알림·제재가 두 번 나가지 않게).
  const inflight = new Map(); // messageId -> 대기 중인 수정 { message(가장 최근 것), edit(합친 범위) } | null
  const scan = async (message, edit = null) => {
    const { id } = message;
    if (inflight.has(id)) {
      if (edit) inflight.set(id, { message, edit: mergeScope(inflight.get(id)?.edit, edit) });
      return;
    }
    inflight.set(id, null);
    try {
      while (!(await handleMessage(message, edit))) {
        // 수정 재검사 뒤에는 잠깐 쉰다. 그 사이 온 수정은 합쳐서 한 번에 검사하므로, 글을 계속 고쳐도
        // 메시지당 재검사는 이 간격에 한 번이다 (마지막 상태는 반드시 검사한다).
        if (edit) await new Promise((resolve) => { setTimeout(resolve, config.EDIT_RESCAN_INTERVAL_MS); });
        const next = inflight.get(id);
        if (!next) break;
        ({ message, edit } = next);
        inflight.set(id, null);
      }
    } finally {
      inflight.delete(id);
    }
  };

  client.on('messageCreate', (message) => scan(message));

  // ── 수정된 메시지 재검사 ──
  // "." 같은 글로 먼저 올린 뒤 수정으로 이미지·링크를 붙여 검사를 피하는 수법을 막는다.
  client.on('messageUpdate', async (oldMessage, newMessage) => {
    try {
      if (newMessage.partial) {
        try {
          newMessage = await newMessage.fetch();
        } catch (error) {
          // 그새 지워진 메시지(10008)는 검사할 것이 없다. 그 밖의 실패는 검사가 빠진 것이므로 남긴다.
          if (error.code !== 10008) logger.warn('수정된 메시지를 받아 오지 못해 검사 건너뜀', { error: error.message });
          return;
        }
      }
      const edit = editScope(oldMessage, newMessage);
      if (edit) await scan(newMessage, edit);
    } catch (error) {
      logger.error('수정된 메시지 처리 중 오류', { error: error.message });
    }
  });
};
