/**
 * Assembles the data layer and hands back a handle the app and shutdown can
 * both hold.
 *
 * Kept out of index.ts so tests can build the whole stack over an in-memory
 * database, and out of app.ts so the HTTP layer stays unaware of how prices
 * are obtained.
 */

import { resolve } from 'node:path';
import type { Logger } from 'pino';
import type { Capabilities } from '../shared/types.js';
import type { Config } from './config.js';
import type { Readiness } from './readiness.js';
import { PriceStore } from './sources/store.js';
import { DataGovSource } from './sources/datagov.js';
import { CircuitBreaker } from './sources/breaker.js';
import { Refresher } from './sources/refresher.js';
import { loadSeedIfNeeded, type SeedLoadResult } from './sources/seed.js';
import { PriceService } from './core/priceService.js';
import { CommodityDictionary, loadCommodityDictionary } from './nlu/commodities.js';
import { MarketIndex } from './nlu/markets.js';
import { RuleParser, type ConversationParser } from './nlu/parser.js';
import { HybridParser } from './nlu/hybridParser.js';
import { OpenAiProvider } from './nlu/llm/openai.js';
import { MemorySessionStore, type SessionStore } from './session/store.js';
import { TurnEngine } from './engine/turnEngine.js';
import { EventHub } from './events.js';
import { SarvamVoice } from './voice/sarvam.js';
import { Metrics } from './metrics.js';
import { MandiPriceTool } from './tools/mandiPrice.js';
import { AnswerBuilder } from './answer/builder.js';

/** How many crops the refresher keeps warm, from the dictionary's order. */
const REFRESH_TOP_CROPS = 30;

export interface DataLayer {
  store: PriceStore;
  service: PriceService;
  dictionary: CommodityDictionary;
  markets: MarketIndex;
  parser: ConversationParser;
  /** True only when the LLM path is actually wired, not merely keyed. */
  llmActive: boolean;
  sessions: SessionStore;
  engine: TurnEngine;
  events: EventHub;
  /** The phone channel's lookup, sharing the engine's resolver and wording. */
  mandiPriceTool: MandiPriceTool;
  refresher: Refresher | null;
  breaker: CircuitBreaker;
  /** Absent when SARVAM_API_KEY is not set. */
  sarvam: SarvamVoice | undefined;
  metrics: Metrics;
  seedResult: SeedLoadResult;
  getCapabilities: () => Capabilities;
  shutdown: () => Promise<void>;
}

export interface DataLayerOptions {
  config: Config;
  logger: Logger;
  readiness: Readiness;
  /** Overridable for tests. */
  dbPath?: string;
  seedPath?: string;
  commoditiesPath?: string;
  /** Tests disable this to avoid background work. */
  startRefresher?: boolean;
}

export function buildDataLayer(options: DataLayerOptions): DataLayer {
  const { config, logger, readiness } = options;

  const dbPath = options.dbPath ?? resolve(process.cwd(), config.DB_PATH);
  const seedPath = options.seedPath ?? resolve(process.cwd(), 'data/seed.json');
  const commoditiesPath =
    options.commoditiesPath ?? resolve(process.cwd(), 'data/commodities.json');

  const dictionary = loadCommodityDictionary(commoditiesPath);
  const store = new PriceStore({ path: dbPath, logger });

  // Cold start: fill an empty store so a keyless clone can answer immediately.
  // A store that already holds data is left alone, so a restart never buries
  // fresh prices under the committed file.
  const seedResult = loadSeedIfNeeded(store, seedPath, logger);

  const metrics = new Metrics();
  const breaker = new CircuitBreaker({ threshold: 3, resetMs: 60_000 });

  // Speech is an upgrade over the browser's own, never a requirement.
  const sarvam =
    config.SARVAM_API_KEY === undefined
      ? undefined
      : new SarvamVoice({ apiKey: config.SARVAM_API_KEY, logger });

  const live =
    config.liveDataEnabled && config.DATAGOV_API_KEY !== undefined
      ? new DataGovSource({
          apiKey: config.DATAGOV_API_KEY,
          resourceId: config.DATAGOV_RESOURCE_ID,
          logger,
          breaker,
        })
      : undefined;

  const service = new PriceService({
    store,
    live,
    logger,
    refreshIntervalMin: config.REFRESH_INTERVAL_MIN,
  });

  // Built from the store, so markets that first appear in a live refresh
  // become matchable without a code change.
  const markets = new MarketIndex(store.listMarkets());
  const rules = new RuleParser(dictionary);

  // Understanding upgrades when a key is present, and degrades silently when
  // the model is slow or unavailable: the rule parse is computed every time
  // and is the floor the answer cannot drop below.
  const llm =
    config.OPENAI_API_KEY === undefined
      ? undefined
      : new OpenAiProvider({
          apiKey: config.OPENAI_API_KEY,
          model: config.OPENAI_MODEL,
          logger,
        });

  const parser: ConversationParser =
    llm === undefined
      ? rules
      : new HybridParser({
          rules,
          llm,
          dictionary,
          logger,
          onDecision: (path) => metrics.nluPath.inc({ path }),
        });

  const sessions = new MemorySessionStore();
  const events = new EventHub();

  const engine = new TurnEngine({
    service,
    store,
    dictionary,
    markets,
    parser,
    sessions,
    logger,
    onStep: (sessionId, step) => events.publish(sessionId, step),
  });

  // One AnswerBuilder shared with the tool, so the phone and the web cannot
  // word the same answer differently.
  const answers = new AnswerBuilder({ dictionary });
  const mandiPriceTool = new MandiPriceTool({
    service,
    store,
    dictionary,
    markets,
    answers,
    logger,
  });

  let refresher: Refresher | null = null;
  if (live !== undefined) {
    refresher = new Refresher({
      store,
      live,
      logger,
      commodities: dictionary.canonicalNames().slice(0, REFRESH_TOP_CROPS),
      states: config.REFRESH_STATES.split(',')
        .map((s) => s.trim())
        .filter((s) => s !== ''),
      intervalMin: config.REFRESH_INTERVAL_MIN,
      breaker,
      onCycleComplete: () => {
        const cycle = refresher?.lastCycle;
        if (cycle !== undefined && cycle !== null) {
          metrics.refreshSeconds.observe(cycle.durationMs / 1000);
          metrics.refreshRecords.inc(cycle.recordsWritten);
        }
        metrics.storedRecords.set(store.count());
        service.invalidateHotCache();
        // New markets may have appeared, so the index is rebuilt rather than
        // left describing yesterday's list.
        markets.rebuild(store.listMarkets());
      },
    });

    if (options.startRefresher !== false) refresher.start();
  }

  // --- readiness ---
  // Each check reports something that was actually verified, so /api/ready
  // cannot claim a capability the instance does not have.
  readiness.register('store', () => {
    const stats = store.stats();
    return {
      name: 'store',
      ok: true,
      detail: `${stats.records} records, ${stats.markets} markets`,
    };
  });

  readiness.register('prices-available', () => {
    const count = store.count();
    return {
      name: 'prices-available',
      // An empty store cannot answer a caller, which is precisely what
      // readiness is for. With a key the refresher will fill it shortly.
      ok: count > 0,
      detail: count > 0 ? `${count} records` : 'store is empty',
    };
  });

  readiness.register('commodities', () => ({
    name: 'commodities',
    ok: dictionary.entries.length > 0,
    detail: `${dictionary.entries.length} crops, ${dictionary.size} synonyms`,
  }));

  readiness.register('market-index', () => ({
    name: 'market-index',
    // A caller cannot be understood without this, so an empty index is not
    // ready even though the process is healthy.
    ok: markets.size > 0,
    detail: `${markets.size} markets`,
  }));

  const getCapabilities = (): Capabilities => {
    const stats = store.stats();
    return {
      voice: config.SARVAM_API_KEY ? 'sarvam' : 'browser',
      // Reports what is actually wired, not merely what a key implies. An
      // unimplemented provider must never show as active.
      nlu: llm !== undefined ? 'openai' : 'rules',
      // What the next answer would most likely come from.
      // What the store is actually serving, not what a key implies. Having
      // DATAGOV_API_KEY set says a live call is permitted, never that one has
      // succeeded: production reported "live" for a day while every fetch was
      // refused by upstream and every answer came from the seed. A badge is a
      // claim about the data, and this one was false.
      data: stats.predominantSource ?? (live === undefined ? 'seed' : 'cache'),
      breaker: breaker.state,
      lastRefreshAt: refresher?.lastRefreshAt ?? null,
      phoneTool: config.BOLNET_TOOL_TOKEN ? 'secured' : 'open',
    };
  };

  const shutdown = async (): Promise<void> => {
    // Order matters: stop producing work, then release the handle the work used.
    if (refresher !== null) await refresher.stop();
    store.close();
  };

  metrics.storedRecords.set(store.count());

  logger.info(
    {
      dbPath,
      records: store.count(),
      markets: store.stats().markets,
      seed: seedResult.status,
      liveSource: live !== undefined,
      crops: dictionary.entries.length,
      marketIndex: markets.size,
      sarvamVoice: sarvam !== undefined,
      llm: llm === undefined ? 'rules' : config.OPENAI_MODEL,
    },
    'data layer ready',
  );

  return {
    store,
    service,
    dictionary,
    markets,
    parser,
    llmActive: llm !== undefined,
    sessions,
    engine,
    events,
    mandiPriceTool,
    refresher,
    breaker,
    sarvam,
    metrics,
    seedResult,
    getCapabilities,
    shutdown,
  };
}
