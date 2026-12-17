export function sanitizeAvatarUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed) || trimmed.includes('\\')) {
    return undefined;
  }
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
      return undefined;
    }
    try {
      const parsed = new URL(trimmed, 'https://placeholder.invalid');
      if (parsed.origin === 'https://placeholder.invalid' && parsed.pathname.startsWith('/')) {
        return trimmed;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'https:' &&
      parsed.hostname.length > 0 &&
      !parsed.username &&
      !parsed.password
    ) {
      return parsed.href;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const FEISHU_AVATAR_HOST_RE =
  /(?:^|\.)(?:feishucdn\.com|larksuite\.com|byteimg\.com|feishu\.cn)$/i;

export function optimizeFeishuAvatarUrl(
  raw: string | undefined,
  targetPx: 72 | 240 = 72,
): string | undefined {
  const safe = sanitizeAvatarUrl(raw);
  if (!safe || safe.startsWith('/')) {
    return safe;
  }
  try {
    const parsed = new URL(safe);
    if (!FEISHU_AVATAR_HOST_RE.test(parsed.hostname)) {
      return safe;
    }
    const sizeToken = targetPx === 72 ? '72x72' : '240x240';
    const avatarSegment = targetPx === 72 ? 'avatar_72' : 'avatar_240';
    let pathname = parsed.pathname;

    // Pattern 1: Feishu static-resource crop suffix e.g. `~c5_240x240.jpeg`, `~c5_640x640.png`
    if (/~c5_(?:240x240|640x640)(?=\.[a-z0-9]+$|$)/i.test(pathname)) {
      pathname = pathname.replace(
        /~c5_(?:240x240|640x640)(?=\.[a-z0-9]+$|$)/gi,
        `~c5_${sizeToken}`,
      );
    } else if (/([~/])(?:240x240|640x640)(?=\.[a-z0-9]+$)/i.test(pathname)) {
      pathname = pathname.replace(
        /([~/])(?:240x240|640x640)(?=\.[a-z0-9]+$)/gi,
        `$1${sizeToken}`,
      );
    } else if (/\/avatar_(?:240|640|origin)(?=\.[a-z0-9]+$|\/|$)/i.test(pathname)) {
      pathname = pathname.replace(
        /\/avatar_(?:240|640|origin)(?=\.[a-z0-9]+$|\/|$)/gi,
        `/${avatarSegment}`,
      );
    } else {
      return safe;
    }

    parsed.pathname = pathname;
    return parsed.href;
  } catch {
    return safe;
  }
}
