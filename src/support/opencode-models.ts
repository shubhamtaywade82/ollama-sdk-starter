/**
 * Dynamic free-model discovery for OpenCode Go.
 *
 * Queries `GET /v1/models` at runtime instead of hardcoding model ids, so the
 * starter and multi-agent runner keep working as OpenCode adds or retires
 * zero-cost models.
 */
import type { OpenCodeGoClient, OpenCodeGoModelItem } from '@nemesis-oss/ollama-sdk';

export interface DiscoveredFreeModel {
  readonly id: string;
  readonly name: string;
  readonly contextLimit: number | undefined;
  readonly maxOutputTokens: number | undefined;
  readonly training: boolean;
  readonly zdr: boolean;
  readonly limitedRegions: boolean;
}

export interface RoleModelAssignment {
  readonly planner: DiscoveredFreeModel;
  readonly builder: DiscoveredFreeModel;
  readonly reviewer: DiscoveredFreeModel;
  readonly pool: readonly DiscoveredFreeModel[];
}

function isZeroCost(model: OpenCodeGoModelItem): boolean {
  const go = model.go as { monthly_usage?: unknown } | undefined;
  if (go && go.monthly_usage === null) return true;

  const cost = model.cost as
    | { text?: { input?: { price?: number }; output?: { price?: number } } }
    | undefined;
  const inputPrice = cost?.text?.input?.price;
  const outputPrice = cost?.text?.output?.price;
  return inputPrice === 0 && outputPrice === 0;
}

function isChatCapable(model: OpenCodeGoModelItem): boolean {
  // Skip embedding/decision-only entries if any ever appear at $0.
  return !/embedding|decision/i.test(model.id);
}

function toFreeModel(model: OpenCodeGoModelItem): DiscoveredFreeModel {
  const go = model.go as
    | { training?: boolean; zdr?: boolean; limited_regions?: boolean }
    | undefined;
  return {
    id: model.id,
    name: model.name ?? model.id,
    contextLimit: model.limit?.context,
    maxOutputTokens: model.limit?.output,
    training: Boolean(go?.training),
    zdr: Boolean(go?.zdr),
    limitedRegions: Boolean(go?.limited_regions),
  };
}

/**
 * Fetches all currently zero-cost chat models from OpenCode Go.
 * Prefers globally available models (`limitedRegions: false`) first, keeping
 * regional models as peers when available in the caller's region.
 */
export async function discoverFreeModels(
  client: OpenCodeGoClient,
): Promise<readonly DiscoveredFreeModel[]> {
  const catalog = await client.listModels();
  const free = (catalog.data ?? []).filter((m) => isZeroCost(m) && isChatCapable(m)).map(toFreeModel);
  if (free.length === 0) {
    throw new Error(
      'No zero-cost chat models are currently listed by OpenCode Go (/v1/models).',
    );
  }
  return free.sort((a, b) => Number(a.limitedRegions) - Number(b.limitedRegions));
}

function pickModel(
  pool: readonly DiscoveredFreeModel[],
  preferredId: string | undefined,
  fallbackIndex: number,
): DiscoveredFreeModel {
  if (preferredId) {
    const match = pool.find((m) => m.id === preferredId);
    if (match) return match;
    return {
      id: preferredId,
      name: preferredId,
      contextLimit: undefined,
      maxOutputTokens: undefined,
      training: false,
      zdr: false,
      limitedRegions: false,
    };
  }
  return pool[fallbackIndex % pool.length]!;
}

/**
 * Spreads Planner / Builder / Reviewer across distinct discovered free models
 * whenever more than one free model is available.
 */
export function assignRoleModels(
  pool: readonly DiscoveredFreeModel[],
  overrides: {
    readonly planner?: string | undefined;
    readonly builder?: string | undefined;
    readonly reviewer?: string | undefined;
  } = {},
): RoleModelAssignment {
  return {
    planner: pickModel(pool, overrides.planner, 0),
    builder: pickModel(pool, overrides.builder, pool.length > 1 ? 1 : 0),
    reviewer: pickModel(pool, overrides.reviewer, pool.length > 2 ? 2 : 0),
    pool,
  };
}

export function formatPrivacySummary(models: readonly DiscoveredFreeModel[]): string {
  const anyTrains = models.some((m) => m.training);
  const allZdr = models.every((m) => m.zdr);
  if (anyTrains || !allZdr) {
    return `training=${anyTrains}, zdr=${allZdr} — use non-sensitive prompts only`;
  }
  return 'training=false, zdr=true';
}
