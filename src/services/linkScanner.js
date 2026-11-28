const patterns = require('../constants/phishingPatterns');
const { t, DEFAULT_LANG } = require('./i18n');

const URL_REGEX = /https?:\/\/[^\s<>"{}|\\^`\[\]]+/gi;

// 안전한 도메인 (분석 건너뜀)
const SAFE_DOMAINS = [
  'drive.google.com',
  'docs.google.com',
  'sheets.google.com',
  'slides.google.com',
  'forms.google.com',
  'photos.google.com',
  'youtube.com',
  'www.youtube.com',
  'youtu.be',
  'github.com',
  'www.github.com',
  'moonightip.com',
  'www.moonightip.com',
];

// http 없이 적힌 맨 도메인 (discord-nitro.xyz/claim). 최상위 도메인이 글자여야 한다 —
// 숫자만으로 된 IP(123.45.67.89:25565)는 게임 서버 주소로 흔해서 뺀다. 이메일(@ 뒤)도 뺀다.
const BARE_DOMAIN_REGEX =
  /(?<![a-z0-9@.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}(?![a-z0-9@-])(?:\/[^\s<>"{}|\\^`\[\]]*)?/gi;

function extractUrls(text) {
  return text.match(URL_REGEX) || [];
}

/** http 없이 적힌 맨 도메인을 'http://…' 형태로 돌려준다 (extractUrls 가 잡은 URL 은 제외) */
function extractBareDomains(text) {
  const rest = text.replace(URL_REGEX, ' ');
  return [...new Set((rest.match(BARE_DOMAIN_REGEX) || []).map((d) => `http://${d}`))];
}

function isSafeDomain(url) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return SAFE_DOMAINS.some((d) => hostname === d || hostname.endsWith('.' + d));
  } catch {
    return false;
  }
}

function checkLocalPatterns(url, lang = DEFAULT_LANG) {
  // 경로·쿼리가 아니라 호스트 이름만 본다 (example.com/google.topics 같은 오탐 방지).
  // 끝에 붙은 문장부호·마침표는 뗀다 — "(https://steam-login.xyz)" 의 ')' 가 호스트에 딸려 온다.
  let host;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/[^a-z0-9]+$/, '');
  } catch {
    return null;
  }

  // IP 주소 기반 URL 체크
  if (patterns.ipAddressHost.test(host)) {
    return { dangerPercent: 85, reason: t(lang, 'reason.linkIp') };
  }

  // 피싱 도메인 키워드 체크
  for (const keyword of patterns.suspiciousDomainKeywords) {
    if (host.includes(keyword)) {
      return { dangerPercent: 90, reason: t(lang, 'reason.linkPhish', { keyword }) };
    }
  }

  // 의심스러운 TLD + 브랜드명 조합 체크
  for (const tld of patterns.suspiciousTlds) {
    if (host.endsWith(tld)) {
      for (const brand of patterns.brandKeywords) {
        if (host.includes(brand)) {
          return { dangerPercent: 85, reason: t(lang, 'reason.linkTldBrand', { tld, brand }) };
        }
      }
    }
  }

  return null;
}

module.exports = { extractUrls, extractBareDomains, checkLocalPatterns, isSafeDomain };
