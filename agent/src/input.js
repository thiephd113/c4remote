'use strict';
// Giả lập chuột / bàn phím bằng nut-js (libnut). Toạ độ nhận vào là 0..1 theo màn hình đang chia sẻ.
const { screen } = require('electron');
const { mouse, keyboard, Key, Button, Point } = require('@nut-tree-fork/nut-js');

mouse.config.autoDelayMs = 0;
mouse.config.mouseSpeed = 100000;
keyboard.config.autoDelayMs = 0;

const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';

// KeyboardEvent.code (trình duyệt) -> nut-js Key
const KEYMAP = {
  Escape: Key.Escape, Backquote: Key.Grave, Minus: Key.Minus, Equal: Key.Equal, Backspace: Key.Backspace,
  Tab: Key.Tab, BracketLeft: Key.LeftBracket, BracketRight: Key.RightBracket, Backslash: Key.Backslash,
  CapsLock: Key.CapsLock, Semicolon: Key.Semicolon, Quote: Key.Quote, Enter: Key.Return,
  ShiftLeft: Key.LeftShift, ShiftRight: Key.RightShift, Comma: Key.Comma, Period: Key.Period, Slash: Key.Slash,
  ControlLeft: Key.LeftControl, ControlRight: Key.RightControl, AltLeft: Key.LeftAlt, AltRight: Key.RightAlt,
  MetaLeft: Key.LeftSuper, MetaRight: Key.RightSuper, OSLeft: Key.LeftSuper, OSRight: Key.RightSuper,
  Space: Key.Space, ContextMenu: Key.Menu, IntlBackslash: Key.Backslash,
  PrintScreen: Key.Print, ScrollLock: Key.ScrollLock, Pause: Key.Pause,
  Insert: Key.Insert, Home: Key.Home, PageUp: Key.PageUp, Delete: Key.Delete, End: Key.End, PageDown: Key.PageDown,
  ArrowUp: Key.Up, ArrowDown: Key.Down, ArrowLeft: Key.Left, ArrowRight: Key.Right,
  NumLock: Key.NumLock, NumpadDivide: Key.Divide, NumpadMultiply: Key.Multiply, NumpadSubtract: Key.Subtract,
  NumpadAdd: Key.Add, NumpadEnter: Key.Enter, NumpadDecimal: Key.Decimal, NumpadEqual: Key.NumPadEqual,
  AudioVolumeMute: Key.AudioMute, AudioVolumeDown: Key.AudioVolDown, AudioVolumeUp: Key.AudioVolUp,
  MediaPlayPause: Key.AudioPlay, MediaStop: Key.AudioStop, MediaTrackPrevious: Key.AudioPrev, MediaTrackNext: Key.AudioNext,
};
for (let i = 0; i <= 9; i++) {
  KEYMAP[`Digit${i}`] = Key[`Num${i}`];
  KEYMAP[`Numpad${i}`] = Key[`NumPad${i}`];
}
for (let c = 65; c <= 90; c++) KEYMAP[`Key${String.fromCharCode(c)}`] = Key[String.fromCharCode(c)];
for (let i = 1; i <= 24; i++) KEYMAP[`F${i}`] = Key[`F${i}`];

const BUTTONS = { 0: Button.LEFT, 1: Button.MIDDLE, 2: Button.RIGHT };

// Hàng đợi tuần tự để giữ đúng thứ tự sự kiện
let chain = Promise.resolve();
function enqueue(fn) {
  chain = chain.then(fn).catch((e) => console.error('[input]', e && e.message));
  return chain;
}

function findDisplay(displayId) {
  const all = screen.getAllDisplays();
  return all.find((d) => String(d.id) === String(displayId)) || screen.getPrimaryDisplay();
}

function toScreenPoint(display, nx, ny) {
  const b = display.bounds; // DIP
  let x = b.x + Math.min(0.99999, Math.max(0, nx)) * b.width;
  let y = b.y + Math.min(0.99999, Math.max(0, ny)) * b.height;
  if (isWin) {
    // Windows: libnut dùng pixel vật lý (Electron chạy per-monitor DPI aware)
    const p = screen.dipToScreenPoint({ x, y });
    x = p.x;
    y = p.y;
  }
  return new Point(Math.round(x), Math.round(y));
}

const scrollAcc = new Map();
const downKeys = new Map(); // sid -> Set(code)
const downButtons = new Map(); // sid -> Set(b)

function handle(sid, displayId, m) {
  switch (m.t) {
    case 'mm': {
      const p = toScreenPoint(findDisplay(displayId), +m.x, +m.y);
      return enqueue(() => mouse.setPosition(p));
    }
    case 'md':
    case 'mu': {
      const btn = BUTTONS[m.b];
      if (btn === undefined) return;
      const set = downButtons.get(sid) || new Set();
      downButtons.set(sid, set);
      if (m.t === 'md') set.add(m.b);
      else set.delete(m.b);
      return enqueue(() => (m.t === 'md' ? mouse.pressButton(btn) : mouse.releaseButton(btn)));
    }
    case 'wh': {
      // Windows: đơn vị WHEEL_DELTA (120 = 1 nấc); macOS: pixel. Trình duyệt ~100px mỗi nấc.
      const k = isWin ? 1.2 : 1;
      const acc = scrollAcc.get(sid) || { x: 0, y: 0 };
      acc.x += (+m.dx || 0) * k;
      acc.y += (+m.dy || 0) * k;
      const sx = Math.trunc(acc.x);
      const sy = Math.trunc(acc.y);
      acc.x -= sx;
      acc.y -= sy;
      scrollAcc.set(sid, acc);
      return enqueue(async () => {
        if (sy > 0) await mouse.scrollDown(sy);
        else if (sy < 0) await mouse.scrollUp(-sy);
        if (sx > 0) await mouse.scrollRight(sx);
        else if (sx < 0) await mouse.scrollLeft(-sx);
      });
    }
    case 'kd':
    case 'ku': {
      let code = String(m.code || '');
      // Máy Mac nhận phím Windows: phím Win -> Cmd (nut-js LeftSuper = Cmd trên mac) — giữ nguyên
      const key = KEYMAP[code];
      if (key === undefined) return;
      const set = downKeys.get(sid) || new Set();
      downKeys.set(sid, set);
      if (m.t === 'kd') set.add(code);
      else set.delete(code);
      return enqueue(() => (m.t === 'kd' ? keyboard.pressKey(key) : keyboard.releaseKey(key)));
    }
    case 'text': {
      const s = String(m.s || '').slice(0, 2000);
      if (!s) return;
      return enqueue(() => keyboard.type(s));
    }
  }
}

// Nhả mọi phím/chuột còn giữ khi phiên kết thúc (tránh kẹt Ctrl/Shift)
function releaseSession(sid) {
  const keys = downKeys.get(sid);
  const btns = downButtons.get(sid);
  downKeys.delete(sid);
  downButtons.delete(sid);
  scrollAcc.delete(sid);
  if (keys) for (const code of keys) enqueue(() => keyboard.releaseKey(KEYMAP[code]));
  if (btns) for (const b of btns) enqueue(() => mouse.releaseButton(BUTTONS[b]));
}

module.exports = { handle, releaseSession, isMac };
