/**
 * Email Tracker & Spy Pixel Blocking Utility
 *
 * Detects and strips invisible 1x1 tracking pixels, beacon URLs,
 * and known email spy trackers (HubSpot, Mailchimp, Superhuman,
 * Yesware, Mailtrack, Streak, Mixmax, SendGrid, etc.)
 */

export interface TrackerSanitizationResult {
  cleanHtml: string;
  blockedCount: number;
  detectedTrackers: string[];
}

const KNOWN_TRACKER_DOMAINS: { pattern: RegExp; name: string }[] = [
  { pattern: /superhuman\.com\/api\/tracking/i, name: 'Superhuman Read Receipt' },
  { pattern: /mailtrack\.io\/trace/i, name: 'Mailtrack' },
  { pattern: /t\.yesware\.com/i, name: 'Yesware' },
  { pattern: /mandrillapp\.com\/track/i, name: 'Mandrill / Mailchimp' },
  { pattern: /mailchimp\.com\/track/i, name: 'Mailchimp' },
  { pattern: /list-manage\.com\/track/i, name: 'Mailchimp' },
  { pattern: /hs-analytics\.net/i, name: 'HubSpot' },
  { pattern: /hubspot\.com\/track/i, name: 'HubSpot' },
  { pattern: /t\.sidekickopen/i, name: 'HubSpot Sales' },
  { pattern: /sendgrid\.net\/wf\/open/i, name: 'SendGrid Open Tracking' },
  { pattern: /sendgrid\.net\/trk/i, name: 'SendGrid' },
  { pattern: /streak\.com\/api\/track/i, name: 'Streak CRM' },
  { pattern: /mixmax\.com\/api\/track/i, name: 'Mixmax' },
  { pattern: /salesloft\.com\/email_track/i, name: 'SalesLoft' },
  { pattern: /outreach\.io\/api\/track/i, name: 'Outreach' },
  { pattern: /bananatag\.com\/t/i, name: 'Bananatag' },
  { pattern: /litmus\.com\/track/i, name: 'Litmus' },
  { pattern: /constantcontact\.com\/track/i, name: 'Constant Contact' },
  { pattern: /campaign-archive\.com/i, name: 'Campaign Monitor' },
  { pattern: /cmail\d+\.com\/t/i, name: 'Campaign Monitor' },
  { pattern: /convertkit\.com\/open/i, name: 'ConvertKit' },
  { pattern: /activehosted\.com\/proc\.php/i, name: 'ActiveCampaign' },
  { pattern: /getresponse\.com\/open/i, name: 'GetResponse' },
  { pattern: /klaviyo\.com\/track/i, name: 'Klaviyo' },
  { pattern: /intercom-mail\.com\/via/i, name: 'Intercom' },
];

/**
 * Checks if an img tag represents a 1x1 or invisible tracking pixel.
 */
function isTrackingPixel(imgTag: string): { isTracker: boolean; reason?: string } {
  // 1. First check src attribute for known tracking patterns or tracker domains
  const srcMatch = imgTag.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
  if (srcMatch) {
    const src = srcMatch[1];
    for (const tracker of KNOWN_TRACKER_DOMAINS) {
      if (tracker.pattern.test(src)) {
        return { isTracker: true, reason: tracker.name };
      }
    }

    if (/(?:open|track|pixel|beacon|receipt|wf\/open)\.(?:gif|png|jpg)/i.test(src)) {
      return { isTracker: true, reason: 'Tracker beacon image' };
    }
  }

  // 2. Check exact width and height attributes (0 or 1 px) — require full value termination so width="100" is never matched
  const widthMatch = imgTag.match(/\bwidth\s*=\s*(?:"(\d+)(?:px)?"|'(\d+)(?:px)?'|(\d+)(?:px)?(?=[\s/>]))/i);
  const heightMatch = imgTag.match(/\bheight\s*=\s*(?:"(\d+)(?:px)?"|'(\d+)(?:px)?'|(\d+)(?:px)?(?=[\s/>]))/i);
  const widthVal = widthMatch ? Number(widthMatch[1] ?? widthMatch[2] ?? widthMatch[3]) : null;
  const heightVal = heightMatch ? Number(heightMatch[1] ?? heightMatch[2] ?? heightMatch[3]) : null;
  const isZero = widthVal === 0 || heightVal === 0;
  const isTinyPair = widthVal !== null && heightVal !== null && widthVal <= 1 && heightVal <= 1;
  if (isZero || isTinyPair) {
    return { isTracker: true, reason: '1x1 pixel dimensions' };
  }

  // 3. Check inline styles for 0px or 1px or hidden display
  const styleMatch = imgTag.match(/\bstyle\s*=\s*["']([^"']*)["']/i);
  if (styleMatch) {
    const style = styleMatch[1].toLowerCase();
    const hasTinyDimension =
      /(?:^|;)\s*(?:width|height|max-width|max-height)\s*:\s*(?:0|1)(?:px)?(?:\s*!important)?\s*(?:;|$)/i.test(style);
    const isHidden =
      /(?:^|;)\s*display\s*:\s*none(?:\s*!important)?\s*(?:;|$)/i.test(style) ||
      /(?:^|;)\s*visibility\s*:\s*hidden(?:\s*!important)?\s*(?:;|$)/i.test(style) ||
      /(?:^|;)\s*opacity\s*:\s*0(?:\.0+)?(?:\s*!important)?\s*(?:;|$)/i.test(style);

    if (hasTinyDimension || isHidden) {
      return { isTracker: true, reason: 'Hidden via CSS styles' };
    }
  }

  return { isTracker: false };
}

/**
 * Strips dangerous XSS vectors (scripts, iframes, objects, forms, event handlers,
 * javascript:/vbscript:/data:text/html URIs, CSS expressions/injection) AND
 * strips tracking pixels and spy elements from raw email HTML.
 * Leaves clean, safe email markup untouched.
 */
function decodeHtmlEntitiesForUrlCheck(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);?/g, (_m, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n');
}

function stripDangerousEmailHtml(html: string): string {
  let safe = html;

  // 1. Iteratively strip dangerous elements so nested payloads like <scr<script>ipt> cannot reconstruct
  for (let pass = 0; pass < 4; pass++) {
    const prev = safe;
    safe = safe.replace(
      /<(script|style|iframe|object|embed|applet|noscript|template|svg|math|title|textarea)\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1\s*>/gi,
      ''
    );
    safe = safe.replace(
      /<\/?(?:script|style|iframe|object|embed|applet|form|input|button|select|textarea|base|meta|link|frame|frameset|svg|math|template|noscript)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi,
      ''
    );
    if (safe === prev) break;
  }

  // 2. Sanitize attributes inside remaining opening tags (handling quoted '>' and '/' separators)
  safe = safe.replace(
    /<([a-zA-Z][a-zA-Z0-9:-]*)((?:[\s/]+(?:[^>"']|"[^"]*"|'[^']*')*)?)(\/?)>/g,
    (full, tagName: string, rawAttrs: string, selfClose: string) => {
      if (!rawAttrs) return full;
      let attrs = rawAttrs;
      let mutated = false;

      // Strip inline event handlers (including slash- or quote-adjacent forms like <img/onerror=...>)
      attrs = attrs.replace(
        /(?:[\s/]+|(?<=["']))(?:on[a-z0-9_-]+|srcdoc|formaction)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s/>]+)/gi,
        () => {
          mutated = true;
          return '';
        }
      );

      // Neutralize dangerous URL protocols after decoding HTML entities (blocks &#106;avascript:, java&#x09;script:, etc.)
      attrs = attrs.replace(
        /((?:[\s/]+|(?<=["']))(?:href|src|xlink:href|action|background|poster)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s/>]+))/gi,
        (attrMatch, prefix: string, dq: string | undefined, sq: string | undefined, uq: string | undefined) => {
          const val = (dq ?? sq ?? uq ?? '').trim();
          const decoded = decodeHtmlEntitiesForUrlCheck(val);
          const normalized = decoded.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
          const isSafeDataImage = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico);base64,/i.test(normalized);
          const isDangerous =
            normalized.startsWith('javascript:') ||
            normalized.startsWith('vbscript:') ||
            (normalized.startsWith('data:') && !isSafeDataImage);
          if (isDangerous) {
            mutated = true;
            return `${prefix}"#"`;
          }
          return attrMatch;
        }
      );

      // Strip CSS expression(), javascript:, vbscript:, fixed overlays, or dangerous url() in inline style (quoted or unquoted)
      attrs = attrs.replace(
        /((?:[\s/]+|(?<=["']))style\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s/>]+))/gi,
        (styleMatch, prefix: string, dq: string | undefined, sq: string | undefined, uq: string | undefined) => {
          const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
          const css = dq ?? sq ?? uq ?? '';
          const decodedCss = decodeHtmlEntitiesForUrlCheck(css);
          if (/(?:expression\s*\(|javascript:|vbscript:|behavior\s*:|-moz-binding|@import|position\s*:\s*fixed|url\s*\(\s*['"]?\s*(?:javascript:|vbscript:|data:(?!image\/)))/i.test(decodedCss)) {
            mutated = true;
            const cleanedCss = decodedCss
              .replace(/expression\s*\([^)]*\)/gi, '')
              .replace(/url\s*\(\s*['"]?\s*(?:javascript:|vbscript:|data:(?!image\/))[^)]*\)/gi, '')
              .replace(/behavior\s*:[^;"]*;?/gi, '')
              .replace(/-moz-binding\s*:[^;"]*;?/gi, '')
              .replace(/@import[^;"]*;?/gi, '')
              .replace(/position\s*:\s*fixed/gi, 'position:relative');
            return `${prefix}${quote}${cleanedCss}${quote}`;
          }
          return styleMatch;
        }
      );

      // Ensure external anchor tags open safely in a new tab with noopener noreferrer
      if (tagName.toLowerCase() === 'a' && /\bhref\s*=/i.test(attrs)) {
        if (!/\btarget\s*=/i.test(attrs)) {
          attrs += ' target="_blank"';
          mutated = true;
        }
        if (!/\brel\s*=/i.test(attrs)) {
          attrs += ' rel="noopener noreferrer"';
          mutated = true;
        }
      }

      return mutated ? `<${tagName}${attrs}${selfClose}>` : full;
    }
  );

  return safe;
}

/**
 * Strips XSS vectors, tracking pixels, and spy elements from raw email HTML.
 */
export function sanitizeEmailHtml(rawHtml: string): TrackerSanitizationResult {
  if (!rawHtml) {
    return { cleanHtml: '', blockedCount: 0, detectedTrackers: [] };
  }

  let blockedCount = 0;
  const detectedTrackers: string[] = [];

  const safeHtml = stripDangerousEmailHtml(rawHtml);

  // Regex matching <img> tags
  const imgRegex = /<img\b[^>]*>/gi;

  const cleanHtml = safeHtml.replace(imgRegex, (imgTag) => {
    const check = isTrackingPixel(imgTag);
    if (check.isTracker) {
      blockedCount++;
      const reason = check.reason || 'Invisible tracking pixel';
      if (!detectedTrackers.includes(reason)) {
        detectedTrackers.push(reason);
      }
      // Replace with harmless placeholder comment so DOM layout remains clean
      return `<!-- [ProjectInbox: Blocked spy tracker: ${reason}] -->`;
    }
    return imgTag;
  });

  return {
    cleanHtml,
    blockedCount,
    detectedTrackers,
  };
}
