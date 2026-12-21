import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ConnectorError } from "../errors.js";
import type { ApiRouteDependencies } from "../routes/api-routes.js";
import type { UpstreamRouteId, UpstreamRouteParams } from "../upstream/route-registry.js";
import { isMotorEngineId } from "../upstream/route-registry.js";
import type { UpstreamEnvelope } from "../upstream/upstream-client.js";
import { articleRows, chooseCatalog, matchesMake, matchesModel, modelVehicleIds, normalizeLabel, reportedArticleCount, requireEnvelope, rows, sha256, sourceRevision, textField } from "./projections.js";
import { articleReference, decodeReference, encodeReference, type SourceReference } from "./references.js";
import { collectMarkupBindings, type ArticleLinkBinding } from "./asset-bindings.js";
import type { AssetTarget } from "../content/url-rewriter.js";
import { normalizeHtml } from "../content/html-normalizer.js";

const PAGE_SIZE = 100;
const FORD_NAME_LOOKUP_LIMIT = 16;
const ARTICLE_LINK_PREFERENCE = 'include="article-link-bindings"';
type RecordValue = Record<string, unknown>;
type SourceContext = { requestId: string; request: FastifyRequest; reply: FastifyReply; deps: ApiRouteDependencies };
type Fetched = { envelope: UpstreamEnvelope<unknown>; bytes: Buffer };
type VehicleSelector = { year: number; make: string; model: string; vin?: string };
type ModelMatches = { sources: Buffer[]; catalog: string; vehicles: RecordValue[]; fordModelId?: string; platformMapped?: boolean };

const driveWords = /\b(?:[24]\s*wd|[afr]\s*wd|4\s*x\s*[24]|(?:four|4|two|2|all|front|rear)[ -]+wheel[ -]+drive)\b/gi;
const driveAliases: Record<string, string> = {
  "4x4": "4wd", "4wheeldrive": "4wd", fourwheeldrive: "4wd",
  "4x2": "2wd", "2wheeldrive": "2wd", twowheeldrive: "2wd",
  allwheeldrive: "awd", frontwheeldrive: "fwd", rearwheeldrive: "rwd",
};
const displacementWords = /(?<![\d.])(\d+(?:\.\d+)?)\s*l\b/gi;

function fail(code: string, message: string, status: number, retryable = false): never {
  throw Object.assign(new Error(message), { sourceCode: code, status, retryable });
}
function string(value: unknown, name: string, max = 512, required = true): string {
  if (value === undefined || value === null || value === "") {
    if (required) fail("INVALID_INPUT", `${name} is required`, 400);
    return "";
  }
  if (typeof value !== "string" || value.length > max || /[\r\n\0]/.test(value)) fail("INVALID_INPUT", `${name} is invalid`, 400);
  const trimmed = value.trim();
  if (required && !trimmed) fail("INVALID_INPUT", `${name} is required`, 400);
  return trimmed;
}
function year(value: unknown): number {
  const result = Number(value);
  if (!Number.isInteger(result) || result < 1886 || result > 2200) fail("INVALID_INPUT", "year is invalid", 400);
  return result;
}
function onlyKeys(value: RecordValue, keys: readonly string[]): void {
  for (const key of Object.keys(value)) if (!keys.includes(key)) fail("INVALID_INPUT", `Unsupported parameter: ${key}`, 400);
}
function envelope(ctx: SourceContext, revisions: Buffer[], locator: string) {
  return {
    request_id: ctx.requestId,
    provider: "bankone" as const,
    source_revision: sourceRevision(Buffer.concat(revisions)),
    fetched_at: new Date().toISOString(),
    source_locator: `bankone:${locator}`,
  };
}
function resourceHeaders(ctx: SourceContext, metadata: ReturnType<typeof envelope>, contentHash: string, mediaType: string): void {
  ctx.reply.header("x-provider", metadata.provider);
  ctx.reply.header("x-source-revision", metadata.source_revision);
  ctx.reply.header("x-fetched-at", metadata.fetched_at);
  ctx.reply.header("x-source-locator", metadata.source_locator);
  ctx.reply.header("x-source-sha256", contentHash);
  ctx.reply.header("x-source-media-type", mediaType);
}
function publicBaseUrl(ctx: SourceContext): string {
  return ctx.deps.config.publicBaseUrl ?? `${ctx.request.protocol}://${ctx.request.hostname}`;
}
function locator(route: string, params: RecordValue): string {
  return `${route}:${sha256(Buffer.from(JSON.stringify(params))).slice(0, 24)}`;
}
function marketCode(value: string): string | undefined {
  switch (normalizeLabel(value)) {
    case "us": case "usa": case "unitedstates": case "unitedstatesofamerica": return "US";
    case "ca": case "can": case "canada": return "CA";
    case "mx": case "mex": case "mexico": return "MX";
    default: return undefined;
  }
}
function declaredDisplacement(label: string): number | undefined {
  const litres = new Set(Array.from(label.matchAll(displacementWords), (match) => Number(match[1])));
  return litres.size === 1 ? litres.values().next().value : undefined;
}
function drivetrainLabels(text: string): Set<string> {
  return new Set(Array.from(text.matchAll(driveWords), (match) => {
    const label = normalizeLabel(match[0]);
    return driveAliases[label] ?? label;
  }));
}
function fordFamily(text: string): string {
  return normalizeLabel(text.replace(driveWords, ""));
}

function variantMatch(labels: string, engine: string, requestedEngine: number | undefined,
    requestedDrive: Set<string>, requestedTrim: string): boolean | undefined {
  const knownDrive = drivetrainLabels(labels);
  if (requestedDrive.size && knownDrive.size &&
      (requestedDrive.size !== 1 || knownDrive.size !== 1 || !knownDrive.has([...requestedDrive][0]))) return false;
  const knownEngines = Array.from(`${engine} ${labels}`.matchAll(displacementWords), (match) => Number(match[1]));
  if (requestedEngine !== undefined && knownEngines.some((value) => value !== requestedEngine)) return false;
  if ((requestedDrive.size && !knownDrive.size) || (requestedEngine !== undefined && !knownEngines.length))
    return undefined;
  return !requestedTrim || normalizeLabel(labels).includes(requestedTrim);
}

function advertisedFordModelId(selector: VehicleSelector, model: RecordValue): string {
  let modelId: string;
  try {
    modelId = decodeURIComponent(textField(model, "id"));
  } catch {
    fail("INVALID_UPSTREAM_RESPONSE", "Ford model identity is invalid", 502);
  }
  const [year, make, name, ...suffix] = modelId.split(":");
  if (year !== String(selector.year) || make !== "Ford" || !name || suffix.length ||
      !/^[^:/\\?#%\x00-\x1f\x7f]{1,160}$/.test(name) ||
      fordFamily(name) !== fordFamily(selector.model)) {
    fail("INVALID_UPSTREAM_RESPONSE", "Ford model identity is invalid", 502);
  }
  return modelId;
}

async function mappedFordVehicles(
  ctx: SourceContext, selector: VehicleSelector, sources: Buffer[], models: RecordValue[],
): Promise<ModelMatches> {
  const modelIds = [...new Set(models.filter((model) =>
    fordFamily(textField(model, "modelName", "model", "name")) === fordFamily(selector.model),
  ).map((model) => advertisedFordModelId(selector, model)))];
  if (!modelIds.length) return { sources, catalog: "Motor", vehicles: [] };
  if (modelIds.length !== 1) fail("INVALID_UPSTREAM_RESPONSE", "Ford model identity is ambiguous", 502);
  if (!ctx.deps.config.upstream.allowedContentSources.includes("Motor"))
    fail("UPSTREAM_UNAVAILABLE", "Motor vehicle lookup is unavailable", 502, true);

  const mapping = await fetchSource(ctx, "fordMotorVehicles", { vehicleId: modelIds[0] });
  sources.push(mapping.bytes);
  const body = mapping.envelope.body;
  const namedEngines = new Map<string, string>();
  if (!Array.isArray(body)) fail("INVALID_UPSTREAM_RESPONSE", "Ford engine lookup has an invalid shape", 502);
  for (const row of body) {
    if (!Array.isArray(row?.engines)) fail("INVALID_UPSTREAM_RESPONSE", "Ford engine lookup has an invalid shape", 502);
    for (const engine of row.engines) {
      if (!isMotorEngineId(engine?.id)) fail("INVALID_UPSTREAM_RESPONSE", "Ford engine identity is invalid", 502);
      const name = [textField(row, "model"), textField(engine, "name")].filter(Boolean).join(" ");
      if (namedEngines.has(engine.id) && namedEngines.get(engine.id) !== name)
        fail("INVALID_UPSTREAM_RESPONSE", "Ford engine identity is ambiguous", 502);
      namedEngines.set(engine.id, name);
    }
  }
  const vehicleIds = [...namedEngines.keys()];
  if (!vehicleIds.length) return { sources, catalog: "Motor", vehicles: [], fordModelId: modelIds[0] };
  const confirmed = await confirmedMotorVehicles(ctx, sources, vehicleIds);
  const vehicles = confirmed.map(value => ({
    ...value, fordMappingLabel: namedEngines.get(textField(value, "vehicleId", "id", "vehicle_id")),
  }));
  return { sources, catalog: "Motor", vehicles, fordModelId: modelIds[0] };
}

async function confirmedMotorVehicles(ctx: SourceContext, sources: Buffer[], vehicleIds: string[]) {
  if (!vehicleIds.length) return [];
  if (vehicleIds.length > 200) fail("INVALID_UPSTREAM_RESPONSE", "Vehicle selection exceeds the supported bound", 502);
  const details = await fetchSource(ctx, "motorVehicleBatch", { vehicleIds });
  sources.push(details.bytes);
  const detailBody = details.envelope.body;
  if (!Array.isArray(detailBody) && !(detailBody && typeof detailBody === "object" &&
      Array.isArray((detailBody as RecordValue).items))) {
    fail("INVALID_UPSTREAM_RESPONSE", "Motor engine lookup has an invalid shape", 502);
  }
  const requested = new Set(vehicleIds);
  const vehicles = rows(details.envelope).filter(value =>
    requested.has(textField(value, "vehicleId", "id", "vehicle_id")));
  if (new Set(vehicles.map((item) => textField(item, "vehicleId", "id", "vehicle_id"))).size !== vehicleIds.length)
    fail("INVALID_UPSTREAM_RESPONSE", "Motor lookup did not confirm the mapped engines", 502, true);
  return vehicles;
}

// A platform can cover different bodies and model generations. Match the
// name in whole words, allowing split badges such as “300 S” for “300S”.
function serviceTrim(model: string, serviceModel: string): string | undefined {
  const base = model.replace(/ \([A-Z0-9]{2,4}\)$/, "");
  const words = serviceModel.split(/\s+/);
  const prefix = normalizeLabel(base);
  let length = 1;
  while (length < words.length && normalizeLabel(words.slice(0, length).join(" ")).length < prefix.length)
    length++;
  if (normalizeLabel(words.slice(0, length).join(" ")) !== prefix) return undefined;
  const trim = words.slice(length).join(" ");
  if (prefix === "500" && /^(?:c|e)\b|\bcabrio\b/i.test(trim)) return undefined;
  if (prefix === "wrangler" && /\((JK|JL)\)$/.test(model)) {
    const jk = /^JK\b/i.test(trim);
    if (jk !== model.endsWith("(JK)")) return undefined;
  }
  return trim || serviceModel;
}

type ServiceEngine = { model: string; trim: string; engine: string; name: string };

// The Stellantis roster contains platform IDs. Only confirmed Motor IDs
// may become selectable vehicle references.
async function mappedStellantisVehicles(
  ctx: SourceContext, selector: VehicleSelector, sources: Buffer[], roster: RecordValue[],
): Promise<ModelMatches> {
  const matches = roster.filter(row => normalizeLabel(modelLabel(row)) === normalizeLabel(selector.model));
  if (!matches.length) return { sources, catalog: "Motor", vehicles: [] };
  const name = modelLabel(matches[0]);
  const platform = / \(([A-Z0-9]{2,4})\)$/.exec(name)?.[1];
  const vehicleId = textField(matches[0], "id");
  if (!platform || vehicleId !== String(selector.year) + ":" + platform + ":" + name ||
      matches.some(row => textField(row, "id") !== vehicleId))
    fail("INVALID_UPSTREAM_RESPONSE", "Stellantis model identity is invalid", 502);
  if (!ctx.deps.config.upstream.allowedContentSources.includes("Motor"))
    fail("UPSTREAM_UNAVAILABLE", "Motor vehicle lookup is unavailable", 502, true);

  const mapping = await fetchSource(ctx, "stellantisMotorVehicles", { vehicleId });
  sources.push(mapping.bytes);
  const body = mapping.envelope.body;
  if (!Array.isArray(body)) fail("INVALID_UPSTREAM_RESPONSE", "Invalid platform engine list", 502);
  const engines = new Map<string, ServiceEngine>();
  for (const row of body) {
    const model = textField(row, "model");
    if (!model || !Array.isArray(row?.engines)) fail("INVALID_UPSTREAM_RESPONSE", "Invalid platform model", 502);
    const trim = serviceTrim(name, model);
    if (!trim) continue;
    for (const entry of row.engines) {
      const label = textField(entry, "name");
      if (!isMotorEngineId(entry?.id) || !label) fail("INVALID_UPSTREAM_RESPONSE", "Invalid mapped engine", 502);
      const size = declaredDisplacement(label);
      if (!size || size <= 0) continue;
      const engine = size.toFixed(1) + "L";
      const previous = engines.get(entry.id);
      if (previous && (previous.model !== model || previous.name !== label))
        fail("INVALID_UPSTREAM_RESPONSE", "Conflicting platform engine identities", 502);
      engines.set(entry.id, { model, trim, engine, name: label });
    }
  }
  const records = await confirmedMotorVehicles(ctx, sources, [...engines.keys()]);
  const trimCounts = new Map<string, number>();
  for (const { model, engine } of engines.values()) {
    const key = model + " " + engine;
    trimCounts.set(key, (trimCounts.get(key) ?? 0) + 1);
  }
  const vehicles: RecordValue[] = [];
  for (const record of records) {
    const mapped = engines.get(textField(record, "vehicleId", "id", "vehicle_id"))!;
    const label = textField(record, "model", "vehicleName", "displayName", "name");
    if (!normalizeLabel(label).startsWith(normalizeLabel(mapped.model + " " + mapped.name)) ||
        declaredDisplacement(label) !== declaredDisplacement(mapped.engine))
      fail("INVALID_UPSTREAM_RESPONSE", "Motor engine details disagree with the platform mapping", 502);
    // A trim may have both flex and gasoline engines with the same displacement.
    const count = trimCounts.get(mapped.model + " " + mapped.engine) ?? 0;
    const fuel = count > 1 ? /\b(GAS|FLEX|DIESEL)\b/i.exec(mapped.name)?.[1] : undefined;
    const trim = fuel ? mapped.trim + " " + fuel : mapped.trim;
    if (trim.length > 80 || !/^[A-Za-z0-9 .&'()+/-]+$/.test(trim) || !normalizeLabel(trim)) continue;
    vehicles.push({ ...record, vehicleName: label, engine: mapped.engine, serviceTrim: trim });
  }
  return { sources, catalog: "Motor", vehicles, platformMapped: true };
}

async function fetchSource(ctx: SourceContext, routeId: UpstreamRouteId, params: UpstreamRouteParams): Promise<Fetched> {
  const admission = ctx.deps.clientRateLimiter.check(ctx.request.ip || "unknown");
  if (!admission.allowed) {
    ctx.reply.header("retry-after", String(admission.retryAfterSeconds));
    fail("RATE_LIMITED", "Caller request rate exceeded", 429, true);
  }
  const load = () => ctx.deps.sessionManager.withSession((session) => ctx.deps.upstreamClient.executeResponse(routeId, params, session));
  const key = `source-v1:${routeId}:${JSON.stringify(params)}`;
  const response = await ctx.deps.responseCache.getOrSet(key, 15 * 60, load);
  if (response.status === 401 || response.status === 403) fail("UNAUTHORIZED", "Upstream authorization failed", 502, true);
  if (response.status === 404) fail("NOT_FOUND", "Source resource was not found", 404);
  if (response.status < 200 || response.status >= 300) fail("UPSTREAM_UNAVAILABLE", "Upstream request failed", 502, true);
  let parsed: unknown;
  try { parsed = JSON.parse(response.body.toString("utf8")); }
  catch { fail("INVALID_UPSTREAM_RESPONSE", "Upstream returned invalid JSON", 502); }
  try { return { envelope: requireEnvelope(parsed), bytes: response.body }; }
  catch { fail("INVALID_UPSTREAM_RESPONSE", "Upstream returned an invalid response", 502); }
}
async function fetchBytes(ctx: SourceContext, routeId: UpstreamRouteId, params: UpstreamRouteParams) {
  const admission = ctx.deps.clientRateLimiter.check(ctx.request.ip || "unknown");
  if (!admission.allowed) fail("RATE_LIMITED", "Caller request rate exceeded", 429, true);
  const response = await ctx.deps.sessionManager.withSession((session) => ctx.deps.upstreamClient.executeResponse(routeId, params, session, ctx.deps.config.limits.maxAssetBytes));
  if (response.status === 404) fail("NOT_FOUND", "Source resource was not found", 404);
  if (response.status < 200 || response.status >= 300) fail("UPSTREAM_UNAVAILABLE", "Upstream request failed", 502, true);
  return response;
}
function page<T>(ctx: SourceContext, values: T[], scope: string, filter: string, cursor: unknown, revision: string) {
  const filterHash = sha256(Buffer.from(filter));
  let offset = 0;
  if (cursor !== undefined) {
    const ref = decodeReference(string(cursor, "cursor"), ctx.deps.config.sourceRefs, "cursor");
    if (ref.scope !== scope || ref.filter !== filterHash || !Number.isSafeInteger(ref.offset) || (ref.offset ?? -1) < 0) fail("INVALID_INPUT", "cursor does not match request", 400);
    if (ref.revision !== revision) fail("INVALID_INPUT", "Source changed; restart pagination", 409);
    offset = ref.offset!;
  }
  if (offset > values.length) fail("INVALID_INPUT", "cursor is out of range", 400);
  const items = values.slice(offset, offset + PAGE_SIZE);
  const next = offset + items.length < values.length ? encodeReference({ kind: "cursor", scope, filter: filterHash, offset: offset + items.length, revision }, ctx.deps.config.sourceRefs) : undefined;
  return { items, complete: next === undefined, ...(next ? { next_cursor: next } : {}) };
}
function sourceError(error: unknown, requestId: string) {
  const object = error as { sourceCode?: string; status?: number; retryable?: boolean; code?: string };
  if (object.sourceCode) return { status: object.status ?? 500, body: { request_id: requestId, error: { code: object.sourceCode, message: (error as Error).message, retryable: !!object.retryable } } };
  if (error instanceof ConnectorError) {
    const code = error.code === "invalid_request" || error.code === "invalid_asset_reference" ? "INVALID_INPUT" : error.code === "client_rate_limited" ? "RATE_LIMITED" : error.code === "upstream_auth_failed" ? "UNAUTHORIZED" : error.code === "upstream_timeout" ? "UPSTREAM_UNAVAILABLE" : "UPSTREAM_UNAVAILABLE";
    return { status: error.status, body: { request_id: requestId, error: { code, message: error.message, retryable: ["RATE_LIMITED", "UPSTREAM_UNAVAILABLE"].includes(code) } } };
  }
  return { status: 500, body: { request_id: requestId, error: { code: "UPSTREAM_UNAVAILABLE", message: "Source request failed", retryable: true } } };
}
function register(app: FastifyInstance, method: "get" | "post", url: string, deps: ApiRouteDependencies, handle: (ctx: SourceContext) => Promise<unknown>) {
  app[method](url, async (request, reply) => {
    const requestId = randomUUID();
    reply.header("x-request-id", requestId);
    const ctx = { requestId, request, reply, deps };
    try { return await handle(ctx); }
    catch (error) { const result = sourceError(error, requestId); return reply.code(result.status).send(result.body); }
  });
}

const modelLabel = (row: RecordValue) => textField(row, "modelName", "model", "name", "vehicleModel");

// Some catalogs return the engine name only on the model roster. The later
// vehicles response confirms the ID and model, but may omit every engine field.
function withRosterEngines(models: RecordValue[], vehicles: RecordValue[], selector: VehicleSelector) {
  const engines = new Map<string, { model: string; name: string }>();
  for (const row of models) {
    if (!Array.isArray(row.engines)) continue;
    const model = modelLabel(row);
    for (const engine of row.engines) {
      const id = textField(engine, "id");
      const name = textField(engine, "name");
      if (!id || !name) continue;
      const prior = engines.get(id);
      if (prior && (prior.name !== name || prior.model !== model))
        fail("INVALID_UPSTREAM_RESPONSE", "Conflicting engine identities", 502);
      engines.set(id, { model, name });
    }
  }

  const requestedDrive = drivetrainLabels(selector.model);
  return vehicles.flatMap((vehicle) => {
    const id = textField(vehicle, "vehicleId", "id", "vehicle_id");
    const mapped = engines.get(id);
    if (!mapped) return [vehicle];
    const model = textField(vehicle, "model", "modelName", "vehicleModel");
    if (model && normalizeLabel(model) !== normalizeLabel(mapped.model)) return [];
    const detail = textField(vehicle, "vehicleName", "displayName", "name");
    const engine = [vehicle.engine, vehicle.engineName, vehicle.engineDescription, mapped.name].join(" ");
    const label = [mapped.model, detail, vehicle.drivetrain, vehicle.driveType, vehicle.driveTrain].join(" ");
    const litres = declaredDisplacement(mapped.name);
    if (litres === undefined) return [vehicle];
    if (!variantMatch(label, engine, litres, requestedDrive, "")) return [];
    const name = detail || `${selector.year} ${selector.make} ${mapped.model}`;
    return [{
      ...vehicle, engine: mapped.name,
      vehicleName: name.includes(mapped.name) ? name : `${name} ${mapped.name}`,
      rosterEngine: true,
    }];
  });
}

async function matchingModels(ctx: SourceContext, selector: VehicleSelector): Promise<ModelMatches> {
  const makes = await fetchSource(ctx, "makes", { year: selector.year });
  const selectedMake = rows(makes.envelope).find((item) => matchesMake(textField(item, "makeName", "name", "make"), selector.make));
  if (!selectedMake) return { sources: [makes.bytes], catalog: chooseCatalog(selector.make, ctx.deps.config.upstream.allowedContentSources), vehicles: [] as RecordValue[] };
  const make = textField(selectedMake, "makeName", "name", "make");
  const models = await fetchSource(ctx, "models", { year: selector.year, make });
  if (!selector.vin && normalizeLabel(make) === "ford" && textField(models.envelope.body, "contentSource") === "Ford") {
    if (!Array.isArray((models.envelope.body as RecordValue).models))
      fail("INVALID_UPSTREAM_RESPONSE", "Ford models lookup has an invalid shape", 502);
    return mappedFordVehicles(ctx, selector, [makes.bytes, models.bytes], rows(models.envelope));
  }
  const roster = rows(models.envelope);
  if (!selector.vin && textField(models.envelope.body, "contentSource").toLowerCase() === "stellantis") {
    if (!Array.isArray((models.envelope.body as RecordValue).models))
      fail("INVALID_UPSTREAM_RESPONSE", "Invalid Stellantis model roster", 502);
    return mappedStellantisVehicles(ctx, selector, [makes.bytes, models.bytes], roster);
  }
  const requested = normalizeLabel(selector.model);
  const hasExactEngineModel = roster.some((item) =>
    Array.isArray(item.engines) && normalizeLabel(modelLabel(item)) === requested);
  const selected = roster.filter((item) => {
    const name = modelLabel(item);
    if (!Array.isArray(item.engines)) return matchesModel(name, selector.model);
    // Keep neighboring trims out of a named model's engine list.
    if (hasExactEngineModel) return normalizeLabel(name) === requested;
    return matchesModel(name, selector.model, false);
  });
  const ids = [...new Set(selected.flatMap(modelVehicleIds))];
  if (ids.length > 200) fail("INVALID_UPSTREAM_RESPONSE", "Vehicle selection exceeds the supported bound", 502);
  const allowed = ctx.deps.config.upstream.allowedContentSources;
  const advertised = textField(models.envelope.body, "contentSource").toLowerCase();
  const catalog = advertised && ids.length
    ? allowed.find((name) => name.toLowerCase() === advertised)
    : chooseCatalog(make, allowed);
  if (!catalog) fail("UPSTREAM_UNAVAILABLE", "Advertised vehicle catalog is unavailable", 502);
  if (!ids.length) return { sources: [makes.bytes, models.bytes], catalog, vehicles: [] as RecordValue[] };
  const vehicles = await fetchSource(ctx, "vehicles", { contentSource: catalog, vehicleIds: ids.join(",") });
  const sources = [makes.bytes, models.bytes, vehicles.bytes];
  const confirmed = rows(vehicles.envelope).filter((item) => ids.includes(textField(item, "vehicleId", "id", "vehicle_id")));
  let resolved = withRosterEngines(selected, confirmed, selector);
  if (selector.vin) {
    const vin = await fetchSource(ctx, "vinVehicle", { vin: selector.vin });
    sources.push(vin.bytes);
    const body = vin.envelope.body;
    const vinVehicleId = textField(body, "vehicleId", "id", "vehicle_id") || textField(rows(vin.envelope)[0], "vehicleId", "id", "vehicle_id");
    resolved = vinVehicleId ? resolved.filter((vehicle) => textField(vehicle, "vehicleId", "id", "vehicle_id") === vinVehicleId) : [];
  }
  return { sources, catalog, vehicles: resolved };
}

export function registerSourceContractRoutes(app: FastifyInstance, deps: ApiRouteDependencies): void {
  register(app, "get", "/v1/capabilities", deps, async (ctx) => ({
    ...envelope(ctx, [Buffer.from("source-contract-v1")], "capabilities"),
    capabilities: ["catalog", "vehicle_resolution", "article_list", "article_search", "resource_read"],
  }));

  register(app, "get", "/v1/catalog/:scope", deps, async (ctx) => {
    const { scope } = ctx.request.params as { scope: string };
    if (!["years", "makes", "models", "configurations"].includes(scope)) fail("INVALID_INPUT", "Unsupported catalog scope", 400);
    const query = ctx.request.query as RecordValue;
    onlyKeys(query, ["year", "make", "model", "cursor"]);
    const requestedYear = scope === "years" ? undefined : year(query.year);
    const requestedMake = scope === "models" || scope === "configurations" ? string(query.make, "make", 160) : undefined;
    const requestedModel = scope === "configurations" ? string(query.model, "model", 160) : undefined;
    const filter = JSON.stringify({ year: requestedYear, make: requestedMake, model: requestedModel });
    let items: RecordValue[];
    let revisions: Buffer[];
    if (scope === "years") {
      const result = await fetchSource(ctx, "years", {});
      revisions = [result.bytes];
      const body = result.envelope.body;
      const values = Array.isArray(body) ? body : rows(result.envelope);
      items = values.map((value) => {
        const resolvedYear = typeof value === "number" || typeof value === "string" ? Number(value) : Number(textField(value, "year", "modelYear", "value"));
        return Number.isInteger(resolvedYear) ? { opaque_ref: encodeReference({ kind: "cursor", scope: "year", filter: String(resolvedYear), offset: 0 }, deps.config.sourceRefs), label: String(resolvedYear), year: resolvedYear } : null;
      }).filter((value) => value !== null);
    } else if (scope === "makes") {
      const result = await fetchSource(ctx, "makes", { year: requestedYear });
      revisions = [result.bytes];
      items = rows(result.envelope).map((item) => {
        const make = textField(item, "makeName", "name", "make");
        return make ? { opaque_ref: encodeReference({ kind: "cursor", scope: "make", filter: `${requestedYear}:${make}`, offset: 0 }, deps.config.sourceRefs), label: make, year: requestedYear, make } : null;
      }).filter((value) => value !== null);
    } else if (scope === "models") {
      const result = await fetchSource(ctx, "models", { year: requestedYear, make: requestedMake });
      revisions = [result.bytes];
      items = rows(result.envelope).map((item) => {
        const model = textField(item, "modelName", "model", "name");
        return model ? { opaque_ref: encodeReference({ kind: "cursor", scope: "model", filter: `${requestedYear}:${requestedMake}:${model}`, offset: 0 }, deps.config.sourceRefs), label: model, year: requestedYear, make: requestedMake, model } : null;
      }).filter((value) => value !== null);
    } else {
      const result = await matchingModels(ctx, { year: requestedYear!, make: requestedMake!, model: requestedModel! });
      revisions = result.sources;
      items = result.vehicles.map((item) => {
        const vehicleId = textField(item, "vehicleId", "id", "vehicle_id");
        if (!vehicleId) return null;
        const sourceLabel = textField(item, "vehicleName", "displayName", "name", "modelName") ||
          (result.fordModelId ? textField(item, "fordMappingLabel") : "");
        const label = sourceLabel || (result.fordModelId
          ? `${requestedYear} ${requestedMake} configuration`
          : `${requestedYear} ${requestedMake} ${requestedModel}`);
        const engine = textField(item, "engine", "engineName", "engineDescription");
        const drivetrain = textField(item, "drivetrain", "driveType", "driveTrain");
        const region = textField(item, "region", "market");
        const trim = result.platformMapped && textField(item, "serviceTrim");
        return {
          opaque_ref: encodeReference({ kind: "vehicle", catalog: result.catalog, vehicleId }, deps.config.sourceRefs),
          label: label.slice(0, 512), year: requestedYear, make: requestedMake, model: requestedModel,
          ...(trim ? { source_label: trim, configuration: trim + " " + engine }
            : (sourceLabel || !result.fordModelId) ? { configuration: label.slice(0, 512) } : {}),
          ...(engine ? { engine: engine.slice(0, 256) } : {}),
          ...(drivetrain ? { drivetrain: drivetrain.slice(0, 128) } : {}),
          ...(region ? { region: region.slice(0, 64) } : {}),
        };
      }).filter((value) => value !== null);
    }
    const pagination = page(ctx, items, scope, filter, query.cursor, sourceRevision(Buffer.concat(revisions)));
    return { ...envelope(ctx, revisions, locator(`catalog:${scope}`, { year: requestedYear, make: requestedMake, model: requestedModel })), scope, items: pagination.items, complete: pagination.complete, ...(pagination.next_cursor ? { next_cursor: pagination.next_cursor } : {}) };
  });

  register(app, "post", "/v1/vehicle-resolutions", deps, async (ctx) => {
    const body = ctx.request.body as RecordValue;
    if (!body || typeof body !== "object" || Array.isArray(body)) fail("INVALID_INPUT", "selector must be an object", 400);
    onlyKeys(body, ["year", "make", "model", "configuration", "region", "vin"]);
    const selector = { year: year(body.year), make: string(body.make, "make", 160), model: string(body.model, "model", 160), ...(body.configuration ? { configuration: string(body.configuration, "configuration") } : {}), ...(body.region ? { region: string(body.region, "region", 64) } : {}), ...(body.vin ? { vin: string(body.vin, "vin", 32) } : {}) };
    const result = await matchingModels(ctx, selector);
    const requestedMarket = marketCode(selector.region ?? "");
    const requestedEngine = declaredDisplacement(selector.configuration ?? "");
    const requestedDrive = drivetrainLabels(`${selector.model} ${selector.configuration ?? ""}`);
    const requestedTrim = normalizeLabel((selector.configuration ?? "").replace(displacementWords, "").replace(driveWords, ""));
    const needsFordName: { vehicleId: string; labels: string; engine: string }[] = [];
    const candidate = (vehicleId: string, label: string) => ({
      opaque_ref: encodeReference({ kind: "vehicle", catalog: result.catalog, vehicleId }, deps.config.sourceRefs),
      label: label.slice(0, 512),
      confidence: selector.configuration ? 0.95 : 0.8,
      evidence: [`${selector.year} ${selector.make} ${selector.model}`],
    });
    const candidates = result.vehicles.map((item) => {
      const vehicleId = textField(item, "vehicleId", "id", "vehicle_id");
      if (!vehicleId) return null;
      const region = marketCode(textField(item, "region"));
      const market = marketCode(textField(item, "market"));
      if (requestedMarket && ((region && region !== requestedMarket) || (market && market !== requestedMarket))) return null;
      const sourceLabel = textField(item, "vehicleName", "displayName", "name", "modelName");
      const engine = textField(item, "engine", "engineName", "engineDescription");
      const trim = result.platformMapped && textField(item, "serviceTrim");
      if (trim) {
        if (requestedTrim && normalizeLabel(trim) !== requestedTrim) return null;
        const match = variantMatch(sourceLabel, engine, requestedEngine, requestedDrive, "");
        return match ? candidate(vehicleId, sourceLabel) : null;
      }
      if (result.fordModelId || item.rosterEngine === true) {
        const mappedLabel = textField(item, "fordMappingLabel");
        const drives = [item.drivetrain, item.driveType, item.driveTrain].filter((value) => typeof value === "string");
        const engineLabels = [item.engine, item.engineName, item.engineDescription].filter((value) => typeof value === "string").join(" ");
        const labels = [sourceLabel, mappedLabel, ...drives].join(" ");
        const match = variantMatch(labels, engineLabels, requestedEngine, requestedDrive, requestedTrim);
        if (result.fordModelId && match === undefined) needsFordName.push({ vehicleId, labels, engine: engineLabels });
        return match ? candidate(vehicleId, sourceLabel || mappedLabel || `${selector.year} ${selector.make} configuration`) : null;
      }
      const label = sourceLabel || `${selector.year} ${selector.make} ${selector.model}`;
      const displacement = declaredDisplacement(engine) ?? declaredDisplacement(label);
      if (requestedEngine !== undefined && displacement !== undefined && displacement !== requestedEngine) return null;
      if (selector.configuration && !normalizeLabel(label).includes(normalizeLabel(selector.configuration))) return null;
      return candidate(vehicleId, label);
    }).filter((item): item is NonNullable<typeof item> => item !== null);
    if (result.fordModelId && needsFordName.length) {
      if (needsFordName.length > FORD_NAME_LOOKUP_LIMIT)
        fail("INVALID_UPSTREAM_RESPONSE", "Ford lookup lacks required vehicle details", 502, true);
      const model = fordFamily(result.fordModelId.split(":")[2]);
      const names = await Promise.all(needsFordName.map(async (item) => {
        const response = await fetchSource(ctx, "fordVehicleName", {
          vehicleId: result.fordModelId, motorVehicleId: item.vehicleId,
        }).catch((error: unknown) => {
          if ((error as { sourceCode?: string })?.sourceCode === "NOT_FOUND")
            fail("INVALID_UPSTREAM_RESPONSE", "Ford lookup lacks required vehicle details", 502, true);
          throw error;
        });
        const body = response.envelope.body;
        const value = body && typeof body === "object" && "value" in body ? body.value : body;
        const name = typeof value === "string" ? value.trim() : "";
        return { ...item, name, bytes: response.bytes };
      }));
      const nameCounts = new Map<string, number>();
      for (const { name } of names) {
        const key = normalizeLabel(name);
        nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
      }
      for (const { vehicleId, labels, engine, name, bytes } of names) {
        const key = normalizeLabel(name);
        if (!key.includes(model) || nameCounts.get(key) !== 1)
          fail("INVALID_UPSTREAM_RESPONSE", "Ford lookup lacks required vehicle details", 502, true);
        const match = variantMatch(`${labels} ${name}`, engine, requestedEngine, requestedDrive, requestedTrim);
        if (match === undefined) fail("INVALID_UPSTREAM_RESPONSE", "Ford lookup lacks required vehicle details", 502, true);
        result.sources.push(bytes);
        if (match) candidates.push(candidate(vehicleId, name));
      }
    }
    if (candidates.length > 100) fail("INVALID_UPSTREAM_RESPONSE", "Vehicle resolution exceeds the supported bound", 502);
    return { ...envelope(ctx, result.sources, locator("vehicle-resolution", selector)), selector, candidates };
  });

  const articles = async (ctx: SourceContext, search?: string) => {
    const { opaqueRef } = ctx.request.params as { opaqueRef: string };
    const ref = decodeReference(opaqueRef, deps.config.sourceRefs, "vehicle");
    if (!ref.catalog || !ref.vehicleId || !deps.config.upstream.allowedContentSources.includes(ref.catalog)) fail("INVALID_INPUT", "Invalid vehicle reference", 400);
    const query = ctx.request.query as RecordValue;
    if (search === undefined) onlyKeys(query, ["cursor"]);
    const cursor = search === undefined ? query.cursor : (ctx.request.body as RecordValue).cursor;
    const upstream = await fetchSource(ctx, "articles", { contentSource: ref.catalog, vehicleId: ref.vehicleId, ...(search ? { searchTerm: search } : {}) });
    const projected = articleRows(upstream.envelope, ref.catalog, ref.vehicleId, deps.config.sourceRefs);
    const pagination = page(ctx, projected, "articles", `${opaqueRef}:${search ?? ""}`, cursor, sourceRevision(upstream.bytes));
    const upstreamCount = reportedArticleCount(upstream.envelope);
    if (upstreamCount !== undefined && upstreamCount > projected.length && !search) fail("INVALID_UPSTREAM_RESPONSE", "Article index is incomplete", 502);
    const complete = pagination.complete;
    return { ...envelope(ctx, [upstream.bytes], locator("articles", { ref: opaqueRef, search })), articles: pagination.items, complete, ...(pagination.next_cursor ? { next_cursor: pagination.next_cursor } : {}) };
  };
  register(app, "get", "/v1/vehicles/:opaqueRef/articles", deps, (ctx) => articles(ctx));
  register(app, "post", "/v1/vehicles/:opaqueRef/article-search", deps, async (ctx) => {
    const body = ctx.request.body as RecordValue;
    if (!body || typeof body !== "object" || Array.isArray(body)) fail("INVALID_INPUT", "search body must be an object", 400);
    onlyKeys(body, ["query", "cursor"]);
    const search = string(body.query, "query", 512);
    return articles(ctx, search);
  });

  register(app, "post", "/v1/vehicles/:opaqueRef/article-link-match", deps, async (ctx) => {
    ctx.reply.header("cache-control", "private, no-store");
    const admission = deps.clientRateLimiter.check(ctx.request.ip || "unknown");
    if (!admission.allowed) {
      ctx.reply.header("retry-after", String(admission.retryAfterSeconds));
      fail("RATE_LIMITED", "Caller request rate exceeded", 429, true);
    }
    const { opaqueRef } = ctx.request.params as { opaqueRef: string };
    const requested = decodeReference(opaqueRef, deps.config.sourceRefs, "vehicle");
    if (!requested.catalog || !requested.vehicleId || !deps.config.upstream.allowedContentSources.includes(requested.catalog)) {
      fail("INVALID_INPUT", "Invalid vehicle reference", 400);
    }

    const query = ctx.request.query as RecordValue;
    onlyKeys(query, []);
    const body = ctx.request.body as RecordValue;
    if (!body || typeof body !== "object" || Array.isArray(body)) fail("INVALID_INPUT", "match body must be an object", 400);
    onlyKeys(body, ["authored_id_sha256", "article_refs"]);
    const { authored_id_sha256: authoredIds, article_refs: articleRefs } = body;
    if (!Array.isArray(authoredIds) || authoredIds.length < 1 || authoredIds.length > 128
        || !authoredIds.every(id => typeof id === "string" && /^[a-f0-9]{64}$/.test(id))
        || new Set(authoredIds).size !== authoredIds.length) {
      fail("INVALID_INPUT", "Invalid authored ID digests", 400);
    }
    if (!Array.isArray(articleRefs) || articleRefs.length < 1 || articleRefs.length > 256
        || !articleRefs.every(ref => typeof ref === "string" && ref.length <= 2048)
        || new Set(articleRefs).size !== articleRefs.length) {
      fail("INVALID_INPUT", "Invalid candidate article references", 400);
    }

    const expected = new Set<string>(authoredIds);
    const bindings: ArticleLinkBinding[] = [];
    for (const token of articleRefs) {
      const ref = decodeReference(token, deps.config.sourceRefs, "article");
      if (ref.catalog !== requested.catalog || ref.vehicleId !== requested.vehicleId
          || typeof ref.articleId !== "string" || !ref.articleId) {
        fail("INVALID_INPUT", "Candidate article does not belong to the vehicle reference", 400);
      }
      const sourceDigest = sha256(Buffer.from(ref.articleId));
      if (!expected.has(sourceDigest)) continue;
      bindings.push({ source_id_sha256: sourceDigest, target_ref_sha256: sha256(Buffer.from(token)) });
    }
    const identity = { vehicle: opaqueRef, authoredIds, articleRefs };
    return {
      ...envelope(ctx, [Buffer.from(JSON.stringify({ identity, bindings }))], locator("article-link-match", identity)),
      article_link_bindings: bindings,
    };
  });

  register(app, "get", "/v1/resources/:opaqueRef", deps, async (ctx) => {
    const { opaqueRef } = ctx.request.params as { opaqueRef: string };
    const ref = decodeReference(opaqueRef, deps.config.sourceRefs);
    if (ref.kind === "article" || ref.kind === "labor") {
      if (!ref.catalog || !ref.vehicleId || !ref.articleId || !deps.config.upstream.allowedContentSources.includes(ref.catalog)) fail("INVALID_INPUT", "Invalid resource reference", 400);
      const result = await fetchSource(ctx, ref.kind === "article" ? "article" : "labor", { contentSource: ref.catalog, vehicleId: ref.vehicleId, articleId: ref.articleId });
      const body = result.envelope.body;
      const rawHtml = ref.kind === "article" && typeof (body as RecordValue)?.html === "string" ? String((body as RecordValue).html) : undefined;
      const assetResourceRefs = new Set<string>();
      const baseUrl = publicBaseUrl(ctx);
      const registerAsset = (target: AssetTarget): string | undefined => {
        const catalog = target.source ?? ref.catalog!;
        if (!deps.config.upstream.allowedContentSources.includes(catalog)) fail("INVALID_UPSTREAM_RESPONSE", "Article references a disallowed source", 502);
        const assetRef = encodeReference({ kind: "asset", catalog, assetKind: target.kind === "asset" ? "asset" : "graphic", assetId: target.id }, deps.config.sourceRefs);
        if (assetRef.length > 2048 || (assetResourceRefs.size >= 128 && !assetResourceRefs.has(assetRef))) return undefined;
        assetResourceRefs.add(assetRef);
        return assetRef;
      };
      const preferences = ctx.request.headers.prefer;
      const includeArticleLinks = typeof preferences === "string"
        && preferences.split(",").some(value => value.trim() === ARTICLE_LINK_PREFERENCE);
      const sourceKeyring = includeArticleLinks
        ? { ...deps.config.sourceRefs, activeKeyId: opaqueRef.split(".")[1] } : undefined;
      const bindArticle = sourceKeyring ? (id: string) => {
        if (id === ref.articleId) return undefined;
        const target = encodeReference(articleReference(ref.catalog!, ref.vehicleId!, id), sourceKeyring);
        return { source_id_sha256: sha256(Buffer.from(id)), target_ref_sha256: sha256(Buffer.from(target)) };
      } : undefined;
      const bindings = rawHtml === undefined ? undefined : collectMarkupBindings(
        rawHtml, deps.config.upstream.apiOrigin, registerAsset, bindArticle,
      );
      if (rawHtml !== undefined) {
        ctx.reply.header("vary", [ctx.reply.getHeader("vary"), "Prefer"].filter(Boolean).join(", "));
        // Scan provider markup inside Bankone to discover resource relationships.
        // The normalized presentation is deliberately discarded: `content` stays raw.
        normalizeHtml(rawHtml, {
          publicBaseUrl: baseUrl,
          contentSource: ref.catalog,
          publicCatalog: ref.catalog,
          vehicleId: ref.vehicleId,
          upstreamOrigin: deps.config.upstream.apiOrigin,
          connectorAssetUrl: (target) => {
            const assetRef = registerAsset(target);
            return assetRef ? `${baseUrl}/v1/resources/${assetRef}` : "";
          },
        });
      }
      const content = rawHtml ?? JSON.stringify(body);
      if (content.length > 10_000_000) fail("INVALID_UPSTREAM_RESPONSE", "Source resource is too large", 502);
      const mediaType = rawHtml !== undefined ? "text/html" : "application/json";
      const metadata = envelope(ctx, [result.bytes], locator(ref.kind, { catalog: ref.catalog, vehicleId: ref.vehicleId, articleId: ref.articleId }));
      const contentHash = sha256(Buffer.from(content));
      resourceHeaders(ctx, metadata, contentHash, mediaType);
      return {
        ...metadata, kind: ref.kind, media_type: mediaType, content, sha256: contentHash,
        ...(assetResourceRefs.size ? { asset_resource_refs: [...assetResourceRefs] } : {}),
        ...(bindings?.assets.length ? { asset_bindings: bindings.assets } : {}),
        ...(bindings?.articles.length ? { article_link_bindings: bindings.articles } : {}),
      };
    }
    if (ref.kind === "asset" && ref.assetId && (ref.assetKind === "graphic" || ref.assetKind === "asset")) {
      if (ref.assetKind === "graphic" && (!ref.catalog || !deps.config.upstream.allowedContentSources.includes(ref.catalog))) fail("INVALID_INPUT", "Invalid asset reference", 400);
      const result = await fetchBytes(ctx, ref.assetKind, ref.assetKind === "graphic" ? { contentSource: ref.catalog, id: ref.assetId } : { handleId: ref.assetId });
      if (result.body.length > 15_000_000) fail("INVALID_UPSTREAM_RESPONSE", "Source asset exceeds the contract size limit", 502);
      const mediaType = String(result.headers["content-type"] ?? "application/octet-stream").split(";")[0].slice(0, 128);
      const metadata = envelope(ctx, [result.body], locator("asset", { kind: ref.assetKind, id: ref.assetId }));
      const contentHash = sha256(result.body);
      resourceHeaders(ctx, metadata, contentHash, mediaType);
      const accept = String(ctx.request.headers.accept ?? "");
      if (accept.split(",").some((value) => value.trim().split(";")[0] === "application/octet-stream")) {
        return ctx.reply.type("application/octet-stream").send(result.body);
      }
      return { ...metadata, kind: "asset", media_type: mediaType, content_base64: result.body.toString("base64"), sha256: contentHash };
    }
    fail("INVALID_INPUT", "Invalid resource reference", 400);
  });
}
