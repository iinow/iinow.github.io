// 해 줍기 랭킹 갱신. .github/workflows/sun-catch-ranking.yml 이 이슈가 열릴 때 실행한다.
// 이슈 본문의 "score: 숫자" 줄을 읽어 online/sun-catch/ranking.json 을 고치고,
// 이슈에 남길 댓글과 커밋 여부를 GITHUB_OUTPUT 에 적는다.
// 이슈 내용은 누구나 쓸 수 있는 값이므로 환경 변수로만 받고, 숫자 하나만 꺼내 쓴다.
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs'

const FILE = 'online/sun-catch/ranking.json'
const MAX_SCORE = 100000 // 이보다 큰 점수는 받지 않는다
const KEEP = 50 // 파일에 남기는 순위 수

const login = process.env.ISSUE_USER || ''
const body = process.env.ISSUE_BODY || ''
const number = Number(process.env.ISSUE_NUMBER) || 0
const at = process.env.ISSUE_CREATED || new Date().toISOString()

function finish(changed, comment, summary = '') {
  const out = process.env.GITHUB_OUTPUT
  const text = `changed=${changed}\nsummary=${summary}\ncomment<<__SUN_CATCH__\n${comment}\n__SUN_CATCH__\n`
  if (out) appendFileSync(out, text)
  else console.log(text)
  process.exit(0)
}

if (!/^[A-Za-z0-9-]{1,39}$/.test(login)) {
  finish(false, '계정 이름을 확인할 수 없어 등록하지 않았습니다.\nThe account name could not be read, so nothing was registered.')
}

const found = body.match(/^\s*score:\s*(\d{1,7})\s*$/m)
const score = found ? Number(found[1]) : NaN
if (!Number.isInteger(score) || score < 1 || score > MAX_SCORE) {
  finish(false, [
    '점수를 읽지 못해 등록하지 않았습니다. 게임이 끝난 뒤 "랭킹에 등록" 버튼으로 열린 내용을 고치지 않고 제출해 주세요.',
    'The score could not be read, so nothing was registered. Use the "Add to ranking" button after a game and submit the form unchanged.',
  ].join('\n'))
}

let data = { updated: null, entries: [] }
try {
  const parsed = JSON.parse(readFileSync(FILE, 'utf8'))
  if (parsed && Array.isArray(parsed.entries)) data = parsed
} catch (e) {}

const entries = data.entries.filter((r) => r && typeof r.login === 'string' && Number.isInteger(r.score))
const mine = entries.find((r) => r.login.toLowerCase() === login.toLowerCase())

if (mine && mine.score >= score) {
  finish(false, [
    `@${login} 이미 등록된 ${mine.score}점이 이번 ${score}점보다 높거나 같아 랭킹은 그대로 둡니다.`,
    `Your registered score of ${mine.score} is at least this one (${score}), so the ranking stays as it is.`,
  ].join('\n'))
}

const next = entries.filter((r) => r !== mine)
next.push({ login, score, at, issue: number })
// 점수가 높은 순, 같으면 먼저 등록한 순
next.sort((a, b) => b.score - a.score || String(a.at).localeCompare(String(b.at)))
const kept = next.slice(0, KEEP)
const rank = kept.findIndex((r) => r.login === login) + 1

if (!rank) {
  finish(false, [
    `@${login} ${score}점은 상위 ${KEEP}위 안에 들지 못해 등록하지 않았습니다.`,
    `A score of ${score} is outside the top ${KEEP}, so it was not registered.`,
  ].join('\n'))
}

writeFileSync(FILE, JSON.stringify({ updated: at, entries: kept }, null, 2) + '\n')
finish(true, [
  `@${login} ${score}점을 ${rank}위로 등록했습니다. 화면에는 5분쯤 뒤에 보입니다.`,
  `Registered ${score} points at rank ${rank}. It shows on the page in about five minutes.`,
  '',
  'https://iinow.github.io/online/sun-catch/',
].join('\n'), `${login} ${score}점 ${rank}위 (#${number})`)
