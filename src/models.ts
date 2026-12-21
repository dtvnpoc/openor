import { Model } from "@opencode/plugin"
import { providerID, RUNTIME_PACKAGE, trimUrl } from "./config.ts"

const KIND_PACKAGE: Record<string, string> = {
  image: `${RUNTIME_PACKAGE}/images`,
  embedding: `${RUNTIME_PACKAGE}/embeddings`,
}
const COMBO_OWNER = "combo"
const FALLBACK_LIMIT = { context: 200_000, output: 32_000 }
const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const
type Cost = NonNullable<Model.Info["cost"]>[number]

/** Prices in USD per million tokens. */
interface ApiPriceTier {
  input?: number
  output?: number
  cached?: number
  cache_creation?: number
  reasoning?: number
}

interface ApiPricing extends ApiPriceTier {
  /** Same prices in USD per token, as strings. */
  prompt?: string
  completion?: string
  input_cache_read?: string
  input_cache_write?: string
  long_context?: ApiPriceTier & { threshold?: number }
}

interface ApiModel {
  id: string
  owned_by?: string
  parent?: string | null
  name?: string
  description?: string
  type?: string
  subtype?: string
  family?: string
  release_date?: string
  context_length?: number
  max_input_tokens?: number
  max_output_tokens?: number
  input_modalities?: string[]
  output_modalities?: string[]
  capabilities?: {
    tool_calling?: boolean
    reasoning?: boolean
    vision?: boolean
    temperature?: boolean
    audio_input?: boolean
    video_input?: boolean
    file_input?: boolean
    effort_tiers?: string[]
  }
  pricing?: ApiPricing
}

interface ModelGroup {
  id: string
  /** Metadata for the group, with gaps filled from its other members. */
  meta: ApiModel
  members: ApiModel[]
  tiers: Set<string>
  /** The fullest `effort_tiers` array the API supplied, used to order variants. */
  order: readonly string[]
  /** Whether the group ID is a model the server actually serves. */
  baseServed: boolean
  /** For suffix-only families, the real server ID backing each tier. */
  tierIDs: Map<string, string>
  /** Set when the metadata came from a tier entry, so its name carries the tier. */
  nameTier?: string
}

const isCombo = (m: ApiModel) => m.owned_by === COMBO_OWNER
const kindOf = (m: ApiModel) => m.type ?? "chat"

const positiveInt = (n: unknown) =>
  typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined

const price = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined)

/** Converts a per-token price string to USD per million tokens. */
const perMillion = (perToken?: string) => {
  const n = perToken === undefined ? NaN : Number(perToken)
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e15) / 1e9 : undefined
}

async function fetchModelList(baseURL: string, apiKey?: string): Promise<ApiModel[]> {
  const url = `${trimUrl(baseURL)}/models`
  const headers: Record<string, string> = {}
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const res = await fetch(url, { headers })
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status} ${res.statusText}`)
  const data = ((await res.json()) as { data?: ApiModel[] }).data ?? []
  return data.filter((m) => typeof m?.id === "string" && m.id.length > 0)
}

// ---------------------------------------------------------------------------
 // Field mapping
// ---------------------------------------------------------------------------

function costEntry(input: number, output: number, read: number, write: number): Cost {
  return {
    input: input as Cost["input"],
    output: output as Cost["output"],
    cache: { read: read as Cost["cache"]["read"], write: write as Cost["cache"]["write"] },
  }
}

/** Base price, plus a context tier when the API advertises long-context pricing. */
function resolveCost(p?: ApiPricing): Cost[] {
  if (!p) return []
  const input = price(p.input) ?? perMillion(p.prompt)
  const output = price(p.output) ?? perMillion(p.completion)
  if (input === undefined || output === undefined) return []
  const read = price(p.cached) ?? perMillion(p.input_cache_read) ?? 0
  const write = price(p.cache_creation) ?? perMillion(p.input_cache_write) ?? 0
  const costs = [costEntry(input, output, read, write)]

  const long = p.long_context
  const size = positiveInt(long?.threshold)
  if (long && size) {
    costs.push({
      tier: { type: "context", size },
      ...costEntry(
        price(long.input) ?? input,
        price(long.output) ?? output,
        price(long.cached) ?? read,
        price(long.cache_creation) ?? write,
      ),
    })
  }
  return costs
}

function resolveLimit(m: ApiModel): Model.Info["limit"] {
  const input = positiveInt(m.max_input_tokens)
  const context = positiveInt(m.context_length) ?? input ?? FALLBACK_LIMIT.context
  const output = Math.min(positiveInt(m.max_output_tokens) ?? FALLBACK_LIMIT.output, context)
  return { context, output, ...(input && input < context ? { input } : {}) }
}

function defaultInput(m: ApiModel, kind: string): string[] {
  if (kind === "audio" && m.subtype === "transcription") return ["audio"]
  const c = m.capabilities ?? {}
  return [
    "text",
    ...(c.vision ? ["image"] : []),
    ...(c.audio_input ? ["audio"] : []),
    ...(c.video_input ? ["video"] : []),
    ...(c.file_input ? ["pdf"] : []),
  ]
}

function defaultOutput(m: ApiModel, kind: string): string[] {
  if (kind === "image" || kind === "video") return [kind]
  if (kind === "audio" && m.subtype === "speech") return ["audio"]
  if (kind === "embedding") return ["embedding"]
  return ["text"]
}

function resolveCapabilities(m: ApiModel, kind: string): Model.Info["capabilities"] {
  const temperature = m.capabilities?.temperature
  const input = m.input_modalities?.length ? m.input_modalities : defaultInput(m, kind)
  return {
    // Image/video/audio/embedding endpoints never run an agent loop.
    tools: kind === "chat" && (m.capabilities?.tool_calling ?? false),
    // The gateway lists image models as text-only, but they accept reference images for edits.
    input: kind === "image" && !input.includes("image") ? [...input, "image"] : input,
    output: m.output_modalities?.length ? m.output_modalities : defaultOutput(m, kind),
    ...(typeof temperature === "boolean" ? { temperature } : {}),
  }
}

// ---------------------------------------------------------------------------
 // Effort-tier grouping
// ---------------------------------------------------------------------------

const EFFORT_ALT = EFFORT_ORDER.join("|")
const EFFORT_TRAILING = new RegExp(`-(${EFFORT_ALT})$`)
const EFFORT_SEGMENT = new RegExp(`-(${EFFORT_ALT})(?=-)`)

/**
 * Split a model ID into its base and effort tier. A trailing tier wins, so
 * `qwen3.8-max-prime-high` keeps `max` as part of the name and uses `high`,
 * while `gpt-5-6-sol-max-priority` still resolves to `gpt-5-6-sol-priority`.
 */
function splitEffort(id: string): { base: string; tier?: string } {
  const trailing = id.match(EFFORT_TRAILING)
  if (trailing) return { base: id.slice(0, trailing.index), tier: trailing[1] }
  const segment = id.match(EFFORT_SEGMENT)
  if (segment)
    return {
      base: id.slice(0, segment.index) + id.slice(segment.index! + segment[0].length),
      tier: segment[1],
    }
  return { base: id }
}

/**
 * Every API entry ends up either as a model or as a variant of one: effort-suffixed
 * chat entries (`-low`, `-high`, ...) fold into their base model. Combos are curated
 * products rather than reasoning ladders, so they never fold.
 */
function groupModels(entries: ApiModel[]): ModelGroup[] {
  const groupable = (m: ApiModel) => !isCombo(m) && kindOf(m) === "chat"
  const served = new Set(entries.filter(groupable).map((m) => m.id))

  const siblings = new Map<string, Set<string>>()
  for (const m of entries) {
    if (!groupable(m)) continue
    const { base, tier } = splitEffort(m.id)
    if (!tier) continue
    const set = siblings.get(base) ?? new Set<string>()
    set.add(tier)
    siblings.set(base, set)
  }
  // A family needs two tier siblings, or a plain base the server already serves.
  const isFamily = (base: string) => (siblings.get(base)?.size ?? 0) >= 2 || served.has(base)

  const groups = new Map<string, ModelGroup>()
  for (const m of entries) {
    const tiers = m.capabilities?.effort_tiers ?? []
    const split = groupable(m) ? splitEffort(m.id) : { base: m.id, tier: undefined }
    const suffix = split.tier !== undefined && isFamily(split.base) ? split.tier : undefined
    const id = suffix ? split.base : m.id

    let group = groups.get(id)
    if (!group) {
      group = {
        id,
        meta: m,
        members: [],
        tiers: new Set(),
        order: [],
        baseServed: false,
        tierIDs: new Map(),
        nameTier: suffix,
      }
      groups.set(id, group)
    }
    group.members.push(m)
    for (const tier of tiers) group.tiers.add(tier)
    // Keep the API's own ordering from whichever entry advertised the fullest ladder.
    if (tiers.length > group.order.length) group.order = tiers
    if (suffix) {
      group.tiers.add(suffix)
      group.tierIDs.set(suffix, m.id)
      continue
    }
    // Prefer the unsuffixed entry's metadata when the server serves it directly.
    group.meta = m
    group.baseServed = true
    group.nameTier = undefined
  }

  for (const group of groups.values()) {
    // Fill fields the chosen entry lacks (pricing, limits, ...) from its siblings.
    const others = group.members.filter((m) => m !== group.meta).reverse()
    group.meta = Object.assign({}, ...others, group.meta)
  }
  return [...groups.values()]
}

/**
 * Order a group's tiers by the API's own `effort_tiers` sequence, falling back to the
 * canonical ladder for suffix-only families that advertise no array.
 */
function orderedTiers(group: ModelGroup): string[] {
  const source: readonly string[] = group.order.length ? group.order : EFFORT_ORDER
  const rank = new Map(source.map((t, i) => [t, i]))
  const tiers = group.baseServed ? [...group.tiers] : [...group.tierIDs.keys()]
  return tiers.sort((a, b) => (rank.get(a) ?? source.length) - (rank.get(b) ?? source.length))
}

function buildVariants(group: ModelGroup, tiers: string[]): Model.Info["variants"] {
  return tiers.map((tier) => {
    const id = Model.VariantID.make(tier)
    // Served base: the tier is applied through the reasoning effort control.
    if (group.baseServed) return { id, settings: { reasoningEffort: tier } }
    // Synthesized base: route to the real server ID; its suffix already sets the effort.
    return { id, body: { model: group.tierIDs.get(tier)! } }
  })
}

function displayName(group: ModelGroup): string {
  const name = group.meta.name ?? group.id
  if (!group.nameTier) return name
  return name.replace(new RegExp(`[\\s_-]+${group.nameTier}$`, "i"), "") || group.id
}

function buildModel(group: ModelGroup): Model.Info {
  const m = group.meta
  const kind = kindOf(m)
  const tiers = orderedTiers(group)
  const released = m.release_date ? Date.parse(m.release_date) : NaN
  // A synthesized base ID is not served, so requests without a variant need a real ID.
  const fallbackTier = tiers.includes("medium") ? "medium" : tiers[0]
  const fallbackID = group.baseServed || !fallbackTier ? undefined : group.tierIDs.get(fallbackTier)

  return {
    ...Model.Info.default(providerID, Model.ID.make(group.id)),
    name: displayName(group),
    ...(kind === "chat" ? {} : { type: kind as Model.Info["type"] }),
    ...(KIND_PACKAGE[kind] ? { package: KIND_PACKAGE[kind] } : {}),
    ...(m.family ? { family: Model.Family.make(m.family) } : {}),
    ...(fallbackID ? { body: { model: fallbackID } } : {}),
    // Claude behind an OpenAI-compatible gateway still needs Anthropic cache markers.
    ...(kind === "chat" && /claude/i.test(`${m.family ?? ""} ${group.id}`)
      ? { compatibility: { cacheFormat: "anthropic" as const } }
      : {}),
    capabilities: resolveCapabilities(m, kind),
    variants: buildVariants(group, tiers),
    ...(Number.isFinite(released) ? { time: { released } } : {}),
    limit: resolveLimit(m),
    cost: resolveCost(m.pricing),
  }
}


export async function discoverModels(baseURL: string, apiKey: string): Promise<Model.Info[]> {
  return groupModels(await fetchModelList(baseURL, apiKey)).map(buildModel)
}
