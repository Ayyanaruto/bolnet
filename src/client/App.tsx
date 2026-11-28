/**
 * Two columns on desktop, stacked on mobile: the phone on the left, what
 * Bolnet is doing on the right.
 *
 * The whole flow is completable without reading — press the big button, speak,
 * hear the answer, press a number to choose a mandi. The right column is for
 * anyone who wants to check the answer against the official record.
 */

import { Alert, Container, Grid, Group, Paper, Stack, Text, Title } from '@mantine/core';
import { useConversation } from './lib/useConversation.js';
import { Badges } from './components/Badges.js';
import { Caption, Keypad, MicButton, MicNotice, Transcript, TypeBox } from './components/Phone.js';
import { Panel } from './components/Panel.js';

export function App() {
  const conversation = useConversation();
  const {
    phase,
    caption,
    bubbles,
    steps,
    record,
    lastResult,
    capabilities,
    micProblem,
    voiceSupported,
    usingFallbackVoice,
    error,
  } = conversation;

  // The mic is unusable if the browser lacks the API or the user refused it;
  // everything else on the page keeps working either way.
  const micBlocked =
    !voiceSupported || micProblem === 'permission-denied' || micProblem === 'no-mic';

  return (
    <Container size="lg" py="lg">
      <Stack gap="lg">
        <Group justify="space-between" align="flex-end" wrap="wrap">
          <Stack gap={2}>
            <Title order={1} size="2.25rem">
              बोलनेट
            </Title>
            <Text size="lg" c="dimmed">
              मंडी का भाव, बोलकर पूछिए
            </Text>
          </Stack>

          <Badges
            capabilities={capabilities}
            freshness={lastResult?.freshness ?? null}
            record={record}
            usingFallbackVoice={usingFallbackVoice}
          />
        </Group>

        {error !== null && (
          <Alert color="red" role="alert" title="दिक्कत आई">
            {error}
          </Alert>
        )}

        <Grid gutter="lg">
          {/* --- the phone --- */}
          <Grid.Col span={{ base: 12, md: 7 }}>
            <Paper withBorder radius="lg" p="lg">
              <Stack gap="lg">
                <MicButton
                  phase={phase}
                  disabled={micBlocked}
                  onStart={conversation.startListening}
                  onStop={conversation.stopListening}
                />

                <MicNotice problem={micProblem} voiceSupported={voiceSupported} />

                <Caption caption={caption} phase={phase} />

                <TypeBox onSend={conversation.sendText} disabled={phase === 'thinking'} />

                <Keypad onPress={conversation.pressKey} disabled={phase === 'thinking'} />

                <Transcript
                  bubbles={bubbles}
                  onReplay={conversation.replay}
                  canReplay={lastResult !== null}
                />
              </Stack>
            </Paper>
          </Grid.Col>

          {/* --- what Bolnet is doing --- */}
          <Grid.Col span={{ base: 12, md: 5 }}>
            <Panel steps={steps} record={record} />
          </Grid.Col>
        </Grid>

        <Text size="xs" c="dimmed" ta="center">
          सरकारी आँकड़े — data.gov.in (Agmarknet). भाव मंडी की अपनी तारीख़ के साथ बोला जाता है।
        </Text>
      </Stack>
    </Container>
  );
}
