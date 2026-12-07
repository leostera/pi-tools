import { isRecord } from "./internal.ts";

const REASON_TEXT_PATTERNS: Array<[RegExp, string]> = [
  [/exceeds\s+(?:this|the)\s+model'?s?\s+context\s+length/i, "context_length_exceeded"],
  [/context[\s_-]*length[\s_-]*exceeded/i, "context_length_exceeded"],
];

export function parseReasonFromErrorMessage(message: string): string | undefined {
  // Quoted machine-readable codes relayed by routers, for example
  // "code":"context_length_exceeded" or "provider_error_code":"context_length_exceeded".
  // Numeric code values are ignored whether unquoted ("code":400) or quoted
  // ("code":"400"); parseStatusFromErrorMessage handles the status. A code is
  // numeric only when every character is a digit (optionally signed), so
  // digit-leading names such as "2fa_required" remain real reasons. A message can
  // relay both shapes at once ("code":"400","provider_error_code":"insufficient_quota"),
  // so scan past numeric codes and return the first real one.
  for (const quoted of message.matchAll(/"(?:[a-z0-9_]+_)?code"\s*:\s*"([a-z0-9_.:-]+)"/gi)) {
    if (!/^[+-]?\d+$/.test(quoted[1])) return quoted[1];
  }
  for (const [pattern, reason] of REASON_TEXT_PATTERNS) {
    if (pattern.test(message)) return reason;
  }
  return undefined;
}

// Failure messages for responses that yield nothing usable. If neither the
// message nor the response hook supplies a status, synthesize one so the
// fallback rules can fire even after an HTTP success:
// - "Provider returned an empty response" (OpenRouter stealth/pool models)
// - "Stream ended without finish_reason" (chunk stream truncated mid-flight)
// - "<provider> response has no body" (Anthropic/Mistral/generic, 200 empty body)
// - "<provider> stream ended without a terminal event" (SSE stream dies silently)
// - "upstream stream closed before a terminal event" (router-relayed SSE death,
//   e.g. CLIProxyAPI; the wording differs from the provider-level one above)
const EMPTY_PROVIDER_RESPONSE_PATTERNS: RegExp[] = [
  /provider returned an empty response/i,
  /response (has|with) no body/i,
  /stream ended without a terminal event/i,
  /stream (?:was )?(?:ended|closed) before (?:a |the )?terminal (?:response )?event/i,
  /stream ended without finish_reason/i,
  /^Anthropic stream ended before message_stop$/,
];

// Subscription quota failures that arrive without an HTTP status. The ChatGPT
// provider reports its shared subscription limit as a stream error event, so no
// response hook exposes a status and the numeric patterns above never see a 429:
// - "The ChatGPT user has reached their Subscription Sharing usage limit. ..."
// - "You have hit your ChatGPT usage limit (plus plan). Try again in ~N min."
// - "You've reached your ChatGPT workspace's usage limit. ..."
// - "subscription_sharing_[workplace_individual_]usage_limit_exceeded"
// Ordinary usage-limit prose without the ChatGPT/subscription qualifier stays
// unmatched, as do cancellation and authentication failures.
const SUBSCRIPTION_QUOTA_PATTERNS: RegExp[] = [
  /subscription[\s_-]sharing[\s_-][a-z_]*usage[\s_-]limit/i,
  /\byou(?:'ve| have) (?:hit|reached) your chatgpt (?:workspace'?s )?usage limit\b/i,
];

export function parseStatusFromErrorMessage(message: string, observedStatus?: number): number | undefined {
  if (message.trimStart().startsWith("{")) {
    try {
      const payload: unknown = JSON.parse(message);
      if (isRecord(payload) && payload.type === "error" && isRecord(payload.error)) {
        switch (payload.error.type) {
          case "overloaded_error": return 529;
          case "rate_limit_error": return 429;
          case "api_error": return 500;
        }
      }
    } catch {
      // Non-JSON error text still uses the status patterns below.
    }
  }
  // Explicit numeric statuses take documented precedence over the synthetic
  // statuses below. A relayed message can carry both, for example
  // "429: stream closed before a terminal event"; the real status must win.
  const patterns: RegExp[] = [
    // SDKs use either "429: ..." or "429 {JSON}"; keep ordinary numeric prose unmatched.
    /^\s*(?:error\s*:?\s*)?([1-5][0-9]{2})(?:\s*:|\s+(?=\{))/i,
    // Anchored "Error: <status> <prose>", e.g. "Error: 429 quota exceeded"
    // (GitHub Copilot). The pattern above needs a colon AFTER the status and the
    // "error <status>" pattern below needs whitespace directly after "error", so
    // a message carrying both the prefix and a colon fell between them. The
    // "error" prefix is required: without it this would also match prose such as
    // "429 tokens remaining in context window", which must stay unmatched.
    /^\s*error\s*:?\s*([1-5][0-9]{2})\b/i,
    // Bare start-of-line status followed by prose, for example zai's
    // "429 该模型当前访问量过大，请您稍后再试" or "429 Usage limit reached for
    // 5 hour". An SDK-relayed zai failure has no colon and no JSON body, so
    // without these two patterns the rule set never sees a status at all. The
    // word list keeps unrelated counts such as "429 tokens remaining in
    // context window" unmatched.
    /^\s*(?:error\s*:?\s*)?([1-5][0-9]{2})\s+(?:the\s+)?(?:requests?|daily|service|model|usage|rate|quota|limit|exceeded|too\s+many|please|try|you|your|insufficient|out\s+of|available|overloaded|server|provider|stream)\b/i,
    /^\s*(?:error\s*:?\s*)?([1-5][0-9]{2})\s+[\u3400-\u9FFF]/,
    // Bare start-of-line status followed by a machine code, for example
    // "429 RATE_LIMIT_EXCEEDED". Requires at least four characters so ordinary
    // short prose stays unmatched.
    /^\s*(?:error\s*:?\s*)?([1-5][0-9]{2})\s+[A-Z][A-Z0-9_]{3,}\b/,
    /\b(?:status|code|http)\s*[:\s]?\s*([1-5][0-9]{2})\b/i,
    // Parenthesized status inside a provider error wrapper, e.g.
    // "omni API error (503): overloaded" or "chat_completion_error (429): ...".
    // Without this the wrapper text sits between "error" and the number, so the
    // anchored "error <status>" pattern cannot see it and the rule set never
    // sees a status at all. The wrapper keyword and the parentheses are both
    // required so prose such as "(503) items processed" stays unmatched.
    /\b\w*(?:error|failure|failed)\s*\(\s*([1-5][0-9]{2})\s*\)/i,
    /\bHTTP\/\d(?:\.\d)?\s+([1-5][0-9]{2})\b/,
    /\b(?:rate[\s-]?limit(?:ed)?|too many requests)[^0-9]{0,40}([45][0-9]{2})\b/i,
    /\b([45][0-9]{2})\s+(?:error|quota|too many requests|service unavailable|bad gateway|gateway timeout|internal server error)\b/i,
    /\berror\s+([45][0-9]{2})\b/i,
  ];

  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (!match) continue;
    const status = Number(match[1]);
    if (Number.isInteger(status) && status >= 100 && status <= 599) return status;
  }

  for (const pattern of SUBSCRIPTION_QUOTA_PATTERNS) {
    if (pattern.test(message)) {
      // Keep a status observed by the response hook; infer 429 only when the
      // failure arrived without any HTTP status.
      return observedStatus ?? 429;
    }
  }

  for (const pattern of EMPTY_PROVIDER_RESPONSE_PATTERNS) {
    if (pattern.test(message)) {
      // Keep the HTTP failure captured by the response hook. Without one,
      // use 502 so existing 5xx fallback rules can still fire.
      return observedStatus ?? 502;
    }
  }

  // Connection failures usually surface without an HTTP response, so fall back to
  // the existing unavailable-service rules. The SDK can still describe a transport
  // interruption after the provider actually answered, for example a retried
  // "Request timed out." wrapper around a real 429; the failure captured by the
  // response hook is authoritative there, exactly as in the branches above. An
  // explicit status written in the message already won above, and cancellation
  // wording never reaches this branch.
  if (/^\s*(?:error:\s*)?(?:connection error|request timed out|fetch failed|terminated)[.!]?\s*$/i.test(message) ||
      /^\s*(?:error:\s*)?request timed out\.\s+\S/i.test(message) ||
      /\b(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT)\b/.test(message)) return observedStatus ?? 503;
  return undefined;
}
