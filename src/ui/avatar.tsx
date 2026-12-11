import { useState } from 'react';
import type { BotAvatarConfig, BotProfile } from '../core/types.js';

function avatarUrl(appearance?: BotAvatarConfig | null) {
  const value = typeof appearance?.url === 'string' ? appearance.url.trim() : '';
  if (!value) return undefined;
  try {
    // A fixed base lets relative paths be checked during server rendering as well.
    const url = new URL(value, 'https://example.org/');
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return value;
  } catch { /* An invalid source uses the built-in avatar. */ }
  return undefined;
}

export function profileAvatar(profile?: BotProfile) {
  const detail = profile?.config?.avatar;
  if (detail && avatarUrl(detail)) return detail;
  return profile?.avatar ?? undefined;
}

function AvatarFace({ className, src }: { className: string; src?: string }) {
  const [failed, setFailed] = useState(false);
  const showImage = !!src && !failed;
  return <span className={className} data-bot-avatar={showImage ? 'image' : 'default'} aria-hidden="true">
    {showImage ? <img className="bot-avatar-image" src={src} alt="" draggable={false}
      referrerPolicy="no-referrer" onError={() => setFailed(true)} /> :
      <svg className="bot-avatar-symbol" viewBox="0 0 24 24" fill="none" focusable="false">
        <path d="M7 4.5h10a4 4 0 0 1 4 4v5a4 4 0 0 1-4 4h-5.5L7 21v-3.5a4 4 0 0 1-4-4v-5a4 4 0 0 1 4-4Z"
          stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
        <circle cx="9" cy="11" r="1.15" fill="currentColor" />
        <circle cx="15" cy="11" r="1.15" fill="currentColor" />
      </svg>}
  </span>;
}

export function BotAvatar({ appearance, className }: { appearance?: BotAvatarConfig; className: string }) {
  const src = avatarUrl(appearance);
  return <AvatarFace key={src ?? ''} className={className} src={src} />;
}

export function ConversationAvatar({ className, appearance, memberBotIds, profiles }: {
  className: string;
  appearance?: BotAvatarConfig;
  memberBotIds?: readonly string[];
  profiles?: ReadonlyMap<string, BotProfile>;
}) {
  if (avatarUrl(appearance) || !memberBotIds?.length) return <BotAvatar className={className} appearance={appearance} />;
  return <span className="bot-member-avatars">{memberBotIds.slice(0, 3).map(id => {
    const profile = profiles?.get(id);
    const name = profile?.name || id;
    return <span key={id} role="img" aria-label={name} title={name}>
      <BotAvatar className={className} appearance={profileAvatar(profile)} />
    </span>;
  })}</span>;
}
