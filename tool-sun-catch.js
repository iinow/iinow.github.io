// 해 줍기 미니 게임 (/online/sun-catch/).
// 화면 문구는 페이지에 실린 #sg-i18n(JSON), 색은 사이트 CSS 변수를 그대로 쓴다.
// 랭킹은 저장소의 online/sun-catch/ranking.json 을 읽어 보여 주고,
// 등록은 점수가 미리 채워진 GitHub 이슈 작성 화면을 여는 링크로 한다.
(() => {
  const root = document.getElementById('sun-catch')
  if (!root) return

  const REPO = 'iinow/iinow.github.io'
  const BRANCH = 'gh-pages'
  const RANK_PATH = 'online/sun-catch/ranking.json'
  const RANK_SHOWN = 10

  const T = JSON.parse(document.getElementById('sg-i18n').textContent)
  const fill = (text, n) => String(text).replace('{n}', n)
  const el = (id) => document.getElementById(id)

  const W = 360, H = 480
  const PLAYER_Y = H - 46, PLAYER_HALF = 34
  const cv = el('sg-stage')
  const ctx = cv.getContext('2d')
  const overlay = el('sg-overlay'), ovTitle = el('sg-ov-title'), ovText = el('sg-ov-text')
  const startBtn = el('sg-start'), pauseBtn = el('sg-pause'), registerLink = el('sg-register')
  const scoreEl = el('sg-score'), bestEl = el('sg-best'), comboEl = el('sg-combo'), livesEl = el('sg-lives')
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)')

  // ── 색: 사이트 변수를 읽어 캔버스에도 같은 색을 쓴다 (테마가 바뀌면 다시 읽는다) ──
  const C = {}
  function readColors() {
    const s = getComputedStyle(document.documentElement)
    const v = (name) => s.getPropertyValue(name).trim()
    C.sky = v('--paper'); C.ink = v('--ink'); C.sun = v('--sun')
    C.storm = v('--muted'); C.heart = v('--gone'); C.line = v('--line')
    C.onSun = '#1b1e3c'
  }
  readColors()
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { readColors(); draw() })
  new MutationObserver(() => { readColors(); draw() })
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })

  // ── 내 최고 점수: 이 브라우저에만 남는다 ──
  let best = 0
  try { best = Number(localStorage.getItem('sun-catch-best')) || 0 } catch (e) {}
  function saveBest() { try { localStorage.setItem('sun-catch-best', String(best)) } catch (e) {} }

  // ── 상태 ──
  let mode = 'ready' // ready | play | pause | over
  let score, lives, combo, elapsed, spawnIn, items, sparks, shake
  let px = W / 2, target = W / 2, keyDir = 0, usingKeys = false
  let clock = 0

  function reset() {
    score = 0; lives = 3; combo = 0; elapsed = 0; spawnIn = 0.6
    items = []; sparks = []; shake = 0
    px = target = W / 2
  }
  reset()
  // 시작 전에도 놀이판이 비어 보이지 않게 예시를 몇 개 놓는다.
  items = [
    { type: 'sun', x: 92, y: 120, r: 15, vy: 0, ph: 0.4 },
    { type: 'cloud', x: 236, y: 196, r: 17, vy: 0, ph: 0 },
    { type: 'sun', x: 286, y: 78, r: 15, vy: 0, ph: 1.3 },
    { type: 'heart', x: 150, y: 262, r: 12, vy: 0, ph: 0 },
  ]

  const level = () => Math.min(1, elapsed / 75) // 75초에 걸쳐 가장 빨라진다

  function spawn() {
    const lv = level()
    const roll = Math.random()
    let type = 'sun'
    if (roll < 0.24 + lv * 0.14) type = 'cloud'
    else if (roll > 0.975 && lives < 3) type = 'heart'
    const r = type === 'cloud' ? 17 : type === 'heart' ? 12 : 15
    items.push({
      type, r,
      x: r + 8 + Math.random() * (W - 2 * r - 16),
      y: -r - 4,
      vy: 125 + lv * 215 + Math.random() * 45,
      ph: Math.random() * 6.28,
    })
    spawnIn = 0.85 - lv * 0.5 + Math.random() * 0.2
  }

  function burst(x, y, color, n) {
    if (calm.matches) return
    for (let i = 0; i < n; i++) {
      const a = Math.random() * 6.28, v = 60 + Math.random() * 130
      sparks.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 60, life: 0.45, color })
    }
  }

  function update(dt) {
    elapsed += dt; clock += dt

    if (usingKeys && keyDir) target = Math.max(PLAYER_HALF, Math.min(W - PLAYER_HALF, target + keyDir * 380 * dt))
    px += (target - px) * Math.min(1, dt * 18)

    spawnIn -= dt
    if (spawnIn <= 0) spawn()

    for (const it of items) {
      it.y += it.vy * dt
      const inBand = it.y + it.r >= PLAYER_Y - 8 && it.y - it.r <= PLAYER_Y + 14
      if (inBand && Math.abs(it.x - px) < PLAYER_HALF + it.r * 0.5) {
        it.dead = true
        if (it.type === 'sun') {
          combo++
          score += 1 + Math.floor(combo / 5)
          burst(it.x, PLAYER_Y - 6, C.sun, 9)
        } else if (it.type === 'heart') {
          lives = Math.min(3, lives + 1)
          burst(it.x, PLAYER_Y - 6, C.heart, 9)
        } else {
          lives--; combo = 0
          shake = calm.matches ? 0 : 0.28
          burst(it.x, PLAYER_Y - 6, C.storm, 12)
        }
      } else if (it.y - it.r > H) {
        it.dead = true
        if (it.type === 'sun') combo = 0 // 놓친 해는 연속 기록만 끊는다
      }
    }
    items = items.filter((it) => !it.dead)

    for (const s of sparks) { s.x += s.vx * dt; s.y += s.vy * dt; s.vy += 420 * dt; s.life -= dt }
    sparks = sparks.filter((s) => s.life > 0)
    if (shake > 0) shake = Math.max(0, shake - dt)

    if (lives <= 0) gameOver()
  }

  // ── 그리기 ──
  function drawSun(it) {
    ctx.save()
    ctx.translate(it.x, it.y)
    ctx.rotate(clock * 1.4 + it.ph)
    ctx.strokeStyle = C.sun; ctx.lineWidth = 3; ctx.lineCap = 'round'
    for (let i = 0; i < 8; i++) {
      ctx.rotate(Math.PI / 4)
      ctx.beginPath(); ctx.moveTo(it.r * 0.95, 0); ctx.lineTo(it.r * 1.4, 0); ctx.stroke()
    }
    ctx.fillStyle = C.sun; ctx.strokeStyle = C.onSun; ctx.lineWidth = 2
    ctx.beginPath(); ctx.arc(0, 0, it.r * 0.78, 0, 6.2832); ctx.fill(); ctx.stroke()
    ctx.restore()
  }
  function drawCloud(it) {
    const r = it.r
    ctx.fillStyle = C.storm
    ctx.beginPath()
    ctx.arc(it.x - r * 0.7, it.y + r * 0.1, r * 0.6, 0, 6.2832)
    ctx.arc(it.x, it.y - r * 0.3, r * 0.8, 0, 6.2832)
    ctx.arc(it.x + r * 0.75, it.y + r * 0.1, r * 0.6, 0, 6.2832)
    ctx.rect(it.x - r * 0.7, it.y + r * 0.1, r * 1.45, r * 0.6)
    ctx.fill()
    ctx.strokeStyle = C.storm; ctx.lineWidth = 2.5; ctx.lineCap = 'round'
    for (let i = -1; i <= 1; i++) {
      ctx.beginPath()
      ctx.moveTo(it.x + i * r * 0.6, it.y + r * 1.0)
      ctx.lineTo(it.x + i * r * 0.6 - 3, it.y + r * 1.4)
      ctx.stroke()
    }
  }
  function drawHeart(it) {
    const r = it.r
    ctx.fillStyle = C.heart
    ctx.beginPath()
    ctx.moveTo(it.x, it.y + r)
    ctx.bezierCurveTo(it.x - r * 1.7, it.y - r * 0.1, it.x - r * 0.8, it.y - r * 1.3, it.x, it.y - r * 0.35)
    ctx.bezierCurveTo(it.x + r * 0.8, it.y - r * 1.3, it.x + r * 1.7, it.y - r * 0.1, it.x, it.y + r)
    ctx.fill()
  }
  function drawPlayer() {
    ctx.fillStyle = C.ink
    ctx.beginPath(); ctx.arc(px, PLAYER_Y, PLAYER_HALF - 4, 0, Math.PI); ctx.fill()
    ctx.fillStyle = C.sun; ctx.strokeStyle = C.onSun; ctx.lineWidth = 2
    ctx.beginPath()
    ctx.rect(px - PLAYER_HALF, PLAYER_Y - 5, PLAYER_HALF * 2, 7)
    ctx.fill(); ctx.stroke()
  }
  function draw() {
    const k = cv.width / W
    ctx.setTransform(k, 0, 0, k, 0, 0)
    ctx.fillStyle = C.sky; ctx.fillRect(0, 0, W, H)
    ctx.save()
    if (shake > 0) ctx.translate((Math.random() - 0.5) * 10 * (shake / 0.28), (Math.random() - 0.5) * 6 * (shake / 0.28))
    ctx.fillStyle = C.line; ctx.fillRect(0, H - 14, W, 14) // 바닥
    for (const it of items) {
      if (it.type === 'sun') drawSun(it); else if (it.type === 'cloud') drawCloud(it); else drawHeart(it)
    }
    drawPlayer()
    for (const s of sparks) {
      ctx.globalAlpha = Math.max(0, s.life / 0.45)
      ctx.fillStyle = s.color
      ctx.beginPath(); ctx.arc(s.x, s.y, 3, 0, 6.2832); ctx.fill()
    }
    ctx.globalAlpha = 1
    ctx.restore()
  }

  // ── 점수판 ──
  const shown = {}
  function hud() {
    if (shown.score !== score) scoreEl.textContent = shown.score = score
    if (shown.best !== best) bestEl.textContent = shown.best = best
    if (shown.combo !== combo) comboEl.textContent = shown.combo = combo
    if (shown.lives !== lives) {
      shown.lives = lives
      Array.from(livesEl.children).forEach((dot, i) => dot.classList.toggle('off', i >= lives))
      livesEl.setAttribute('aria-label', T.hud_lives + ' ' + Math.max(0, lives))
    }
  }

  // ── 흐름 ──
  function show(title, text, button) {
    ovTitle.textContent = title; ovText.textContent = text; startBtn.textContent = button
    overlay.hidden = false
  }
  function play() {
    if (mode === 'ready' || mode === 'over') reset()
    mode = 'play'; overlay.hidden = true; registerLink.hidden = true
    pauseBtn.disabled = false; pauseBtn.textContent = T.pause
    last = performance.now()
    cv.focus({ preventScroll: true })
  }
  function pause() {
    if (mode !== 'play') return
    mode = 'pause'; pauseBtn.textContent = T.resume
    show(T.paused_title, T.paused_text, T.resume_btn)
  }
  // 랭킹 등록: 점수를 채운 이슈 작성 화면 주소. 워크플로가 제목의 [sun-catch] 와 본문의 score: 줄을 읽는다.
  function registerUrl(n) {
    const body = 'score: ' + n + '\n\n' +
      '이대로 제출하면 1~2분 안에 랭킹에 등록되고 이 이슈는 자동으로 닫힙니다.\n' +
      'Submit this as is. Your score is added to the ranking in a minute or two and the issue closes by itself.'
    return 'https://github.com/' + REPO + '/issues/new?title=' + encodeURIComponent('[sun-catch] ' + n) +
      '&body=' + encodeURIComponent(body)
  }
  function gameOver() {
    mode = 'over'; pauseBtn.disabled = true; pauseBtn.textContent = T.pause
    const record = score > best
    if (record) { best = score; saveBest() }
    show(fill(record ? T.record_title : T.over_title, score), record ? T.record_text : fill(T.over_text, best), T.again)
    if (score > 0) { registerLink.href = registerUrl(score); registerLink.hidden = false }
  }

  startBtn.addEventListener('click', play)
  pauseBtn.addEventListener('click', () => { if (mode === 'play') pause(); else if (mode === 'pause') play() })
  document.addEventListener('visibilitychange', () => { if (document.hidden) pause() })

  // ── 조작 ──
  function pointerX(e) {
    const rect = cv.getBoundingClientRect()
    const x = ((e.clientX - rect.left) / rect.width) * W
    return Math.max(PLAYER_HALF, Math.min(W - PLAYER_HALF, x))
  }
  cv.addEventListener('pointerdown', (e) => {
    usingKeys = false; target = pointerX(e)
    try { cv.setPointerCapture(e.pointerId) } catch (err) {}
  })
  cv.addEventListener('pointermove', (e) => { if (mode === 'play') { usingKeys = false; target = pointerX(e) } })

  const held = new Set()
  const syncKeys = () => { keyDir = (held.has('right') ? 1 : 0) - (held.has('left') ? 1 : 0) }
  const keyName = (e) => (e.key === 'ArrowLeft' ? 'left' : e.key === 'ArrowRight' ? 'right' : null)
  // 입력란·검색창에서 치는 글자는 게임이 가로채지 않는다.
  const typing = (e) => {
    const t = e.target
    return !!(t && t.closest && t.closest('input, textarea, select, dialog, [contenteditable]'))
  }
  window.addEventListener('keydown', (e) => {
    if (typing(e) || e.ctrlKey || e.metaKey || e.altKey) return
    const k = keyName(e)
    if (k) {
      if (mode !== 'play') return
      held.add(k); usingKeys = true; syncKeys(); e.preventDefault()
      return
    }
    if (e.key === 'p' || e.key === 'P') { if (mode === 'play') pause(); else if (mode === 'pause') play() }
  })
  window.addEventListener('keyup', (e) => { const k = keyName(e); if (k) { held.delete(k); syncKeys() } })
  window.addEventListener('blur', () => { held.clear(); syncKeys() })

  // ── 크기 ──
  function resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const w = Math.max(1, Math.round(cv.clientWidth * dpr))
    if (cv.width !== w) { cv.width = w; cv.height = Math.round(w * H / W) }
    draw()
  }
  new ResizeObserver(resize).observe(cv)

  // ── 루프 ──
  let last = performance.now()
  function frame(now) {
    const dt = Math.min(0.033, (now - last) / 1000)
    last = now
    if (mode === 'play') { update(dt); draw() }
    hud()
    requestAnimationFrame(frame)
  }
  resize(); hud()
  requestAnimationFrame(frame)

  // ── 랭킹 ──
  // 저장소 원본(raw)을 먼저 읽는다. 사이트 배포를 기다리지 않아도 되고, 서비스 워커 저장본도 거치지 않는다.
  // 막혀 있으면 사이트에 배포된 사본을 읽는다.
  const rankList = el('sg-rank'), rankMsg = el('sg-rank-msg')
  async function fetchRanking() {
    const sources = [
      'https://raw.githubusercontent.com/' + REPO + '/' + BRANCH + '/' + RANK_PATH,
      '/' + RANK_PATH,
    ]
    for (const url of sources) {
      try {
        const res = await fetch(url, { cache: 'no-store' })
        if (!res.ok) continue
        const data = await res.json()
        if (data && Array.isArray(data.entries)) return data.entries
      } catch (e) {}
    }
    return null
  }
  function renderRanking(entries) {
    rankList.textContent = ''
    if (!entries) { rankMsg.textContent = T.rank_error; rankMsg.hidden = false; return }
    const rows = entries
      .filter((r) => r && /^[A-Za-z0-9-]{1,39}$/.test(r.login) && Number.isInteger(r.score))
      .slice(0, RANK_SHOWN)
    if (!rows.length) { rankMsg.textContent = T.rank_empty; rankMsg.hidden = false; return }
    rankMsg.hidden = true
    rows.forEach((r, i) => {
      const li = document.createElement('li')
      const no = document.createElement('span'); no.className = 'no'; no.textContent = i + 1
      const who = document.createElement('a')
      who.className = 'who'; who.href = 'https://github.com/' + r.login
      who.target = '_blank'; who.rel = 'noopener'; who.textContent = r.login
      const pts = document.createElement('span'); pts.className = 'pts'; pts.textContent = fill(T.rank_points, r.score)
      li.append(no, who, pts)
      rankList.append(li)
    })
  }
  fetchRanking().then(renderRanking)
})()
