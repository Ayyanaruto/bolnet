/**
 * The right column: "what Bolnet is doing".
 *
 * This panel is the honesty surface. It shows the steps a turn went through
 * and the official record the spoken number came from, so a judge — or a
 * farmer's literate neighbour — can check the answer against the source rather
 * than taking it on trust.
 */

import { Badge, Box, Group, Paper, Stack, Table, Text, Timeline } from '@mantine/core';
import type { PriceRecord, Step } from '../../shared/types.js';

const STAGE_COLOR: Record<Step['stage'], string> = {
  heard: 'gray',
  understood: 'blue',
  fetching: 'yellow',
  fetched: 'teal',
  answered: 'bolnet',
  error: 'red',
};

export function StepLog({ steps }: { steps: Step[] }) {
  if (steps.length === 0) {
    return (
      <Text c="dimmed" size="sm">
        कोई सवाल पूछिए — यहाँ दिखेगा कि बोलनेट क्या कर रहा है।
      </Text>
    );
  }

  // Newest turns matter most, but order within a turn must stay readable, so
  // the list keeps its natural order and the container scrolls.
  const recent = steps.slice(-14);

  return (
    <Box style={{ maxHeight: 320, overflowY: 'auto' }} aria-live="polite" aria-label="प्रगति">
      <Timeline bulletSize={18} lineWidth={2}>
        {recent.map((step) => (
          <Timeline.Item
            key={`${step.seq}-${step.at}`}
            color={STAGE_COLOR[step.stage]}
            title={
              <Text size="sm" fw={500}>
                {step.text}
              </Text>
            }
          >
            <Text size="xs" c="dimmed">
              {step.stage}
            </Text>
          </Timeline.Item>
        ))}
      </Timeline>
    </Box>
  );
}

/**
 * The official record card.
 *
 * Shows every field the answer was derived from, including variety and grade,
 * because "onion" at one mandi on one day can carry several prices and the
 * spoken answer necessarily picks one.
 */
export function RecordCard({ record }: { record: PriceRecord | null }) {
  if (record === null) {
    return (
      <Text c="dimmed" size="sm">
        जवाब मिलने पर सरकारी रिकॉर्ड यहाँ दिखेगा।
      </Text>
    );
  }

  const perKg = Math.round(record.modalPrice / 100);
  const rows: Array<[string, string]> = [
    ['मंडी', record.market],
    ['ज़िला / राज्य', `${record.district}, ${record.state}`],
    ['फसल', record.commodity],
    ['किस्म', record.variety === '' ? '—' : record.variety],
    ['ग्रेड', record.grade === '' ? '—' : record.grade],
    ['मंडी की तारीख़', record.arrivalDate],
    ['सबसे कम', `₹${record.minPrice.toLocaleString('en-IN')}`],
    ['सबसे ज़्यादा', `₹${record.maxPrice.toLocaleString('en-IN')}`],
    ['मॉडल भाव', `₹${record.modalPrice.toLocaleString('en-IN')} / क्विंटल`],
    ['लगभग प्रति किलो', `₹${perKg.toLocaleString('en-IN')}`],
  ];

  return (
    <Stack gap="xs">
      <Group justify="space-between" align="center">
        <Text fw={700} size="lg">
          सरकारी रिकॉर्ड
        </Text>
        <Badge
          variant="light"
          color={record.source === 'live' ? 'teal' : record.source === 'cache' ? 'bolnet' : 'gray'}
        >
          {record.source}
        </Badge>
      </Group>

      <Table withRowBorders={false} verticalSpacing={4}>
        <Table.Tbody>
          {rows.map(([label, value]) => (
            <Table.Tr key={label}>
              <Table.Td style={{ color: 'var(--mantine-color-dimmed)', width: '48%' }}>
                {label}
              </Table.Td>
              <Table.Td style={{ fontWeight: 600 }}>{value}</Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>

      <Text size="xs" c="dimmed">
        स्रोत: {record.sourceName}
      </Text>
    </Stack>
  );
}

export function Panel({ steps, record }: { steps: Step[]; record: PriceRecord | null }) {
  return (
    <Stack gap="lg">
      <Paper withBorder radius="md" p="md">
        <Text fw={700} size="lg" mb="sm">
          बोलनेट क्या कर रहा है
        </Text>
        <StepLog steps={steps} />
      </Paper>

      <Paper withBorder radius="md" p="md">
        <RecordCard record={record} />
      </Paper>
    </Stack>
  );
}
