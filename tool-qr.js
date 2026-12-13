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
  const histEl = $('qr-hist')
  const histEmpty = $('qr-hist-empty')
  const buttons = [copyBtn, pngBtn, svgBtn]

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
    btn.textContent = ok ? M.copied || label : label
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

  // ── 시작 ──
  renderHist()
  render()
})()
