// Applied to every message before it reaches the model, and used again to drop
// any result that still looks like it carries a credential. Broad on purpose:
// hiding a harmless word costs little, sending a real secret cannot be undone.
const NAME = '(?:passwords?|passwd|passphrase|secret|token|credential|api[_-]?key|access[_-]?key|private[_-]?key|encryption[_-]?key|signature)[\\w-]{0,40}|(?<![a-z])(?:pass|pwd)|[\\w-]key'
const MARK = '(?:\\[\\w{1,20}\\])?["\'`*_\\]\\\\]{0,4}' // an index, quotes, Markdown and brackets after a name
const IS = '\\s{0,3}(?::\\s{0,3}[A-Za-z]{1,20}\\s{0,3}=|:=|=>|!?={1,3}|:)[*_]{0,3}\\s{0,20}(?:[|>][+-]?\\s{1,40})?' // also := => ===, a type, YAML's block marks
const QUOTED = '"[^"\\n]{4,}"|\'[^\'\\n]{4,}\''
// A bare value may have ordinary "key: " parts in front, as under a YAML parent. It ends where the name
// of another secret begins: taking that name along would leave its value behind.
const VALUE = `(?:${QUOTED}|(?:\\S{0,200}:\\s{1,40}){0,12}(?:${QUOTED}|(?:(?!(?:${NAME})${MARK}\\s{0,3}[:=])\\S){4,}))`

const PATTERNS = [
  /-----BEGIN[A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END[A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bgithub_pat_\w{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgl[a-z]{2,6}-[\w.-]{10,}/g,
  /\bsk-[\w-]{16,}/g,
  /\b[rs]k_(?:live|test)_\w{10,}/g,
  /\bAIza[\w-]{20,}|\bGOCSPX-[\w-]{10,}|\bya29\.[\w-]{10,}/g,
  /\bxox[a-z]-[\w%-]{8,}|\bxapp-[\w-]{10,}|\bhooks\.slack\.com\/\S+/g,
  /\bnpm_[A-Za-z0-9]{30,}|\bpypi-[\w-]{20,}|\bhf_[A-Za-z0-9]{30,}|\bdo[oprs]_v1_[0-9a-f]{40,}/g,
  /\btskey-[\w-]{8,}|\bSG\.[\w-]{10,}\.[\w-]{10,}|\bAGE-SECRET-KEY-1\w{20,}/g,
  // Whole header values, whatever the scheme.
  /\b(?:authorization|(?:set-)?cookie)["'`*]{0,3}\s{0,3}[:=][^\n]{4,}/gi,
  /\b(?:bearer|basic)\s+[\w.~+/=-]{12,}/gi,
  // https://user:password@host and https://token@host
  /(?<=:\/\/)(?:[^\s/@:]*:[^\s/@]+|[^\s/@:]{12,})(?=@)/g,
  /(?<=\s(?:-u|--user)[ =])["']?[^\s:]+:\S+/g,
  // NAME=value, "name": "value", **Name:** value, ?name=value, and a value on the next line.
  // No word boundary before the name, so DB_PASSWORD and X-Amz-Signature match as well.
  new RegExp(`(?:${NAME})${MARK}${IS}\\[[^\\]]{4,4000}\\]`, 'gi'),
  new RegExp(`(?:${NAME})${MARK}${IS}${VALUE}`, 'gi'),
  new RegExp(`\\bname["']?:\\s{0,3}["']?[\\w.-]{0,60}(?:${NAME})["']?[,\\s]{1,40}["']?value["']?${IS}${VALUE}`, 'gi'),
  new RegExp(`(?:${NAME})${MARK}:\\s{0,3}(?:\\n[ \\t]{0,20}-[ \\t]{1,3}[^\\n]{4,}){1,50}`, 'gi'),
  // define('DB_PASSWORD', 'value'), setPassword("value"), ENV API_TOKEN value, and Docker's "auth".
  new RegExp(`(?:${NAME})["'\`]?\\s{0,3}[,(]\\s{0,3}(?:${QUOTED})`, 'gi'),
  new RegExp(`\\b(?:ENV|ARG|export|setx?)\\s+\\w{0,40}(?:${NAME})\\s+${VALUE}`, 'gi'),
  /"auth"\s{0,3}:\s{0,3}"[^"\n]{4,}"/gi,
  new RegExp(`<[\\w:.-]{0,40}(?:${NAME})>[^<]{4,}`, 'gi'),
  new RegExp(`--[\\w-]{0,40}(?:${NAME})\\s{1,3}(?!-)${VALUE}`, 'gi'),
  new RegExp(`\\b(?:password|passwd|passphrase)\\s+is\\s+${VALUE}`, 'gi'),
  /\b(?:token|secret|key)\s+is\s+(?=\S*\d)\S{6,}/gi,
]

export const redact = (text) => PATTERNS.reduce((out, pattern) => out.replace(pattern, '[redacted]'), text)
export const hasSecret = (text) => redact(text) !== text
