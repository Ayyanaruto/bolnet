/**
 * The left column: the thing a caller uses.
 *
 * Designed for someone holding a cheap phone in sunlight who cannot read well:
 * one obviously-pressable button, big type, few elements, and nothing that
 * requires reading to finish the flow. Every control carries a Devanagari
 * aria-label, and the keypad and text box both remain usable when the mic does
 * not work at all.
 */

import { useState } from 'react';
import {
  ActionIcon,
  Box,
  Button,
  Group,
  Paper,
  SimpleGrid,
  Stack,
  Text,
  TextInput,
  Tooltip,
  UnstyledButton,
} from '@mantine/core';
import type { Bubble, Phase } from '../lib/useConversation.js';
import type { ListenFailure } from '../lib/speech.js';

/** Well above the 72px the brief asks for: this is the main control. */
const MIC_SIZE = 128;
/** Keypad keys, above the 56px minimum, sized for a thumb. */
const KEY_SIZE = 64;

const PHASE_LABEL: Record<Phase, string> = {
  idle: 'बोलने के लिए दबाइए',
  listening: 'सुन रहा हूँ...',
  thinking: 'देख रहा हूँ...',
  speaking: 'बोल रहा हूँ...',
};

const PHASE_COLOR: Record<Phase, string> = {
  idle: 'var(--mantine-color-bolnet-6)',
  listening: 'var(--mantine-color-red-6)',
  thinking: 'var(--mantine-color-yellow-7)',
  speaking: 'var(--mantine-color-teal-6)',
};

export interface MicButtonProps {
  phase: Phase;
  disabled?: boolean;
  onStart: () => void;
  onStop: () => void;
}

export function MicButton({ phase, disabled = false, onStart, onStop }: MicButtonProps) {
  const listening = phase === 'listening';
  const busy = phase === 'thinking';

  return (
    <Stack align="center" gap="xs">
      <UnstyledButton
        onClick={listening ? onStop : onStart}
        disabled={disabled || busy}
        aria-label={listening ? 'सुनना बंद कीजिए' : 'बोलने के लिए दबाइए'}
        aria-pressed={listening}
        style={{
          width: MIC_SIZE,
          height: MIC_SIZE,
          borderRadius: '50%',
          background: disabled ? 'var(--mantine-color-gray-4)' : PHASE_COLOR[phase],
          color: 'white',
          display: 'grid',
          placeItems: 'center',
          fontSize: '3.25rem',
          boxShadow: listening
            ? '0 0 0 12px rgba(224, 49, 49, 0.18)'
            : '0 4px 16px rgba(0,0,0,0.18)',
          transition: 'background 160ms ease, box-shadow 160ms ease',
          cursor: disabled || busy ? 'not-allowed' : 'pointer',
        }}
      >
        <span aria-hidden>{listening ? '◼' : '🎤'}</span>
      </UnstyledButton>

      <Text size="lg" fw={600} aria-live="polite">
        {disabled ? 'माइक उपलब्ध नहीं' : PHASE_LABEL[phase]}
      </Text>
    </Stack>
  );
}

export interface CaptionProps {
  caption: string;
  phase: Phase;
}

/**
 * The live caption.
 *
 * Reserves its height so the layout does not jump as text arrives, and is an
 * `aria-live` region so a screen reader announces the transcript.
 */
export function Caption({ caption, phase }: CaptionProps) {
  // Always say something: an empty box reads as a broken element rather than
  // an empty one, and this is the largest text on the page.
  const placeholder =
    phase === 'listening'
      ? 'बोलिए — जैसे "लासलगाँव में प्याज़ का भाव"'
      : phase === 'thinking'
        ? 'सरकारी मंडी का डेटा देख रहा हूँ...'
        : 'यहाँ दिखेगा कि आपने क्या कहा';

  return (
    <Paper
      withBorder
      radius="md"
      p="md"
      style={{ minHeight: 86, background: 'var(--mantine-color-bolnet-0)' }}
      aria-live="polite"
      aria-label="आपने जो कहा"
    >
      <Text
        // 24px, comfortably over the 20px minimum, for Devanagari in sunlight.
        style={{ fontSize: '1.5rem', lineHeight: 1.5 }}
        // `exactOptionalPropertyTypes` rejects an explicit undefined here, so
        // the prop is spread in only when it applies.
        {...(caption === '' ? { c: 'dimmed' as const } : {})}
      >
        {caption === '' ? placeholder : caption}
      </Text>
    </Paper>
  );
}

export interface KeypadProps {
  onPress: (key: string) => void;
  disabled?: boolean;
}

/**
 * The keypad.
 *
 * Present because the disambiguation menu is answered by pressing 1–3, and
 * because it is the one input that works when the mic is blocked and the
 * caller cannot type.
 */
export function Keypad({ onPress, disabled = false }: KeypadProps) {
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

  return (
    <Box>
      <Text size="sm" c="dimmed" mb={6}>
        मंडी चुनने के लिए नंबर दबाइए
      </Text>
      <SimpleGrid cols={3} spacing="xs" style={{ maxWidth: KEY_SIZE * 3 + 24 }}>
        {keys.map((key) => (
          <UnstyledButton
            key={key}
            onClick={() => onPress(key)}
            disabled={disabled}
            aria-label={`${key} दबाइए`}
            style={{
              height: KEY_SIZE,
              minWidth: KEY_SIZE,
              borderRadius: 10,
              border: '1px solid var(--mantine-color-gray-4)',
              background: 'white',
              fontSize: '1.6rem',
              fontWeight: 600,
              display: 'grid',
              placeItems: 'center',
              cursor: disabled ? 'not-allowed' : 'pointer',
              opacity: disabled ? 0.5 : 1,
            }}
          >
            {key}
          </UnstyledButton>
        ))}
      </SimpleGrid>
    </Box>
  );
}

export interface TranscriptProps {
  bubbles: Bubble[];
  onReplay: () => void;
  canReplay: boolean;
}

export function Transcript({ bubbles, onReplay, canReplay }: TranscriptProps) {
  if (bubbles.length === 0) {
    return (
      <Text c="dimmed" size="lg">
        नमस्ते! माइक दबाकर किसी मंडी में किसी फसल का भाव पूछिए।
      </Text>
    );
  }

  return (
    <Stack gap="sm">
      <Group justify="space-between" align="center">
        <Text size="sm" c="dimmed">
          बातचीत
        </Text>
        <Tooltip label="पिछला जवाब फिर सुनिए">
          <ActionIcon
            variant="light"
            size="lg"
            onClick={onReplay}
            disabled={!canReplay}
            aria-label="पिछला जवाब फिर सुनिए"
          >
            <span aria-hidden>↻</span>
          </ActionIcon>
        </Tooltip>
      </Group>

      {bubbles.map((bubble) => (
        <Paper
          key={bubble.id}
          radius="lg"
          p="sm"
          withBorder
          style={{
            alignSelf: bubble.who === 'caller' ? 'flex-end' : 'flex-start',
            maxWidth: '92%',
            background:
              bubble.who === 'caller'
                ? 'var(--mantine-color-gray-1)'
                : 'var(--mantine-color-bolnet-1)',
          }}
        >
          <Text size="xs" c="dimmed" mb={2}>
            {bubble.who === 'caller' ? 'आप' : 'बोलनेट'}
          </Text>
          <Text style={{ fontSize: '1.2rem', lineHeight: 1.6 }}>{bubble.text}</Text>
        </Paper>
      ))}
    </Stack>
  );
}

export interface TypeBoxProps {
  onSend: (text: string) => void;
  disabled?: boolean;
}

/**
 * The text fallback.
 *
 * Always present, never hidden behind a toggle: it is the accessibility route
 * when the mic is refused, and the fastest way to test the flow.
 */
export function TypeBox({ onSend, disabled = false }: TypeBoxProps) {
  const [value, setValue] = useState('');

  const submit = (): void => {
    if (value.trim() === '') return;
    onSend(value);
    setValue('');
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <Group gap="xs" align="flex-end" wrap="nowrap">
        <TextInput
          label="या लिखकर पूछिए"
          placeholder="लासलगाँव में प्याज़ का भाव"
          value={value}
          onChange={(event) => setValue(event.currentTarget.value)}
          disabled={disabled}
          size="md"
          style={{ flex: 1 }}
          aria-label="सवाल लिखिए"
        />
        <Button type="submit" size="md" disabled={disabled || value.trim() === ''}>
          पूछिए
        </Button>
      </Group>
    </form>
  );
}

export interface MicNoticeProps {
  problem: ListenFailure | null;
  voiceSupported: boolean;
}

/**
 * What to do when voice is unavailable.
 *
 * Says it in Hindi and English both, because the person who needs to change a
 * browser setting may not be the person who cannot read.
 */
export function MicNotice({ problem, voiceSupported }: MicNoticeProps) {
  if (!voiceSupported) {
    return (
      <Paper withBorder radius="md" p="sm" bg="yellow.0">
        <Text fw={600}>आवाज़ के लिए Chrome में खोलें</Text>
        <Text size="sm" c="dimmed">
          Open in Chrome for voice. कीपैड और लिखकर पूछना यहाँ भी काम करता है.
        </Text>
      </Paper>
    );
  }

  if (problem === null) return null;

  const message: Record<ListenFailure, { hi: string; en: string }> = {
    'permission-denied': {
      hi: 'माइक की अनुमति नहीं मिली। कीपैड या लिखकर पूछिए।',
      en: 'Mic blocked. In Chrome: click the icon left of the address bar → Site settings → Microphone → Allow.',
    },
    'no-mic': {
      hi: 'माइक नहीं मिला। कीपैड या लिखकर पूछिए।',
      en: 'No microphone found. Use the keypad or type instead.',
    },
    network: {
      hi: 'आवाज़ पहचानने के लिए इंटरनेट नहीं मिला। लिखकर पूछिए।',
      en: 'Speech recognition needs a network. Type your question instead.',
    },
    'not-supported': {
      hi: 'आवाज़ के लिए Chrome में खोलें।',
      en: 'Open in Chrome for voice.',
    },
    'no-speech': { hi: 'कुछ सुनाई नहीं दिया। दोबारा दबाइए।', en: '' },
    aborted: { hi: '', en: '' },
    unknown: {
      hi: 'आवाज़ में दिक्कत आई। दोबारा दबाइए या लिखिए।',
      en: '',
    },
  };

  const text = message[problem];
  if (text.hi === '') return null;

  return (
    <Paper withBorder radius="md" p="sm" bg="yellow.0" role="alert">
      <Text fw={600}>{text.hi}</Text>
      {text.en !== '' && (
        <Text size="sm" c="dimmed">
          {text.en}
        </Text>
      )}
    </Paper>
  );
}
