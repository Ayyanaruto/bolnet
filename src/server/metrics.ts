/**
 * Prometheus metrics.
 *
 * Chosen to answer the questions that actually matter when this is running
 * for real: how long a caller waited, which tier the price came from, and
 * whether upstream is healthy. Latency is recorded per stage because a slow
 * turn is useless information without knowing which stage was slow.
 */

import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';

export class Metrics {
  readonly registry = new Registry();

  /** Seconds per stage of a turn: nlu, data, answer, stt, tts. */
  readonly stageSeconds: Histogram<'stage'>;

  /** Turns completed, by outcome and which tier served the price. */
  readonly turns: Counter<'status' | 'freshness'>;

  /** Where each answered price came from. */
  readonly dataSource: Counter<'source'>;

  /** Upstream failures, by cause. */
  readonly upstreamErrors: Counter<'kind'>;

  /** Breaker state as a number, because Prometheus has no enum. */
  readonly breakerState: Gauge<string>;

  /** Which understanding path answered: the model or the rules. */
  readonly nluPath: Counter<'path'>;

  /** Rows dropped before anyone could hear them, by reason. */
  readonly rowsRejected: Counter<'reason'>;

  /** Refresh cycle outcomes. */
  readonly refreshSeconds: Histogram<string>;
  readonly refreshRecords: Counter<string>;

  /** How much the store holds, which is what readiness depends on. */
  readonly storedRecords: Gauge<string>;

  constructor() {
    collectDefaultMetrics({ register: this.registry });

    this.stageSeconds = new Histogram({
      name: 'bolnet_stage_duration_seconds',
      help: 'Duration of each stage of a turn',
      labelNames: ['stage'],
      // Bucketed around the phone tool's 3s budget, so the SLO is readable
      // straight off the histogram.
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 8],
      registers: [this.registry],
    });

    this.turns = new Counter({
      name: 'bolnet_turns_total',
      help: 'Conversation turns completed',
      labelNames: ['status', 'freshness'],
      registers: [this.registry],
    });

    this.dataSource = new Counter({
      name: 'bolnet_data_source_total',
      help: 'Which tier served the price',
      labelNames: ['source'],
      registers: [this.registry],
    });

    this.upstreamErrors = new Counter({
      name: 'bolnet_upstream_errors_total',
      help: 'Upstream failures by cause',
      labelNames: ['kind'],
      registers: [this.registry],
    });

    this.breakerState = new Gauge({
      name: 'bolnet_breaker_state',
      help: 'Circuit breaker: 0 closed, 1 half-open, 2 open',
      registers: [this.registry],
    });

    this.nluPath = new Counter({
      name: 'bolnet_nlu_path_total',
      help: 'Which parser produced the reading: llm or rules',
      labelNames: ['path'],
      registers: [this.registry],
    });

    this.rowsRejected = new Counter({
      name: 'bolnet_rows_rejected_total',
      help: 'Upstream rows dropped before they could be spoken',
      labelNames: ['reason'],
      registers: [this.registry],
    });

    this.refreshSeconds = new Histogram({
      name: 'bolnet_refresh_duration_seconds',
      help: 'Duration of a refresh cycle',
      buckets: [1, 5, 15, 30, 60, 120, 300],
      registers: [this.registry],
    });

    this.refreshRecords = new Counter({
      name: 'bolnet_refresh_records_total',
      help: 'Records written by the refresher',
      registers: [this.registry],
    });

    this.storedRecords = new Gauge({
      name: 'bolnet_stored_records',
      help: 'Records currently held in the store',
      registers: [this.registry],
    });
  }

  /** Times a function and records it against a stage. */
  async time<T>(stage: string, fn: () => Promise<T>): Promise<T> {
    const end = this.stageSeconds.startTimer({ stage });
    try {
      return await fn();
    } finally {
      end();
    }
  }

  async render(): Promise<string> {
    return this.registry.metrics();
  }

  get contentType(): string {
    return this.registry.contentType;
  }
}

export const BREAKER_STATE_VALUES = { closed: 0, 'half-open': 1, open: 2 } as const;
