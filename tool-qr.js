// QR 코드 생성기 (/online/qr/ 와 /en·/ja·/zh 판)
// 엔진은 qrcode-generator 1.4.4(CDN). 한글·일본어·중국어·이모지가 깨지지 않도록 UTF-8 바이트로 넣는다.
// 문구는 #qr-tool 의 data-* 에서 읽는다.
;(function () {
  'use strict'

  const root = document.getElementById('qr-tool')
  if (!root) return
  const M = root.dataset
  const $ = (id) => document.getElementById(id)
  const locale = document.documentElement.getAttribute('lang') || 'ko'
  const DEFAULT_FG = '#1b1e3c'
  const DEFAULT_BG = '#ffffff'

  const canvas = $('qr-canvas')
  const ctx = canvas.getContext('2d')
  const emptyEl = $('qr-empty')
  const metaEl = $('qr-meta')
  const msgEl = $('qr-msg')
  const textEl = $('qr-text')
  const sizeEl = $('qr-size')
  const eccEl = $('qr-ecc')
  const marginEl = $('qr-margin')
  const fgEl = $('qr-fg')
  const bgEl = $('qr-bg')
  const copyBtn = $('qr-copy')
  const pngBtn = $('qr-png')
  const svgBtn = $('qr-svg')
  const linkEl = $('qr-link')
  const copyLinkBtn = $('qr-link-copy')
  const shareBtn = $('qr-share')
  const histEl = $('qr-hist')
  const histEmpty = $('qr-hist-empty')
  const buttons = [copyBtn, pngBtn, svgBtn, shareBtn]

  const lib = typeof window.qrcode === 'function' ? window.qrcode : null
  if (lib && lib.stringToBytesFuncs && lib.stringToBytesFuncs['UTF-8']) {
    lib.stringToBytes = lib.stringToBytesFuncs['UTF-8']
  }

  const say = (text, kind) => {
    msgEl.textContent = text || ''
    msgEl.className = 'tool-msg' + (kind ? ' ' + kind : '')
  }

  const byteLength = (s) => {
    try {
      return new TextEncoder().encode(s).length
    } catch (e) {
      try {
        return unescape(encodeURIComponent(s)).length
      } catch (err) {
        return s.length
      }
    }
  }

  let current = null

  const setActions = (on) => {
    for (const b of buttons) b.disabled = !on
  }

  const showEmpty = (text) => {
    current = null
    canvas.hidden = true
    emptyEl.hidden = false
    emptyEl.textContent = text
    metaEl.textContent = ''
    setActions(false)
    updateShare()
  }

  // ── 공유 링크 (?text=…&ec=…&size=…&margin=…&fg=…&bg=…) ──
  // 기본값과 같은 옵션은 URL 에 넣지 않아 링크를 짧게 유지한다. 복원할 때는 잘못된 값만 조용히 무시한다.
  const DEF = { ecc: 'M', size: 512, margin: 4, fg: DEFAULT_FG, bg: DEFAULT_BG }
  const HEX = /^#?[0-9a-f]{6}$/i
  const normHex = (v) => {
    if (typeof v !== 'string') return ''
    const s = v.trim()
    if (!HEX.test(s)) return ''
    return (s.charAt(0) === '#' ? s : '#' + s).toLowerCase()
  }
  const hasOption = (sel, val) => Array.prototype.some.call(sel.options, (o) => o.value === val)

  function buildShareUrl() {
    const text = textEl.value
    if (!text.trim()) return ''
    const p = new URLSearchParams()
    p.set('text', text)
    const ecc = eccEl.value || DEF.ecc
    if (ecc !== DEF.ecc) p.set('ec', ecc)
    const size = parseInt(sizeEl.value, 10)
    if (size && size !== DEF.size) p.set('size', String(size))
    const margin = parseInt(marginEl.value, 10)
    if (!isNaN(margin) && margin !== DEF.margin) p.set('margin', String(margin))
    const fg = normHex(fgEl.value)
    if (fg && fg !== DEF.fg) p.set('fg', fg)
    const bg = normHex(bgEl.value)
    if (bg && bg !== DEF.bg) p.set('bg', bg)
    return location.origin + location.pathname + '?' + p.toString()
  }

  function updateShare() {
    const url = current ? buildShareUrl() : ''
    if (linkEl.value !== url) linkEl.value = url
    const on = !!url
    copyLinkBtn.disabled = !on
    shareBtn.disabled = !on
  }

  // ── 캔버스에 그리기: 모듈 경계가 흐려지지 않도록 픽셀 경계에 맞춰 채운다 ──
  const drawCanvas = (qr, size, margin, fg, bg) => {
    const n = qr.getModuleCount()
    const total = n + margin * 2
    const s = size / total
    canvas.width = size
    canvas.height = size
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, size, size)
    ctx.fillStyle = fg
    for (let r = 0; r < n; r++) {
      const y0 = Math.round((r + margin) * s)
      const y1 = Math.round((r + 1 + margin) * s)
      let c = 0
      while (c < n) {
        if (!qr.isDark(r, c)) {
          c++
          continue
        }
        let c2 = c
        while (c2 + 1 < n && qr.isDark(r, c2 + 1)) c2++
        const x0 = Math.round((c + margin) * s)
        const x1 = Math.round((c2 + 1 + margin) * s)
        ctx.fillRect(x0, y0, x1 - x0, y1 - y0)
        c = c2 + 1
      }
    }
  }

  // ── 화면 갱신 ──
  const render = () => {
    say('')
    if (!lib) {
      showEmpty(M.libFail)
      say(M.libFail, 'bad')
      return
    }
    const text = textEl.value
    const size = parseInt(sizeEl.value, 10) || 512
    const ecc = eccEl.value || 'M'
    const margin = parseInt(marginEl.value, 10) || 0
    const fg = fgEl.value || DEFAULT_FG
    const bg = bgEl.value || DEFAULT_BG

    if (!text.trim()) {
      showEmpty(M.empty)
      return
    }

    // 버전 40(최대)에도 들어가지 않는 길이는 라이브러리가 조용히 잘라 내므로 미리 막는다.
    const bytes = byteLength(text)
    const CAP = { L: 2900, M: 2280, Q: 1620, H: 1230 }
    if (bytes > (CAP[ecc] || CAP.M)) {
      showEmpty(M.tooLong)
      say(M.tooLong, 'bad')
      return
    }

    let qr
    try {
      qr = lib(0, ecc)
      qr.addData(text)
      qr.make()
    } catch (e) {
      showEmpty(M.tooLong)
      say(M.tooLong, 'bad')
      return
    }

    current = { qr, text, ecc, size, margin, fg, bg }
    drawCanvas(qr, size, margin, fg, bg)
    canvas.hidden = false
    emptyEl.hidden = true
    setActions(true)
    updateShare()

    const n = qr.getModuleCount()
    const total = n + margin * 2
    const version = Math.round((n - 17) / 4)
    metaEl.textContent = [
      M.lChars + ' ' + Array.from(text).length,
      M.lBytes + ' ' + bytes,
      M.lVersion + ' ' + version,
      total + '×' + total + ' ' + M.lModules,
      size + '×' + size + ' px',
    ].join(' · ')
  }

  let renderTimer = null
  const schedule = () => {
    clearTimeout(renderTimer)
    renderTimer = setTimeout(render, 120)
  }

  textEl.addEventListener('input', () => {
    schedule()
    scheduleHistory()
  })
  for (const el of [sizeEl, eccEl, marginEl]) el.addEventListener('change', render)
  for (const el of [fgEl, bgEl]) el.addEventListener('input', render)

  $('qr-sample').addEventListener('click', () => {
    textEl.value = M.sample || 'https://iinow.github.io'
    render()
    scheduleHistory()
    textEl.focus()
  })
  $('qr-clear').addEventListener('click', () => {
    textEl.value = ''
    render()
    textEl.focus()
  })
  $('qr-color-reset').addEventListener('click', () => {
    fgEl.value = DEFAULT_FG
    bgEl.value = DEFAULT_BG
    render()
  })

  // ── PNG Blob ──
  const toBlob = () =>
    new Promise((resolve, reject) => {
      if (!canvas.toBlob) {
        reject(new Error('toBlob'))
        return
      }
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('blob'))), 'image/png')
    })

  const saveBlob = (blob, name) => {
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1500)
  }

  const flash = (btn, ok) => {
    const label = btn.dataset.label || btn.textContent
    btn.dataset.label = label
    btn.textContent = ok ? btn.dataset.done || M.copied || label : label
    btn.classList.toggle('done', ok)
    setTimeout(() => {
      btn.textContent = label
      btn.classList.remove('done')
    }, 1600)
  }

  // ── 이미지 바로 복사 (핵심) ──
  copyBtn.addEventListener('click', async () => {
    if (!current) return
    if (!navigator.clipboard || typeof window.ClipboardItem === 'undefined') {
      say(M.clipboardUnsupported, 'bad')
      return
    }
    const blob = toBlob()
    blob.catch(() => {})
    try {
      // Safari 는 ClipboardItem 에 Promise<Blob> 을 넣는 쪽을 받아들인다. Chrome 도 같은 코드로 동작한다.
      await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': blob })])
      say(M.clipboardOk, 'good')
      flash(copyBtn, true)
    } catch (e) {
      say(M.clipboardBad, 'bad')
    }
  })

  pngBtn.addEventListener('click', async () => {
    if (!current) return
    try {
      const blob = await toBlob()
      saveBlob(blob, (M.file || 'qr-code') + '-' + current.size + '.png')
    } catch (e) {
      say(M.saveBad, 'bad')
    }
  })

  const svgText = (qr, size, margin, fg, bg) => {
    const n = qr.getModuleCount()
    const total = n + margin * 2
    let d = ''
    for (let r = 0; r < n; r++) {
      let c = 0
      while (c < n) {
        if (!qr.isDark(r, c)) {
          c++
          continue
        }
        let c2 = c
        while (c2 + 1 < n && qr.isDark(r, c2 + 1)) c2++
        const w = c2 - c + 1
        d += 'M' + (c + margin) + ' ' + (r + margin) + 'h' + w + 'v1h-' + w + 'z'
        c = c2 + 1
      }
    }
    return (
      '<svg xmlns="http://www.w3.org/2000/svg" width="' + size + '" height="' + size +
      '" viewBox="0 0 ' + total + ' ' + total + '" shape-rendering="crispEdges" role="img">' +
      '<rect width="' + total + '" height="' + total + '" fill="' + bg + '"/>' +
      '<path d="' + d + '" fill="' + fg + '"/></svg>'
    )
  }

  svgBtn.addEventListener('click', () => {
    if (!current) return
    try {
      const svg = svgText(current.qr, current.size, current.margin, current.fg, current.bg)
      saveBlob(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }), (M.file || 'qr-code') + '.svg')
    } catch (e) {
      say(M.saveBad, 'bad')
    }
  })

  // ── 공유 링크 복사 ──
  const copyText = async (value) => {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
    // 클립보드 API 가 없는 환경(http·구형 브라우저): 임시 입력칸으로 복사
    const tmp = document.createElement('textarea')
    tmp.value = value
    tmp.setAttribute('readonly', '')
    tmp.style.position = 'fixed'
    tmp.style.top = '-1000px'
    tmp.style.opacity = '0'
    document.body.appendChild(tmp)
    tmp.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch (e) {
      ok = false
    }
    tmp.remove()
    return ok
  }

  // quiet: 공유 창이 없을 때의 대체 복사처럼, 안내 문구를 호출한 쪽이 직접 띄울 때
  const copyShareLink = async (quiet) => {
    const url = buildShareUrl()
    if (!current || !url) {
      say(M.empty, 'bad')
      return false
    }
    let ok = false
    try {
      ok = await copyText(url)
    } catch (e) {
      ok = false
    }
    if (!ok) {
      say(M.linkBad, 'bad')
      return false
    }
    flash(copyLinkBtn, true)
    if (!quiet) say(M.linkCopied, 'good')
    return true
  }

  copyLinkBtn.addEventListener('click', () => {
    copyShareLink(false)
  })

  // 링크를 눌렀을 때 전체가 잡혀 바로 복사할 수 있게 한다.
  linkEl.addEventListener('focus', () => linkEl.select())
  linkEl.addEventListener('click', () => linkEl.select())

  // ── 모바일 공유 (Web Share API): PNG 이미지와 공유 링크를 OS 공유 창으로 ──
  shareBtn.addEventListener('click', async () => {
    if (!current) {
      say(M.empty, 'bad')
      return
    }
    const url = buildShareUrl()
    if (!url) {
      say(M.empty, 'bad')
      return
    }
    if (typeof navigator.share !== 'function') {
      if (await copyShareLink(true)) say(M.shareFallback, 'good')
      return
    }

    let file = null
    try {
      const blob = await toBlob()
      file = new File([blob], 'qr-code.png', { type: 'image/png' })
    } catch (e) {
      file = null
    }

    let withFile = false
    if (file && typeof navigator.canShare === 'function') {
      try {
        withFile = navigator.canShare({ files: [file] })
      } catch (e) {
        withFile = false
      }
    }

    const tryShare = (data) => {
      let p
      try {
        p = navigator.share(data)
      } catch (e) {
        return Promise.resolve(e && e.name === 'AbortError' ? 'abort' : 'fail')
      }
      if (!p || typeof p.then !== 'function') return Promise.resolve('ok')
      return p.then(
        () => 'ok',
        (err) => (err && err.name === 'AbortError' ? 'abort' : 'fail')
      )
    }

    let result = withFile
      ? await tryShare({ files: [file], title: document.title, text: url })
      : await tryShare({ title: document.title, url: url })

    // 파일까지 보내는 공유를 거부하는 앱·브라우저면 링크 공유로 한 번 더 시도한다.
    if (result === 'fail' && withFile) {
      result = await tryShare({ title: document.title, url: url })
    }

    if (result === 'ok') {
      say('')
      return
    }
    if (result === 'abort') return
    if (await copyShareLink(true)) say(M.shareFallback, 'good')
    else say(M.shareBad, 'bad')
  })

  // ── 이력 (localStorage, 최근 10개) ──
  const HKEY = 'iinow:qr:history'
  const HMAX = 10

  const loadHist = () => {
    try {
      const v = JSON.parse(localStorage.getItem(HKEY) || '[]')
      return Array.isArray(v) ? v.filter((e) => e && typeof e.text === 'string') : []
    } catch (e) {
      return []
    }
  }

  const renderHist = () => {
    const list = loadHist()
    histEl.textContent = ''
    for (const entry of list) {
      const li = document.createElement('li')
      const btn = document.createElement('button')
      btn.type = 'button'
      const main = document.createElement('span')
      main.className = 'h-main'
      main.textContent = entry.text
      const sub = document.createElement('span')
      sub.className = 'h-sub'
      sub.textContent = entry.at ? new Date(entry.at).toLocaleString(locale) : ''
      btn.append(main, sub)
      btn.addEventListener('click', () => {
        textEl.value = entry.text
        render()
        textEl.focus()
      })
      li.appendChild(btn)
      histEl.appendChild(li)
    }
    histEmpty.hidden = list.length > 0
  }

  function remember(text) {
    const list = loadHist().filter((e) => e.text !== text)
    list.unshift({ text, at: Date.now() })
    try {
      localStorage.setItem(HKEY, JSON.stringify(list.slice(0, HMAX)))
    } catch (e) {
      /* 저장소를 못 쓰면 이력 없이 동작한다 */
    }
    renderHist()
  }

  let histTimer = null
  function scheduleHistory() {
    clearTimeout(histTimer)
    histTimer = setTimeout(() => {
      const text = textEl.value.trim()
      if (text) remember(text)
    }, 800)
  }

  $('qr-hist-clear').addEventListener('click', () => {
    try {
      localStorage.removeItem(HKEY)
    } catch (e) {
      /* 무시 */
    }
    renderHist()
  })

  // ── 공유 링크로 들어왔을 때 복원 (?text=…&ec=…&size=…&margin=…&fg=…&bg=…) ──
  function applyParams() {
    let q
    try {
      q = new URLSearchParams(location.search)
    } catch (e) {
      return false
    }
    if (!q.has('text')) return false
    const text = q.get('text')
    if (typeof text === 'string' && text !== '') textEl.value = text

    const ec = (q.get('ec') || '').toUpperCase()
    if (hasOption(eccEl, ec)) eccEl.value = ec

    const size = parseInt(q.get('size'), 10)
    if (hasOption(sizeEl, String(size))) sizeEl.value = String(size)

    const margin = parseInt(q.get('margin'), 10)
    if (hasOption(marginEl, String(margin))) marginEl.value = String(margin)

    const fg = normHex(q.get('fg'))
    if (fg) fgEl.value = fg
    const bg = normHex(q.get('bg'))
    if (bg) bgEl.value = bg
    return true
  }

  // ── 시작 ──
  renderHist()
  applyParams() // 공유 링크로 들어오면 내용·옵션을 먼저 채운 뒤 한 번에 그린다.
  render()
})()
