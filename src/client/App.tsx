/**
 * Phase 1 shell. The real phone UI arrives in Phase 4; what matters now is that
 * the page is served by Fastify from one container, reads its capabilities from
 * the API, and already carries the two badges the demo depends on.
 */

import { useEffect, useState } from 'react';
import { Badge, Container, Group, Loader, Stack, Text, Title } from '@mantine/core';
import type { Capabilities } from '../shared/types.js';

export function App() {
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/capabilities')
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<Capabilities>;
      })
      .then((c) => {
        if (!cancelled) setCaps(c);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : 'failed to load');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <Container size="sm" py="xl">
      <Stack gap="lg">
        <Stack gap={4}>
          <Title order={1} size="2.5rem">
            बोलनेट
          </Title>
          <Text size="lg" c="dimmed">
            मंडी का भाव, बोलकर पूछिए
          </Text>
        </Stack>

        {error !== null && (
          <Text c="red" role="alert">
            सेवा से संपर्क नहीं हुआ ({error})
          </Text>
        )}

        {caps === null && error === null ? (
          <Group gap="xs">
            <Loader size="sm" />
            <Text>तैयार हो रहा है…</Text>
          </Group>
        ) : null}

        {caps !== null && (
          <Group gap="sm">
            <Badge size="lg" variant="light" aria-label="आवाज़ का तरीका">
              {caps.voice === 'sarvam' ? 'Sarvam voice' : 'Basic voice'}
            </Badge>
            <Badge size="lg" variant="light" aria-label="डेटा कितना ताज़ा है">
              {caps.data === 'live' ? 'Live' : caps.data === 'cache' ? 'Cached' : 'Seed'}
            </Badge>
          </Group>
        )}

        <Text size="sm" c="dimmed">
          सरकारी आँकड़े — data.gov.in (Agmarknet)
        </Text>
      </Stack>
    </Container>
  );
}
