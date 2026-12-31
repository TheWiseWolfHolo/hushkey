// Encodings shorter than this would mask ordinary words in command output.
const MIN_FORM_LENGTH = 4;
// Individual lines of a multi-line secret need a slightly higher bar so JSON literals stay intact.
const MIN_LINE_LENGTH = 6;
// The value itself is always masked down to this length; anything shorter is not worth hiding.
const MIN_VALUE_LENGTH = 3;
// Interior Base64 slices shared across arbitrary byte offsets must be long enough not to hit prose.
const MIN_EMBEDDED_B64_LENGTH = 12;
// Above this size, skip full URI/XML/UTF-16/colon-hex expansion of the whole blob and expand extracted fields/lines instead.
const MAX_FULL_ENCODE_BYTES = 4096;
const MAX_SUBVALUE_ENCODINGS = 24;
const MAX_LOOSE_SKIP = 4096;
const MAX_JSON_DEPTH = 16;
const MAX_JSON_NODES = 1024;

const STRUCTURAL_LINE = /^(?:[{}\[\],:\s"']*(?:(?:true|false|null)[{}\[\],:\s"']*)?|--+(?:BEGIN|END) [A-Z0-9 ]+--+)$/i;
const BOILERPLATE_VALUE = /^(?:service_account|googleapis\.com|true|false|null|yes|no|on|off|development|production|staging|test|local|localhost|info|debug|warn|error|utf-?8|\d+(?:\.\d+)?)$/i;
const PUBLIC_URL = /^https?:\/\/[^@\s]+$/i;
const JSON_NON_STRING_PROP = /^"[^"]+"\s*:\s*(?:true|false|null|-?\d+(?:\.\d+)?|[\[{]\s*[\]}]?)\s*,?$/;
const YAML_BOILERPLATE_LINE = /^[A-Za-z0-9_.-]+\s*:\s*(?:true|false|null|yes|no|v\d+|Config|Cluster|User|Context|\d+(?:\.\d+)?|[\[{]\s*[\]}]?)\s*$/i;

// From this length on, a form is also recognised with line breaks and spaces inside it: wrapped
// base64 (`base64`, openssl and certutil break lines by default), spaced hex, a long token folded by a terminal.
const MIN_LOOSE_LENGTH = 16;

interface Pattern {
  text: string;
  label: string;
  loose: boolean;
}

/** `\uXXXX` for every character the pattern matches, the way ASCII-only and HTML-safe JSON encoders write them. */
function unicodeEscape(source: string, pattern: RegExp, upper: boolean): string {
  return source.replace(pattern, (ch) => {
    const hex = ch.charCodeAt(0).toString(16).padStart(4, "0");
    return `\\u${upper ? hex.toUpperCase() : hex}`;
  });
}

function xmlEscape(text: string, quot: string, apos: string): string {
  const map: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': quot, "'": apos };
  return text.replace(/[&<>"']/g, (ch) => map[ch]!);
}

function lowerPercentHex(encoded: string): string {
  return encoded.replace(/%[0-9A-F]{2}/g, (match) => match.toLowerCase());
}

/**
 * When a secret is embedded inside a larger Base64 or Base64URL payload (such as `Basic user:secret`
 * or a base64-encoded JSON/env blob), it lands at byte offset 0, 1, or 2 mod 3. Returns the middle
 * characters for each alignment that depend solely on the secret's own bytes.
 */
function embeddedBase64Forms(bytes: Buffer): string[] {
  if (bytes.length < 10) return [];
  const forms: string[] = [];
  for (const offset of [0, 1, 2] as const) {
    const padded = offset === 0 ? bytes : Buffer.concat([Buffer.alloc(offset), bytes]);
    const b64 = padded.toString("base64");
    const start = offset === 0 ? 0 : offset + 1;
    const rem = padded.length % 3;
    const end = rem === 0 ? b64.length : rem === 1 ? b64.length - 3 : b64.length - 2;
    const slice = b64.slice(start, end);
    if (slice.length >= MIN_EMBEDDED_B64_LENGTH) {
      forms.push(slice, slice.replace(/\+/g, "-").replace(/\//g, "_"));
    }
  }
  return forms;
}

function isBoilerplateValue(value: string): boolean {
  const trimmed = value.trim();
  return BOILERPLATE_VALUE.test(trimmed) || PUBLIC_URL.test(trimmed);
}

function patternsFor(secrets: Map<string, string>): Pattern[] {
  const patterns = new Map<string, string>();
  for (const [name, value] of secrets) {
    const label = `[hushkey:${name}]`;
    const add = (text: string, min = MIN_FORM_LENGTH) => {
      if (text.length >= min && !patterns.has(text)) patterns.set(text, label);
    };
    const addBase64Only = (text: string) => {
      const bytes = Buffer.from(text, "utf8");
      add(bytes.toString("base64"));
      add(bytes.toString("base64").replace(/=+$/, ""));
      add(bytes.toString("base64url"));
    };
    const addEncodings = (text: string) => {
      const bytes = Buffer.from(text, "utf8");
      add(bytes.toString("base64"));
      add(bytes.toString("base64").replace(/=+$/, ""));
      add(bytes.toString("base64url"));
      for (const embedded of embeddedBase64Forms(bytes)) add(embedded, MIN_EMBEDDED_B64_LENGTH);
      const hex = bytes.toString("hex");
      add(hex);
      add(hex.toUpperCase());
      add(hex.replace(/(..)(?=.)/g, "$1:"));
      add(hex.toUpperCase().replace(/(..)(?=.)/g, "$1:"));
      const uriComp = encodeURIComponent(text);
      const uriFull = encodeURI(text);
      const formComp = uriComp.replace(/%20/g, "+");
      const formFull = uriFull.replace(/%20/g, "+");
      for (const encoded of [uriComp, lowerPercentHex(uriComp), formComp, lowerPercentHex(formComp), uriFull, lowerPercentHex(uriFull), formFull, lowerPercentHex(formFull)]) {
        add(encoded);
      }
      const json = JSON.stringify(text).slice(1, -1);
      add(json);
      // JSON writers that go further than the standard asks: ASCII-only output (Python's json.dumps),
      // HTML-safe output (Windows PowerShell's ConvertTo-Json, Go), and .NET, which does both in upper case.
      const htmlSafe = unicodeEscape(json, /[<>&']/g, false);
      add(unicodeEscape(json, /[\u0080-\uffff]/g, false));
      add(unicodeEscape(json, /[\u0080-\uffff]/g, true));
      add(htmlSafe);
      add(unicodeEscape(json, /[<>&]/g, false));
      add(unicodeEscape(htmlSafe, /[\u0080-\uffff]/g, false));
      add(unicodeEscape(json.replace(/\\"/g, "\\u0022"), /[<>&'+`\u0080-\uffff]/g, true));
      // XML and HTML output.
      add(xmlEscape(text, "&quot;", "&#39;"));
      add(xmlEscape(text, "&quot;", "&apos;"));
      add(xmlEscape(text, "&quot;", "&#x27;"));
      add(xmlEscape(text, "&#34;", "&#39;"));
      add(xmlEscape(text, '"', "'"));
      // A value quoted back by a shell trace or an error message.
      add(text.replace(/'/g, "'\\''"));
      add(text.replace(/'/g, "''"));
      add(text.replace(/["\\$`]/g, "\\$&"));
      // UTF-16 output read as UTF-8 leaves a NUL after every character.
      if (text.length >= 6) add(text.split("").join("\u0000"));
    };

    let encodedSubvalues = 0;
    const encodedSubvalueSet = new Set<string>();
    const encodeSubvalue = (sub: string) => {
      if (sub.length < 10 || isBoilerplateValue(sub)) return;
      if (encodedSubvalues >= MAX_SUBVALUE_ENCODINGS || encodedSubvalueSet.has(sub)) return;
      encodedSubvalueSet.add(sub);
      encodedSubvalues++;
      if (Buffer.byteLength(sub, "utf8") <= MAX_FULL_ENCODE_BYTES) {
        addEncodings(sub);
      } else {
        addBase64Only(sub);
      }
    };

    const trimmed = value.trim();
    const raw = [value, trimmed];
    // Programs on Windows often print LF values back with CRLF, and the reverse.
    if (value.includes("\n")) raw.push(value.replace(/\r?\n/g, "\r\n"), value.replace(/\r\n/g, "\n"));
    for (const text of raw) add(text, MIN_VALUE_LENGTH);

    const isLargeSecret = Buffer.byteLength(value, "utf8") > MAX_FULL_ENCODE_BYTES;
    if (isLargeSecret) {
      addBase64Only(value);
      if (trimmed.length >= MIN_VALUE_LENGTH && trimmed !== value) {
        addBase64Only(trimmed);
      }
    } else {
      addEncodings(value);
      if (trimmed.length >= MIN_VALUE_LENGTH && trimmed !== value) {
        addEncodings(trimmed);
      }
    }

    // A connection string carries a password that tools print on its own.
    try {
      const password = new URL(trimmed).password;
      if (password.length >= 6) {
        const decoded = decodeURIComponent(password);
        add(password, 6);
        add(decoded, 6);
        if (decoded.length >= 8) addEncodings(decoded);
      }
    } catch {
      // Not a URL.
    }

    // Structured JSON credentials (both single-line and multi-line, e.g. GCP Service Account JSON).
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        let visited = 0;
        const walk = (node: unknown, depth: number): void => {
          if (depth > MAX_JSON_DEPTH || visited >= MAX_JSON_NODES || node == null) return;
          visited++;
          if (typeof node === "string") {
            if (node.length >= 10 && !isBoilerplateValue(node)) {
              add(node, 10);
              add(JSON.stringify(node).slice(1, -1), 10);
              encodeSubvalue(node);
              if (node.includes("\n")) {
                for (const innerRaw of node.split(/\r?\n/)) {
                  const inner = innerRaw.trim();
                  if (!inner || STRUCTURAL_LINE.test(inner)) continue;
                  add(inner, MIN_LINE_LENGTH);
                  if (isLargeSecret) encodeSubvalue(inner);
                }
              }
            }
            return;
          }
          if (Array.isArray(node)) {
            for (const item of node) walk(item, depth + 1);
            return;
          }
          if (typeof node === "object") {
            for (const val of Object.values(node as Record<string, unknown>)) walk(val, depth + 1);
          }
        };
        walk(parsed, 0);
      } catch {
        // Not valid JSON; multi-line fallback below still handles fragments.
      }
    }

    if (value.includes("\n")) {
      for (const rawLine of value.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#") || STRUCTURAL_LINE.test(line)) continue;
        if (JSON_NON_STRING_PROP.test(line)) continue;

        const jsonMatch = /^"[^"]+"\s*:\s*"((?:\\.|[^"\\])+)"\s*,?$/.exec(line);
        if (jsonMatch) {
          const rawJsonVal = jsonMatch[1]!;
          try {
            const extracted = JSON.parse(`"${rawJsonVal}"`) as string;
            if (extracted.length >= 10 && !isBoilerplateValue(extracted)) {
              add(extracted, 10);
              add(rawJsonVal, 10);
              encodeSubvalue(extracted);
              if (extracted.includes("\n")) {
                for (const innerRaw of extracted.split(/\r?\n/)) {
                  const inner = innerRaw.trim();
                  if (!inner || STRUCTURAL_LINE.test(inner)) continue;
                  add(inner, MIN_LINE_LENGTH);
                  if (isLargeSecret) encodeSubvalue(inner);
                }
              }
            }
          } catch {}
          continue;
        }

        const envMatch = /^[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.+)$/.exec(line);
        if (envMatch) {
          const unquoted = envMatch[1]!.trim().replace(/^(["'])(.*)\1$/, "$2");
          if (unquoted.length >= 8 && !isBoilerplateValue(unquoted)) {
            add(unquoted, 8);
            encodeSubvalue(unquoted);
          }
          continue;
        }

        if (YAML_BOILERPLATE_LINE.test(line)) continue;

        const yamlMatch = /^(?:-\s+)?[A-Za-z0-9_.-]+\s*:\s+(.+)$/.exec(line);
        if (yamlMatch) {
          const unquoted = yamlMatch[1]!.trim().replace(/^(["'])(.*)\1$/, "$2");
          if (unquoted.length >= 8 && !isBoilerplateValue(unquoted) && !STRUCTURAL_LINE.test(unquoted)) {
            add(unquoted, 8);
            encodeSubvalue(unquoted);
          }
          continue;
        }

        add(line, MIN_LINE_LENGTH);
        if (isLargeSecret) encodeSubvalue(line);
      }
    }
  }
  // Longest first, so an encoding that contains the raw value is replaced whole.
  return [...patterns]
    .map(([text, label]) => ({ text, label, loose: text.length >= MIN_LOOSE_LENGTH }))
    .sort((a, b) => b.text.length - a.text.length);
}

function bucketize(patterns: Pattern[]): Map<string, Pattern[]> {
  const buckets = new Map<string, Pattern[]>();
  for (const p of patterns) {
    const ch = p.text[0]!;
    let list = buckets.get(ch);
    if (!list) {
      list = [];
      buckets.set(ch, list);
    }
    list.push(p);
  }
  return buckets;
}

const MISMATCH = -1;
const PARTIAL = -2;

/**
 * Matches `pattern` at `start`. Returns the index just past the match, MISMATCH, or PARTIAL when the
 * text ran out while everything so far fitted. A loose pattern may have spaces, tabs and line breaks
 * between its characters, up to a bound so that a run of blank output cannot hold the stream back.
 */
function matchAt(text: string, start: number, pattern: string, loose: boolean): number {
  let j = start;
  let skipped = 0;
  const maxSkip = loose ? Math.min(pattern.length + 64, MAX_LOOSE_SKIP) : 0;
  for (let k = 0; k < pattern.length; k++) {
    const want = pattern.charCodeAt(k);
    for (;;) {
      if (j >= text.length) return PARTIAL;
      const ch = text.charCodeAt(j);
      if (ch === want) {
        j++;
        break;
      }
      if (k > 0 && skipped < maxSkip && (ch === 32 || ch === 10 || ch === 13 || ch === 9)) {
        j++;
        skipped++;
        continue;
      }
      return MISMATCH;
    }
  }
  return j;
}

function createStreamScrubberFromBuckets(buckets: Map<string, Pattern[]>): { push(text: string): string; end(): string } {
  let held = "";

  const run = (final: boolean): string => {
    const text = held;
    let out = "";
    let plain = 0;
    for (let i = 0; i < text.length; ) {
      const bucket = buckets.get(text[i]!);
      if (!bucket) {
        i++;
        continue;
      }
      // Longest form first. If the text ends while a form still fits, the tail might be the first
      // part of a value (or of a longer form that would replace a shorter match here); wait for more.
      let end = MISMATCH;
      let label = "";
      for (const p of bucket) {
        const result = matchAt(text, i, p.text, p.loose);
        if (result === MISMATCH) continue;
        if (result === PARTIAL) {
          if (final) continue;
          held = text.slice(i);
          return out + text.slice(plain, i);
        }
        end = result;
        label = p.label;
        break;
      }
      if (end !== MISMATCH) {
        out += text.slice(plain, i) + label;
        i = end;
        plain = i;
        continue;
      }
      i++;
    }
    held = "";
    return out + text.slice(plain);
  };

  return {
    push(text) {
      if (!text) return "";
      held += text;
      return run(false);
    },
    end() {
      return held ? run(true) : "";
    },
  };
}

/**
 * Redacts secrets from output that arrives in pieces. A value split across two pieces is still
 * caught: text that could be the start of a value is held back until the next piece settles it.
 * `push` returns what is safe to show now; `end` returns the rest.
 *
 * It catches the value itself and the encodings commands commonly echo back (base64, base64url,
 * byte-shifted embedded base64 such as HTTP Basic auth, hex, URL, JSON, XML and shell escaping,
 * UTF-16 output), the same forms broken up by line wraps or spaces, the password inside a
 * connection string, plus meaningful fields/lines of JSON, .env, YAML and multi-line values.
 * It does not stop deliberate transformations.
 */
export function createStreamScrubber(secrets: Map<string, string>): { push(text: string): string; end(): string } {
  return createStreamScrubberFromBuckets(bucketize(patternsFor(secrets)));
}

/** Redacts secrets from complete text. See {@link createStreamScrubber}. */
export function createScrubber(secrets: Map<string, string>): (text: string) => string {
  const buckets = bucketize(patternsFor(secrets));
  return (text) => {
    if (!text) return "";
    const scrubber = createStreamScrubberFromBuckets(buckets);
    return scrubber.push(text) + scrubber.end();
  };
}
