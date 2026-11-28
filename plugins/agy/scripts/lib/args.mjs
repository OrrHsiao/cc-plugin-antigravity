// Argument handling for the agy companion.
//
// Slash commands forward `$ARGUMENTS` as ONE quoted string, so the companion
// re-tokenizes a lone argument that contains whitespace using shell-like rules.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isConversationId(value) {
  return typeof value === "string" && UUID_RE.test(value);
}

// Shell-like split: whitespace separates tokens, single quotes are literal,
// double quotes allow backslash escapes, a bare backslash escapes one char.
// A quote only opens at the start of a token (or right after `=`), so English
// apostrophes such as "don't" stay literal instead of swallowing the rest.
export function splitArgs(raw) {
  return splitArgsWithOffsets(raw).map((t) => t.value);
}

// Same as splitArgs, plus where each token starts in `raw`, so a caller can
// take "everything from the first free-text token on" verbatim.
export function splitArgsWithOffsets(raw) {
  const tokens = [];
  let current = "";
  let inToken = false;
  let quote = null;
  let start = 0;

  for (let i = 0; i < raw.length; i += 1) {
    if (!inToken && !/\s/.test(raw[i])) start = i;
    const ch = raw[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < raw.length && /["\\$`]/.test(raw[i + 1])) current += raw[++i];
      else current += ch;
      continue;
    }
    if ((ch === "'" || ch === '"') && (!inToken || current.endsWith("="))) {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < raw.length && !/[a-zA-Z0-9]/.test(raw[i + 1])) {
      current += raw[++i];
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) tokens.push({ value: current, start });
      current = "";
      inToken = false;
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote) {
    // Unbalanced quote: keep what we have rather than failing the whole run.
    inToken = true;
  }
  if (inToken) tokens.push({ value: current, start });
  return tokens;
}

export function normalizeArgv(argv) {
  const cleaned = argv.filter((arg) => arg !== "");
  if (cleaned.length === 1 && /\s/.test(cleaned[0])) {
    return splitArgs(cleaned[0]);
  }
  return cleaned;
}

// spec: { booleans: string[], values: string[], optionalValues: { name: predicate },
//         stopAtFirstPositional: boolean }
// Flags are written without leading dashes in the spec. With
// stopAtFirstPositional, flags must precede the free text: once prose starts,
// words like "--yolo" inside it stay prose and can never flip a setting.
export function parseArgs(tokens, spec = {}) {
  const booleans = new Set(spec.booleans ?? []);
  const values = new Set(spec.values ?? []);
  const optionalValues = spec.optionalValues ?? {};
  const flags = {};
  const positionals = [];
  let rest = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (rest) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      rest = true;
      continue;
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      if (spec.stopAtFirstPositional) rest = true;
      continue;
    }
    const eq = token.indexOf("=");
    const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);

    if (booleans.has(name)) {
      // No `--flag=false`: a boolean can only ever be switched on.
      if (inline !== undefined) throw new UsageError(`--${name} does not take a value`);
      flags[name] = true;
    } else if (values.has(name)) {
      if (inline !== undefined) flags[name] = inline;
      else if (i + 1 < tokens.length) flags[name] = tokens[++i];
      else throw new UsageError(`--${name} needs a value`);
    } else if (Object.hasOwn(optionalValues, name)) {
      if (inline !== undefined) flags[name] = inline;
      else if (i + 1 < tokens.length && optionalValues[name](tokens[i + 1])) flags[name] = tokens[++i];
      else flags[name] = true;
    } else {
      // Unknown flags stay in the text so the user's words are not silently dropped.
      positionals.push(token);
      if (spec.stopAtFirstPositional) rest = true;
    }
  }
  return { flags, positionals };
}

export class UsageError extends Error {}

// "90s", "15m", "1h", "1h30m", or a bare number of seconds.
export function parseDurationMs(value) {
  if (value === undefined || value === null || value === true) return null;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
  let total = 0;
  let consumed = 0;
  let match;
  while ((match = re.exec(text))) {
    const n = Number(match[1]);
    total += match[2] === "ms" ? n : match[2] === "s" ? n * 1000 : match[2] === "m" ? n * 60_000 : n * 3_600_000;
    consumed += match[0].length;
  }
  if (consumed !== text.length || consumed === 0) throw new UsageError(`Cannot parse duration: ${text}`);
  return Math.round(total);
}
