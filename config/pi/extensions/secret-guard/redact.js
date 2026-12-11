import { basename } from "node:path";

const ENV_REF_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
const CONFIG_RE = /^(?:\.env(?:\.[\s\S]*)?|\.(?:npm|pypi)rc|[\s\S]+\.(?:cfg|conf|config|ini|json[cl]?|properties|toml|xml|ya?ml))$/;
const ALWAYS_RULES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED:private-key]"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}\b/gi, "$1[REDACTED]"],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^:\s/@]*):[^@\s/]+@/gi, "$1:[REDACTED]@"],
  [/\b(?:sk-(?:ant|proj|svcacct)-[\w-]{20,}|sk-[a-zA-Z0-9]{20,}|github_pat_\w{22,}|(?:gh[pous]|npm)_[a-zA-Z0-9]{36,}|glpat-[\w-]{20,}|xox[bp]-[\w-]{10,}|AIza[\w-]{35})(?![\w-])/g, "[REDACTED]"],
];
const ENV_RE = /(^[ \t]*(?:export[ \t]+)?[A-Z][A-Z0-9_]*(?:_KEY|_TOKEN|_SECRET|_PASSWORD|_CREDENTIALS?)[ \t]*=[ \t]*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s#"']+)/gm;
// Match config keys with vendor prefixes/suffixes; exclude words extended by a letter (e.g. tokenizer, max_tokens).
const KEY = String.raw`[\w.-]*(?:password|passwd|pwd|secret|token|api[_-]?key)(?![a-z])[\w.-]*`;
const LINE_PREFIX = String.raw`^[ \t-]*${KEY}[ \t]*[:=][ \t]*`;
const QUOTED_VAL = String.raw`(["'\x60])[^"'\x60\n]{6,}\3`;
const GENERIC_RULES = [
  new RegExp(String.raw`(["']${KEY}["']\s*:\s*)(${QUOTED_VAL})`, "gi"),
  new RegExp(String.raw`(${LINE_PREFIX})(${QUOTED_VAL})`, "gim"),
  new RegExp(String.raw`(${LINE_PREFIX})(\$\{[^}\r\n]+\}[^\s,#}\]\["'\x60]*|[^\s,#}\]\["'\x60]{6,})`, "gim"),
];

const scrubField = (_, prefix, value) => {
  const q = "'\x60\"".includes(value[0]) && value.at(-1) === value[0] ? value[0] : "";
  return ENV_REF_RE.test(q ? value.slice(1, -1) : value) ? prefix + value : `${prefix}${q}[REDACTED]${q}`;
};

export const isConfigLikePath = (filePath) =>
  typeof filePath === "string" && CONFIG_RE.test(basename(filePath).toLowerCase());

export function scrubOutput(text, { envAssignments = false, genericFields = false } = {}) {
  let out = ALWAYS_RULES.reduce((s, [re, rep]) => s.replace(re, rep), text);
  if (envAssignments) out = out.replace(ENV_RE, scrubField);
  if (genericFields) out = GENERIC_RULES.reduce((s, re) => s.replace(re, scrubField), out);
  return out;
}
