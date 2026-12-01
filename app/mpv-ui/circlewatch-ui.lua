-- CircleWatch's controls inside mpv's player window.
-- Replaces mpv's stock control bar with one that matches the app: a soft gradient, a slim
-- accent scrubber, round translucent buttons, the room's sync status, chat (bubbles, and typing
-- with T or the chat button) and the start countdown.
--
-- Pause and jumps made here go through mpv as usual, so CircleWatch's player.js still sees
-- them and shares them with the whole room. The app sends the room's state with
--   script-message circlewatch-view <json>   and   script-message circlewatch-toast <text>
-- and a typed chat message goes back as the property user-data/circlewatch/chat ("<n>\n<text>").

local utils = require 'mp.utils'
local msg = require 'mp.msg'
local hasInput, input = pcall(require, 'mp.input') -- typing a chat message (mpv 0.39+)

local FONT = 'Segoe UI'
local IDLE_SECS = 2.5
local TICK = 0.05

-- Colours (ASS colours are BBGGRR).
local C = {
  text = 'F0EDED',     -- #ededf0
  muted = 'A69A9A',    -- #9a9aa6
  faint = '7A6E6E',    -- #6e6e7a
  accent = 'FFA68F',   -- #8fa6ff
  accentHover = 'FFB8A6', -- #a6b8ff
  onAccent = '140B0A', -- #0a0b14
  white = 'FFFFFF',
  black = '000000',
  surface = '181414',  -- #141418
  green = 'A8E27E',    -- #7ee2a8
  amber = '4BB8F5',    -- #f5b84b
  live = '807CFF',     -- #ff7c80
  liveDot = '5C5CFF',  -- #ff5c5c
}

local overlay = mp.create_osd_overlay('ass-events')

local st = {
  pos = 0, dur = 0, paused = true, volume = 100, muted = false, cacheTime = nil,
  buffering = false, fullscreen = false, title = '',
}
local view = nil          -- the room's state from the app
local chatSeen = nil      -- chat messages already shown
local chats = {}          -- { {name, text, color, t} }
local toast = nil         -- { text, t }

local mx, my = -1, -1
local lastMove = -100
local vis = 1             -- 0..1 fade of the controls
local hits = {}           -- clickable areas from the last drawing
local scrub = nil         -- scrubber geometry
local vol = nil           -- volume slider geometry
local dragScrub = nil     -- position (s) while dragging the scrubber
local dragVol = false
local inputOn = false
local panels = {}         -- areas of the visible bars (mouse there = keep showing)

local function now() return mp.get_time() end

-- ---------- small helpers ----------

local function clamp(v, a, b) if v < a then return a elseif v > b then return b end return v end
local function r(v) return math.floor(v + 0.5) end

local function fmtTime(s)
  if not s or s ~= s or s < 0 then s = 0 end
  s = math.floor(s)
  local h = math.floor(s / 3600)
  local m = math.floor((s % 3600) / 60)
  local sec = s % 60
  if h > 0 then return string.format('%d:%02d:%02d', h, m, sec) end
  return string.format('%d:%02d', m, sec)
end

local function esc(s)
  s = tostring(s or ''):gsub('[\r\n]+', ' ')
  s = s:gsub('\\', '\\\239\187\160'):gsub('{', '\\{'):gsub('}', '\\}')
  return s
end

local function ulen(s)
  local _, n = tostring(s or ''):gsub('[^\128-\191]', '')
  return n
end

-- Rough text width (libass can't measure for us); generous pill padding hides the error.
local function textW(s, size) return ulen(s) * size * 0.52 end

local function cssToAss(css, fallback)
  if type(css) == 'string' then
    local rr, gg, bb = css:match('^#(%x%x)(%x%x)(%x%x)')
    if rr then return (bb .. gg .. rr):upper() end
  end
  return fallback
end

-- Alpha with the controls' fade applied. a: 0 = solid .. 255 = invisible.
local function A(a, fade)
  local f = fade == false and 1 or vis
  local v = 255 - (255 - a) * f
  return string.format('%02X', clamp(r(v), 0, 255))
end

-- ---------- drawing ----------

local out = {}
local function push(s) out[#out + 1] = s end

local function shape(color, alpha, path, extra)
  push(string.format('{\\an7\\pos(0,0)\\bord0\\shad0\\1c&H%s&\\1a&H%s&%s\\p1}%s{\\p0}', color, alpha, extra or '', path))
end

local function outline(color, alpha, width, path)
  push(string.format('{\\an7\\pos(0,0)\\bord%.1f\\shad0\\1a&HFF&\\3c&H%s&\\3a&H%s&\\p1}%s{\\p0}', width, color, alpha, path))
end

local function rrectPath(x, y, w, h, rad)
  rad = math.min(rad, w / 2, h / 2)
  local k = rad * 0.4477
  x, y, w, h = r(x), r(y), r(w), r(h)
  return string.format(
    (('m %d %d l %d %d b %d %d %d %d %d %d l %d %d b %d %d %d %d %d %d l %d %d b %d %d %d %d %d %d l %d %d b %d %d %d %d %d %d'):gsub('%%d', '%%.0f')),
    x + rad, y, x + w - rad, y,
    x + w - k, y, x + w, y + k, x + w, y + rad,
    x + w, y + h - rad,
    x + w, y + h - k, x + w - k, y + h, x + w - rad, y + h,
    x + rad, y + h,
    x + k, y + h, x, y + h - k, x, y + h - rad,
    x, y + rad,
    x, y + k, x + k, y, x + rad, y)
end

local function circlePath(cx, cy, rad) return rrectPath(cx - rad, cy - rad, rad * 2, rad * 2, rad) end

local function polyPath(pts)
  local p = string.format('m %d %d', r(pts[1][1]), r(pts[1][2]))
  for i = 2, #pts do p = p .. string.format(' l %d %d', r(pts[i][1]), r(pts[i][2])) end
  return p
end

local function text(x, y, an, size, color, alpha, s, bold)
  push(string.format('{\\an%d\\pos(%d,%d)\\fn%s\\fs%d\\b%d\\bord0\\shad0\\1c&H%s&\\1a&H%s&}%s',
    an, r(x), r(y), FONT, r(size), bold and 1 or 0, color, alpha, s))
end

-- Icons are drawn on a 24-unit grid (like the guests' SVG icons), centred on (cx, cy).
local function icon(name, cx, cy, size, color, alpha)
  local k = size / 24
  local ox, oy = cx - 12 * k, cy - 12 * k
  local function P(pts)
    local t = {}
    for i, p in ipairs(pts) do t[i] = { ox + p[1] * k, oy + p[2] * k } end
    return polyPath(t)
  end
  local function line(x1, y1, x2, y2, w)
    local dx, dy = x2 - x1, y2 - y1
    local len = math.sqrt(dx * dx + dy * dy)
    local nx, ny = -dy / len * w / 2, dx / len * w / 2
    shape(color, alpha, P({ { x1 + nx, y1 + ny }, { x2 + nx, y2 + ny }, { x2 - nx, y2 - ny }, { x1 - nx, y1 - ny } }))
  end
  local function arc(rad, w, a0, a1)
    local pts, n = {}, 10
    for i = 0, n do
      local a = math.rad(a0 + (a1 - a0) * i / n)
      pts[#pts + 1] = { 12 + 0.5 + math.cos(a) * (rad + w / 2), 12 + math.sin(a) * (rad + w / 2) }
    end
    for i = n, 0, -1 do
      local a = math.rad(a0 + (a1 - a0) * i / n)
      pts[#pts + 1] = { 12 + 0.5 + math.cos(a) * (rad - w / 2), 12 + math.sin(a) * (rad - w / 2) }
    end
    shape(color, alpha, P(pts))
  end

  if name == 'play' then
    shape(color, alpha, P({ { 8, 4.8 }, { 19.5, 12 }, { 8, 19.2 } }))
  elseif name == 'pause' then
    shape(color, alpha, rrectPath(ox + 6.5 * k, oy + 5 * k, 3.6 * k, 14 * k, 1.2 * k))
    shape(color, alpha, rrectPath(ox + 13.9 * k, oy + 5 * k, 3.6 * k, 14 * k, 1.2 * k))
  elseif name == 'fullscreen' or name == 'exit-fullscreen' then
    local t = 2
    local corners = name == 'fullscreen'
      and { { 4, 4, 1, 1 }, { 20, 4, -1, 1 }, { 4, 20, 1, -1 }, { 20, 20, -1, -1 } }
      or { { 9.5, 9.5, -1, -1 }, { 14.5, 9.5, 1, -1 }, { 9.5, 14.5, -1, 1 }, { 14.5, 14.5, 1, 1 } }
    for _, c in ipairs(corners) do
      local x, y, sx, sy = c[1], c[2], c[3], c[4]
      local L = 5.5
      shape(color, alpha, P({
        { x, y }, { x + sx * L, y }, { x + sx * L, y + sy * t }, { x + sx * t, y + sy * t },
        { x + sx * t, y + sy * L }, { x, y + sy * L },
      }))
    end
  elseif name == 'chat' then
    outline(color, alpha, 1.8 * k, rrectPath(ox + 3.5 * k, oy + 4.5 * k, 17 * k, 12.5 * k, 3.5 * k))
    shape(color, alpha, P({ { 7.5, 16.4 }, { 11.5, 16.4 }, { 7.2, 20.2 } }))
  elseif name == 'close' then
    line(6.5, 6.5, 17.5, 17.5, 2.1)
    line(17.5, 6.5, 6.5, 17.5, 2.1)
  elseif name == 'volume' or name == 'muted' then
    shape(color, alpha, P({ { 3, 9 }, { 7, 9 }, { 12, 4.8 }, { 12, 19.2 }, { 7, 15 }, { 3, 15 } }))
    if name == 'muted' then
      line(15.5, 9.5, 20.5, 14.5, 2)
      line(20.5, 9.5, 15.5, 14.5, 2)
    else
      arc(4, 2, -48, 48)
      arc(8, 2, -52, 52)
    end
  elseif name == 'subs' then
    outline(color, alpha, 1.8 * k, rrectPath(ox + 3 * k, oy + 5.5 * k, 18 * k, 13 * k, 2.5 * k))
    shape(color, alpha, rrectPath(ox + 6.5 * k, oy + 12 * k, 4.5 * k, 2 * k, 1 * k))
    shape(color, alpha, rrectPath(ox + 13 * k, oy + 12 * k, 4.5 * k, 2 * k, 1 * k))
    shape(color, alpha, rrectPath(ox + 6.5 * k, oy + 15 * k, 8 * k, 1.8 * k, 0.9 * k))
  elseif name == 'back10' or name == 'fwd10' then
    local fwd = name == 'fwd10'
    -- an almost-closed ring with an arrow head, and "10" inside
    if fwd then
      arc(9, 1.8, -60, 215)
      shape(color, alpha, P({ { 16.4, 0.8 }, { 22.2, 4.6 }, { 16.2, 8.6 } }))
    else
      arc(9, 1.8, -35, 240)
      shape(color, alpha, P({ { 8.6, 0.8 }, { 2.8, 4.6 }, { 8.8, 8.6 } }))
    end
    push(string.format('{\\an5\\pos(%d,%d)\\fn%s\\fs%d\\b1\\bord0\\shad0\\1c&H%s&\\1a&H%s&}10',
      r(cx + 0.5 * k), r(cy + 0.6 * k), FONT, r(9.5 * k), color, alpha))
  end
end

-- A round translucent button, like the guests' .live-btn.
local function button(id, cx, cy, size, iconName, opts)
  opts = opts or {}
  local hover = mx >= cx - size / 2 and mx <= cx + size / 2 and my >= cy - size / 2 and my <= cy + size / 2
  local rad = size / 2
  if opts.primary then
    shape(hover and C.accentHover or C.accent, A(0), circlePath(cx, cy, rad))
  else
    shape(C.white, A(hover and 214 or 235), circlePath(cx, cy, rad))
    outline(C.white, A(225), math.max(1, size / 44), circlePath(cx, cy, rad))
  end
  icon(iconName, cx + (opts.nudge or 0), cy, size * (opts.iconScale or 0.46), opts.primary and C.onAccent or C.text, A(0))
  hits[#hits + 1] = { x = cx - rad, y = cy - rad, w = size, h = size, id = id }
end

local function pill(x, y, h, label, size, dotColor, textColor, anchorRight)
  local padL = dotColor and h * 0.42 + 14 or h * 0.42
  local w = padL + textW(label, size) + h * 0.42
  if anchorRight then x = x - w end
  shape(C.black, A(110), rrectPath(x, y, w, h, h / 2))
  outline(C.white, A(230), 1, rrectPath(x, y, w, h, h / 2))
  if dotColor then
    shape(dotColor, A(0), circlePath(x + h * 0.42 + 3, y + h / 2, h * 0.14))
  end
  text(x + padL, y + h / 2, 4, size, textColor, A(0), esc(label), true)
  return w
end

-- Vertical shade made of thin strips (ASS has no gradients). fromTop: dark at the top edge.
local function shade(y, h, maxAlphaOpaque, fromTop)
  local W = st.osdW
  local n = math.max(8, math.floor(h / 3))
  local edges = {}
  for i = 0, n do edges[i] = r(y + h * i / n) end
  for i = 0, n - 1 do
    local y0, y1 = edges[i], edges[i + 1]
    if y1 > y0 then
      local mid = (i + 0.5) / n                -- 0 = top of the strip area .. 1 = bottom
      local t = fromTop and mid or (1 - mid)   -- 0 at the dark edge .. 1 at the clear edge
      local strength = (1 - t) ^ 1.7
      local a = 255 - maxAlphaOpaque * strength
      shape(C.black, A(a), string.format('m 0 %d l %d %d l %d %d l 0 %d', y0, r(W), y0, r(W), y1, y1))
    end
  end
end

-- ---------- the whole screen ----------

local function roomStatus()
  if not view then return nil end
  if view.connected == false then return 'Reconnecting…', C.amber end
  local total = tonumber(view.total) or 0
  local inSync = tonumber(view.inSync) or 0
  if total <= 1 then return 'Watching alone', C.muted end
  if inSync >= total then return string.format('All %d in sync', total), C.green end
  return string.format('%d of %d in sync', inSync, total), C.amber
end

local function render()
  local W, H = mp.get_osd_size()
  if not W or W <= 0 or H <= 0 then return end
  st.osdW, st.osdH = W, H
  out, hits, panels = {}, {}, {}
  scrub, vol = nil, nil
  local s = clamp(H / 1000, 0.8, 2.4) -- scale with the window
  local pad = 28 * s
  local t = now()

  if vis > 0.01 then
    -- Shades behind the bars.
    shade(0, 120 * s, 150, true)
    shade(H - 190 * s, 190 * s, 215, false)
    panels[#panels + 1] = { x = 0, y = 0, w = W, h = 84 * s }
    panels[#panels + 1] = { x = 0, y = H - 130 * s, w = W, h = 130 * s }

    -- Top bar: title, status pills, close.
    local topY = pad + 6 * s
    local title = st.title ~= '' and st.title or ''
    if view and view.title and view.title ~= '' then title = view.title end
    local btn = 40 * s
    button('close', W - pad - btn / 2, topY + 2 * s, btn, 'close')
    local right = W - pad - btn - 12 * s
    if view then
      button('chat', right - btn / 2, topY + 2 * s, btn, 'chat', { iconScale = 0.5 })
      right = right - btn - 12 * s
    end
    local ph = 30 * s
    local statusText, statusColor = roomStatus()
    if statusText then
      right = right - pill(right, topY + 2 * s - ph / 2, ph, statusText, 13.5 * s, statusColor, C.text, true) - 10 * s
    end
    if view and view.live then
      right = right - pill(right, topY + 2 * s - ph / 2, ph, 'LIVE', 12.5 * s, C.liveDot, C.live, true) - 10 * s
    end
    -- Title, cut to the space left.
    local fs = 19 * s
    local maxChars = math.floor((right - pad - 12 * s) / (fs * 0.54))
    if ulen(title) > maxChars and maxChars > 3 then
      local cut, n = '', 0
      for ch in title:gmatch('[%z\1-\127\194-\244][\128-\191]*') do
        n = n + 1
        if n > maxChars - 1 then break end
        cut = cut .. ch
      end
      title = cut .. '…'
    end
    if maxChars > 3 then text(pad, topY + 2 * s, 4, fs, C.text, A(0), esc(title), true) end

    -- Scrubber.
    local rowY = H - pad - 24 * s
    local trackY = rowY - 46 * s
    local tx, tw = pad, W - pad * 2
    local overTrack = my >= trackY - 14 * s and my <= trackY + 14 * s and mx >= tx - 6 * s and mx <= tx + tw + 6 * s
    local active = overTrack or dragScrub ~= nil
    local th = (active and 6 or 4) * s
    local dur = st.dur or 0
    local pos = dragScrub or st.pos or 0
    local frac = dur > 0 and clamp(pos / dur, 0, 1) or 0
    shape(C.white, A(212), rrectPath(tx, trackY - th / 2, tw, th, th / 2))
    if dur > 0 and st.cacheTime and st.cacheTime > pos then
      local cf = clamp(st.cacheTime / dur, 0, 1)
      shape(C.white, A(175), rrectPath(tx, trackY - th / 2, tw * cf, th, th / 2))
    end
    if frac > 0 then shape(C.accent, A(0), rrectPath(tx, trackY - th / 2, math.max(th, tw * frac), th, th / 2)) end
    local knob = (active and 8 or 6) * s
    shape(C.black, A(150), circlePath(tx + tw * frac, trackY + 1 * s, knob + 1.5 * s))
    shape('FFF2EE', A(0), circlePath(tx + tw * frac, trackY, knob))
    scrub = { x = tx, y = trackY - 14 * s, w = tw, h = 28 * s }
    if active and dur > 0 then
      local hx = dragScrub and (tx + tw * frac) or clamp(mx, tx, tx + tw)
      local hp = dragScrub or ((hx - tx) / tw * dur)
      local label = fmtTime(hp)
      local lw = textW(label, 14 * s) + 22 * s
      local lh = 28 * s
      local lx = clamp(hx - lw / 2, tx, tx + tw - lw)
      shape(C.surface, A(18), rrectPath(lx, trackY - 22 * s - lh, lw, lh, 8 * s))
      text(lx + lw / 2, trackY - 22 * s - lh / 2, 5, 14 * s, C.text, A(0), label, true)
    end

    -- Controls row.
    local x = pad + 26 * s
    button('toggle', x, rowY, 52 * s, st.paused and 'play' or 'pause', { primary = true, nudge = st.paused and 1.5 * s or 0, iconScale = 0.44 })
    x = x + 26 * s + 14 * s + 20 * s
    button('back10', x, rowY, 40 * s, 'back10', { iconScale = 0.5 })
    x = x + 20 * s + 8 * s + 20 * s
    button('fwd10', x, rowY, 40 * s, 'fwd10', { iconScale = 0.5 })
    x = x + 20 * s + 16 * s
    local nowTxt = fmtTime(pos)
    push(string.format('{\\an4\\pos(%d,%d)\\fn%s\\fs%d\\b1\\bord0\\shad0\\1c&H%s&\\1a&H%s&}%s{\\b0\\1c&H%s&}  /  %s',
      r(x), r(rowY), FONT, r(15 * s), C.text, A(0), nowTxt, C.faint, fmtTime(dur)))

    -- Right side: subtitles, volume, full screen.
    local rx = W - pad - 20 * s
    button('fullscreen', rx, rowY, 40 * s, st.fullscreen and 'exit-fullscreen' or 'fullscreen', { iconScale = 0.46 })
    rx = rx - 20 * s - 18 * s
    local vw = 96 * s
    local vx = rx - vw
    local vfrac = st.muted and 0 or clamp((st.volume or 0) / 100, 0, 1)
    local vth = 4 * s
    shape(C.white, A(205), rrectPath(vx, rowY - vth / 2, vw, vth, vth / 2))
    if vfrac > 0 then shape(C.text, A(0), rrectPath(vx, rowY - vth / 2, math.max(vth, vw * vfrac), vth, vth / 2)) end
    local overVol = my >= rowY - 12 * s and my <= rowY + 12 * s and mx >= vx - 6 * s and mx <= vx + vw + 6 * s
    shape('FFF2EE', A(0), circlePath(vx + vw * vfrac, rowY, ((overVol or dragVol) and 7 or 5.5) * s))
    vol = { x = vx, y = rowY - 14 * s, w = vw, h = 28 * s }
    rx = vx - 10 * s - 20 * s
    button('mute', rx, rowY, 40 * s, (st.muted or (st.volume or 0) == 0) and 'muted' or 'volume', { iconScale = 0.5 })
    rx = rx - 20 * s - 8 * s - 20 * s
    button('subs', rx, rowY, 40 * s, 'subs', { iconScale = 0.5 })
  end

  -- Chat bubbles (like the guests' live chat), above the bar or at the bottom when it's hidden.
  local live = {}
  for _, c in ipairs(chats) do if t - c.t < 8 then live[#live + 1] = c end end
  chats = live
  if #chats > 0 then
    local fs = 15 * s
    local by = (vis > 0.01 and (H - 150 * s - 40 * s * (1 - vis)) or (H - pad)) - 0 * s
    local bh = 32 * s
    for i = #chats, math.max(1, #chats - 3), -1 do
      local c = chats[i]
      local age = t - c.t
      local fa = age > 6.4 and clamp((age - 6.4) / 1.6, 0, 1) or 0
      local label = c.name .. '  ' .. c.text
      local maxW = math.min(W * 0.6, 640 * s)
      local w = math.min(maxW, textW(label, fs) + 28 * s)
      by = by - bh
      shape(C.black, string.format('%02X', r(100 + 155 * fa)), rrectPath(pad, by, w, bh, 10 * s))
      local maxChars = math.floor((maxW - 28 * s) / (fs * 0.52))
      local body = c.text
      if ulen(c.name) + 2 + ulen(body) > maxChars then
        local keep = math.max(1, maxChars - ulen(c.name) - 3)
        local cut, n = '', 0
        for ch in body:gmatch('[%z\1-\127\194-\244][\128-\191]*') do
          n = n + 1
          if n > keep then break end
          cut = cut .. ch
        end
        body = cut .. '…'
      end
      local ta = string.format('%02X', r(255 * fa))
      push(string.format('{\\an4\\pos(%d,%d)\\fn%s\\fs%d\\bord0\\shad0\\b1\\1c&H%s&\\1a&H%s&}%s  {\\b0\\1c&H%s&}%s',
        r(pad + 13 * s), r(by + bh / 2), FONT, r(fs), c.color, ta, esc(c.name), C.text, esc(body)))
      by = by - 6 * s
    end
  end

  -- Countdown before the movie starts.
  if view and view.countdown then
    local cx, cy = W / 2, H / 2
    shape(C.black, '60', circlePath(cx, cy, 92 * s))
    outline(C.accent, '40', 3 * s, circlePath(cx, cy, 92 * s))
    text(cx, cy, 5, 110 * s, C.text, '00', esc(view.countdown), true)
    text(cx, cy + 128 * s, 5, 18 * s, C.muted, '00', 'Starting for everyone', false)
  elseif st.buffering then
    local label = 'Buffering…'
    local w = textW(label, 15 * s) + 34 * s
    shape(C.surface, '1A', rrectPath(W / 2 - w / 2, H / 2 - 20 * s, w, 40 * s, 20 * s))
    text(W / 2, H / 2, 5, 15 * s, C.text, '00', label, true)
  end

  -- Short messages (who paused, subtitles, …).
  if toast and t - toast.t < 2.6 then
    local fs = 15 * s
    local w = textW(toast.text, fs) + 40 * s
    local h = 44 * s
    local y = H * 0.42 - h / 2
    shape(C.surface, '14', rrectPath(W / 2 - w / 2, y, w, h, 14 * s))
    outline(C.white, 'E6', 1, rrectPath(W / 2 - w / 2, y, w, h, 14 * s))
    text(W / 2, y + h / 2, 5, fs, C.text, '00', esc(toast.text), false)
  else
    toast = nil
  end

  overlay.res_x, overlay.res_y = W, H
  overlay.data = table.concat(out, '\n')
  overlay:update()
end

-- ---------- showing and hiding ----------

local function overPanel()
  for _, p in ipairs(panels) do
    if mx >= p.x and mx <= p.x + p.w and my >= p.y and my <= p.y + p.h then return true end
  end
  return false
end

local function wantVisible()
  if st.paused or dragScrub or dragVol then return true end
  if now() - lastMove < IDLE_SECS then return true end
  return mx >= 0 and overPanel()
end

local inputBindings -- defined below

local function updateInput()
  local want = vis > 0.5 and mx >= 0 and overPanel()
  if want == inputOn then return end
  inputOn = want
  if want then mp.enable_key_bindings('cw-input', 'allow-hide-cursor')
  else mp.disable_key_bindings('cw-input') end
end

-- ---------- actions ----------

local function seekTo(seconds)
  if not st.dur or st.dur <= 0 then return end
  mp.commandv('seek', tostring(clamp(seconds, 0, st.dur - 0.1)), 'absolute+exact')
end

local function setVolumeAt(x)
  if not vol then return end
  local v = clamp((x - vol.x) / vol.w, 0, 1) * 100
  mp.set_property_number('volume', math.floor(v + 0.5))
  if st.muted and v > 0 then mp.set_property_bool('mute', false) end
end

local function showToast(textValue)
  toast = { text = tostring(textValue), t = now() }
end

-- Typing a chat message: mpv's input line at the bottom; Enter sends it to the room.
local chatSent = 0
local function openChat()
  if not view then return end
  if not hasInput then showToast('Chat from the CircleWatch window'); return end
  input.get({
    prompt = 'Message:',
    submit = function(textValue)
      textValue = tostring(textValue or ''):gsub('^%s+', ''):gsub('%s+$', '')
      if textValue ~= '' then
        chatSent = chatSent + 1
        mp.set_property('user-data/circlewatch/chat', chatSent .. '\n' .. textValue)
      end
      input.terminate()
    end,
  })
end

local function cycleSubs()
  mp.commandv('cycle', 'sub')
  mp.add_timeout(0.15, function()
    local sid = mp.get_property('sid')
    if not sid or sid == 'no' or sid == 'false' then showToast('Subtitles off'); return end
    local title = mp.get_property('current-tracks/sub/title')
    local lang = mp.get_property('current-tracks/sub/lang')
    showToast('Subtitles: ' .. (title or lang or ('track ' .. sid)))
  end)
end

local function hitAt(x, y)
  for i = #hits, 1, -1 do
    local h = hits[i]
    if x >= h.x and x <= h.x + h.w and y >= h.y and y <= h.y + h.h then return h.id end
  end
  return nil
end

local function onDown()
  mx, my = mp.get_mouse_pos()
  lastMove = now()
  if scrub and mx >= scrub.x - 6 and mx <= scrub.x + scrub.w + 6 and my >= scrub.y and my <= scrub.y + scrub.h and st.dur > 0 then
    dragScrub = clamp((mx - scrub.x) / scrub.w, 0, 1) * st.dur
  elseif vol and mx >= vol.x - 6 and mx <= vol.x + vol.w + 6 and my >= vol.y and my <= vol.y + vol.h then
    dragVol = true
    setVolumeAt(mx)
  else
    local id = hitAt(mx, my)
    if id == 'toggle' then mp.commandv('cycle', 'pause')
    elseif id == 'back10' then mp.commandv('seek', '-10', 'relative+exact')
    elseif id == 'fwd10' then mp.commandv('seek', '10', 'relative+exact')
    elseif id == 'fullscreen' then mp.commandv('cycle', 'fullscreen')
    elseif id == 'mute' then mp.commandv('cycle', 'mute')
    elseif id == 'subs' then cycleSubs()
    elseif id == 'chat' then openChat()
    elseif id == 'close' then mp.commandv('quit')
    end
  end
  render()
end

local function onUp()
  if dragScrub then
    local target = dragScrub
    dragScrub = nil
    seekTo(target)
  end
  dragVol = false
  render()
end

local function onMove()
  mx, my = mp.get_mouse_pos()
  lastMove = now()
  if dragScrub and scrub then dragScrub = clamp((mx - scrub.x) / scrub.w, 0, 1) * st.dur end
  if dragVol then setVolumeAt(mx) end
  updateInput()
end

local function onLeave()
  mx, my = -1, -1
  if not dragScrub and not dragVol then lastMove = -100 end
  updateInput()
end

local function wheel(delta)
  local v = clamp((st.volume or 0) + delta, 0, 100)
  mp.set_property_number('volume', v)
end

mp.add_key_binding('t', 'cw-chat', openChat)

mp.set_key_bindings({
  { 'mouse_move', onMove },
  { 'mouse_leave', onLeave },
}, 'cw-move', 'force')
mp.enable_key_bindings('cw-move', 'allow-vo-dragging+allow-hide-cursor')

mp.set_key_bindings({
  { 'mbtn_left', onUp, onDown },
  { 'mbtn_left_dbl', function() end },
  { 'wheel_up', function() wheel(5) end },
  { 'wheel_down', function() wheel(-5) end },
}, 'cw-input', 'force')

-- ---------- state from mpv and from the room ----------

local function prop(name, kind, fn)
  mp.observe_property(name, kind, function(_, v) fn(v) end)
end
prop('time-pos', 'number', function(v) st.pos = v or 0 end)
prop('duration', 'number', function(v) st.dur = v or 0 end)
prop('pause', 'bool', function(v) st.paused = v and true or false; lastMove = now() end)
prop('volume', 'number', function(v) st.volume = v or 0 end)
prop('mute', 'bool', function(v) st.muted = v and true or false end)
prop('demuxer-cache-time', 'number', function(v) st.cacheTime = v end)
prop('paused-for-cache', 'bool', function(v) st.buffering = v and true or false end)
prop('fullscreen', 'bool', function(v) st.fullscreen = v and true or false end)
prop('media-title', 'string', function(v) st.title = (v or ''):gsub('%.[%w]+$', '') end)
prop('osd-dimensions', 'native', function() render() end)
prop('seeking', 'bool', function(v) if v then lastMove = now() end end)

mp.register_script_message('circlewatch-view', function(json)
  local v = utils.parse_json(json or '')
  if type(v) ~= 'table' then return end
  -- New chat messages become bubbles (but not the history from before the player opened).
  local n = tonumber(v.chatCount) or 0
  if chatSeen ~= nil and n > chatSeen and type(v.chatLast) == 'table' then
    local c = v.chatLast
    chats[#chats + 1] = {
      name = tostring(c.name or ''), text = tostring(c.text or ''),
      color = cssToAss(c.color, C.blue or C.accent), t = now(),
    }
  end
  chatSeen = n
  view = v
end)

mp.register_script_message('circlewatch-toast', function(textValue)
  if textValue and textValue ~= '' then showToast(textValue) end
end)

-- ---------- the loop ----------

mp.add_periodic_timer(TICK, function()
  local target = wantVisible() and 1 or 0
  if vis ~= target then
    local step = TICK / (target > vis and 0.15 or 0.35)
    vis = target > vis and math.min(1, vis + step) or math.max(0, vis - step)
  end
  updateInput()
  if vis > 0 or #chats > 0 or toast or (view and view.countdown) or st.buffering then
    render()
  elseif overlay.data ~= '' then
    overlay.data = ''
    overlay:update()
  end
end)

msg.verbose('CircleWatch controls loaded')
