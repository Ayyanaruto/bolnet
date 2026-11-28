/**
 * The two badges the demo depends on: which voice is in use, and how fresh the
 * data behind the last answer was.
 *
 * Freshness is shown because the whole product rests on not implying a price
 * is newer than it is. The spoken answer says the market's own date; this says
 * where the number came from and when we fetched it.
 */

import { Badge, Group, Tooltip } from '@mantine/core';
import type { Capabilities, PriceRecord, Freshness } from '../../shared/types.js';

/** "2 घंटे पहले", for the fetch time on a cached answer. */
export function relativeTimeHi(isoTimestamp: string, now: Date = new Date()): string {
  const then = Date.parse(isoTimestamp);
  if (Number.isNaN(then)) return '';

  const seconds = Math.max(0, Math.round((now.getTime() - then) / 1000));
  if (seconds < 60) return 'अभी';

  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} मिनट पहले`;

  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} घंटे पहले`;

  const days = Math.round(hours / 24);
  return `${days} दिन पहले`;
}

function freshnessLabel(freshness: Freshness, record: PriceRecord | null): string {
  switch (freshness) {
    case 'live':
      return 'Live';
    case 'cache':
      // The fetch time is the honest part: "cached" alone says nothing about
      // whether that means minutes or weeks.
      return record === null
        ? 'Cached'
        : `Cached · ${relativeTimeHi(record.fetchedAt)}`;
    case 'seed':
      return record === null ? 'Seed' : `Seed · ${record.arrivalDate}`;
  }
}

const FRESHNESS_HELP: Record<Freshness, string> = {
  live: 'यह भाव अभी data.gov.in से लिया गया है।',
  cache: 'यह भाव हमारे संग्रह से है। बोला गया भाव मंडी की अपनी तारीख़ का है।',
  seed: 'यह भाव साथ दिए गए सरकारी डेटा से है, मंडी की अपनी तारीख़ के साथ।',
};

export interface BadgesProps {
  capabilities: Capabilities | null;
  /** Freshness of the latest answer, which is more specific than capabilities. */
  freshness: Freshness | null;
  record: PriceRecord | null;
  usingFallbackVoice: boolean;
}

export function Badges({ capabilities, freshness, record, usingFallbackVoice }: BadgesProps) {
  // Before the first answer, fall back to what the server advertises.
  const shown: Freshness = freshness ?? capabilities?.data ?? 'seed';
  const voiceMode = capabilities?.voice === 'sarvam' ? 'Sarvam voice' : 'Basic voice';

  return (
    <Group gap="xs" wrap="wrap">
      <Tooltip
        label={
          capabilities?.voice === 'sarvam'
            ? 'Sarvam की आवाज़ इस्तेमाल हो रही है।'
            : 'ब्राउज़र की अपनी आवाज़ — किसी key की ज़रूरत नहीं।'
        }
      >
        <Badge size="lg" variant="light" color="gray" aria-label={`आवाज़: ${voiceMode}`}>
          {voiceMode}
        </Badge>
      </Tooltip>

      <Tooltip label={FRESHNESS_HELP[shown]}>
        <Badge
          size="lg"
          variant="light"
          color={shown === 'live' ? 'teal' : shown === 'cache' ? 'bolnet' : 'gray'}
          aria-label={`डेटा: ${freshnessLabel(shown, record)}`}
        >
          {freshnessLabel(shown, record)}
        </Badge>
      </Tooltip>

      {capabilities?.breaker === 'open' && (
        <Tooltip label="data.gov.in से संपर्क नहीं हो रहा — संग्रह से जवाब दिया जा रहा है।">
          <Badge size="lg" variant="light" color="orange" aria-label="उपलब्ध स्रोत सीमित">
            Upstream paused
          </Badge>
        </Tooltip>
      )}

      {usingFallbackVoice && (
        <Tooltip label="इस डिवाइस पर हिंदी आवाज़ नहीं मिली — लिखा हुआ जवाब पढ़िए।">
          <Badge size="lg" variant="light" color="yellow">
            हिंदी आवाज़ नहीं
          </Badge>
        </Tooltip>
      )}
    </Group>
  );
}
