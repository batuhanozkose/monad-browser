export type KeyDef = { key: string; code: string; keyCode: number; text?: string; location?: number; shiftKey?: string };

export const KEYS: Record<string, KeyDef> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Esc: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  Shift: { key: "Shift", code: "ShiftLeft", keyCode: 16, location: 1 },
  ShiftLeft: { key: "Shift", code: "ShiftLeft", keyCode: 16, location: 1 },
  ShiftRight: { key: "Shift", code: "ShiftRight", keyCode: 16, location: 2 },
  Control: { key: "Control", code: "ControlLeft", keyCode: 17, location: 1 },
  ControlLeft: { key: "Control", code: "ControlLeft", keyCode: 17, location: 1 },
  ControlRight: { key: "Control", code: "ControlRight", keyCode: 17, location: 2 },
  Alt: { key: "Alt", code: "AltLeft", keyCode: 18, location: 1 },
  AltLeft: { key: "Alt", code: "AltLeft", keyCode: 18, location: 1 },
  AltRight: { key: "Alt", code: "AltRight", keyCode: 18, location: 2 },
  Meta: { key: "Meta", code: "MetaLeft", keyCode: 91, location: 1 },
  MetaLeft: { key: "Meta", code: "MetaLeft", keyCode: 91, location: 1 },
  MetaRight: { key: "Meta", code: "MetaRight", keyCode: 92, location: 2 },
  CapsLock: { key: "CapsLock", code: "CapsLock", keyCode: 20 },
  Insert: { key: "Insert", code: "Insert", keyCode: 45 },
  "-": { key: "-", code: "Minus", keyCode: 189, text: "-", shiftKey: "_" },
  "_": { key: "_", code: "Minus", keyCode: 189, text: "_" },
  "=": { key: "=", code: "Equal", keyCode: 187, text: "=", shiftKey: "+" },
  "+": { key: "+", code: "Equal", keyCode: 187, text: "+" },
  "[": { key: "[", code: "BracketLeft", keyCode: 219, text: "[", shiftKey: "{" },
  "{": { key: "{", code: "BracketLeft", keyCode: 219, text: "{" },
  "]": { key: "]", code: "BracketRight", keyCode: 221, text: "]", shiftKey: "}" },
  "}": { key: "}", code: "BracketRight", keyCode: 221, text: "}" },
  "\\": { key: "\\", code: "Backslash", keyCode: 220, text: "\\", shiftKey: "|" },
  "|": { key: "|", code: "Backslash", keyCode: 220, text: "|" },
  ";": { key: ";", code: "Semicolon", keyCode: 186, text: ";", shiftKey: ":" },
  ":": { key: ":", code: "Semicolon", keyCode: 186, text: ":" },
  "'": { key: "'", code: "Quote", keyCode: 222, text: "'", shiftKey: '"' },
  '"': { key: '"', code: "Quote", keyCode: 222, text: '"' },
  ",": { key: ",", code: "Comma", keyCode: 188, text: ",", shiftKey: "<" },
  "<": { key: "<", code: "Comma", keyCode: 188, text: "<" },
  ".": { key: ".", code: "Period", keyCode: 190, text: ".", shiftKey: ">" },
  ">": { key: ">", code: "Period", keyCode: 190, text: ">" },
  "/": { key: "/", code: "Slash", keyCode: 191, text: "/", shiftKey: "?" },
  "?": { key: "?", code: "Slash", keyCode: 191, text: "?" },
  "`": { key: "`", code: "Backquote", keyCode: 192, text: "`", shiftKey: "~" },
  "~": { key: "~", code: "Backquote", keyCode: 192, text: "~" },
};
for (let i = 1; i <= 12; i++) KEYS[`F${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i };
const DIGIT_SHIFT = [")", "!", "@", "#", "$", "%", "^", "&", "*", "("];
for (let d = 0; d <= 9; d++) {
  KEYS[String(d)] = { key: String(d), code: `Digit${d}`, keyCode: 48 + d, text: String(d), shiftKey: DIGIT_SHIFT[d] };
  KEYS[DIGIT_SHIFT[d]] = { key: DIGIT_SHIFT[d], code: `Digit${d}`, keyCode: 48 + d, text: DIGIT_SHIFT[d] };
}

export function resolveKey(name: string): KeyDef | undefined {
  if (KEYS[name]) return KEYS[name];
  if (name.length === 1) {
    if (/[a-z]/i.test(name)) {
      const up = name.toUpperCase();
      return { key: name, code: `Key${up}`, keyCode: up.charCodeAt(0), text: name, shiftKey: up };
    }
    return { key: name, code: "", keyCode: name.charCodeAt(0), text: name };
  }
  return undefined;
}

export function modifierBit(name: string): number {
  switch (name.toLowerCase()) {
    case "alt": case "option": return 1;
    case "ctrl": case "control": return 2;
    case "meta": case "cmd": case "command": return 4;
    case "shift": return 8;
    case "mod": case "controlormeta": return process.platform === "darwin" ? 4 : 2;
    default: throw new Error(`unknown modifier: ${name}`);
  }
}

export function modifierKeyName(bit: number): string | undefined {
  if (bit === 1) return "Alt";
  if (bit === 2) return "Control";
  if (bit === 4) return "Meta";
  if (bit === 8) return "Shift";
  return undefined;
}
