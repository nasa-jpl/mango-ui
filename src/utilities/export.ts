import {
  DataResponse,
  DataResponseDataEntry,
  Product,
} from "../types/api";
import { DateRange } from "../types/time";
import { DataLayer } from "../types/view";
import { getDatasetForLayer, getProductForLayer } from "./product";

/** Maximum number of rows a single full-resolution export may fetch across all layers. */
export const MAX_EXPORT_ROWS = 1_000_000;

// The backend resolves every location lookup from this product (see attach_lat_lon).
const LOCATION_MISSION = "GRACEFO";
const LOCATION_PRODUCT = "GNV1A";

const TIMESTAMP_FIELD = "timestamp";
const LOCATION_FIELD = "location";
const AGGREGATES = ["min", "max", "avg", "centroid"] as const;
const STATS = ["value", ...AGGREGATES] as const;

export type ExportStat = (typeof STATS)[number];

/** The parameters of a data request, after any page-level overrides are applied. */
export type ExportRequest = Pick<
  DataLayer,
  | "channels"
  | "dataset"
  | "endTime"
  | "fields"
  | "filter"
  | "instrument"
  | "mission"
  | "startTime"
  | "version"
>;

export type ExportTable = {
  columns: string[];
  rows: unknown[][];
};

export type ExportSourceLayer = {
  /** Request to split up for a full-resolution export. */
  fullResRequest: ExportRequest;
  /** Request that produced `result`. */
  request: ExportRequest;
  /** The response currently displayed by the entity. */
  result: DataResponse;
  /** True when the data was handed to the entity rather than fetched by it. */
  supplied?: boolean;
};

/** Everything the export modal needs, captured from an entity when the modal opens. */
export type ExportSource = {
  /** Converts one response per layer (same order as `layers`) into one table per layer. */
  buildTables: (results: DataResponse[]) => ExportTable[];
  layers: ExportSourceLayer[];
  notes: string[];
  range: DateRange;
  /** Set when a wrongly reported downsampling factor makes the displayed values unusable. */
  requiresAccurateFactor?: boolean;
  title: string;
};

/**
 * Non-time-series products have no row limit or sampling interval, and report their only
 * downsampling factor as `[1]`, so this is looser than `Product`.
 */
type ExportProduct = {
  available_resolutions: {
    downsampling_factor: number | number[];
    nominal_data_interval_seconds: number | null;
  }[];
  query_result_limit: number | null;
};

export type TimeChunk = {
  /** End of the chunk in ms when another chunk follows it, otherwise null. */
  boundaryMs: number | null;
  end: string;
  start: string;
};

export type FullResPlan =
  | {
      available: true;
      /** Null when any layer has no nominal interval to estimate from. */
      estimatedRows: number | null;
      /** Chunks per layer, or null for layers that have not been ingested. */
      layers: (TimeChunk[] | null)[];
      requestCount: number;
    }
  | { available: false; reason: string };

export function createEmptyDataResponse(): DataResponse {
  return {
    data: [],
    data_begin: "",
    data_count: 0,
    data_end: "",
    downsampling_factor: 1,
    from_isotimestamp: "",
    nominal_data_interval_seconds: null,
    query_elapsed_ms: 0,
    to_isotimestamp: "",
  };
}

/** Parse an API timestamp to ms. Like the backend, treats times without an offset as UTC. */
export function parseApiTime(value: string): number {
  const hasTime = value.includes("T");
  const hasOffset = /(Z|[+-]\d{2}:?\d{2})$/i.test(value);
  return Date.parse(hasTime && !hasOffset ? `${value}Z` : value);
}

function getProduct(
  request: ExportRequest,
  products: Product[],
): ExportProduct | undefined {
  return getProductForLayer({ ...request, id: "" }, products);
}

/** Full-resolution sampling interval in seconds, or null when the product has none. */
function getBaseInterval(product: ExportProduct): number | null {
  return (
    product.available_resolutions.find((r) => r.downsampling_factor === 1)
      ?.nominal_data_interval_seconds ?? null
  );
}

/** Longest span (ms) the backend serves at full resolution, or null when unlimited. */
function getLimitMs(product: ExportProduct): number | null {
  const interval = getBaseInterval(product);
  return interval === null || product.query_result_limit === null
    ? null
    : Math.floor(product.query_result_limit * interval * 1000);
}

/**
 * Longest span (ms) that is safe to request at full resolution, or null when unlimited.
 * Past this the backend silently returns aggregated data. One ms is held back because
 * API timestamps can be more precise than JS dates. Returns undefined when a location
 * lookup is needed but its limit can't be determined.
 */
export function getSafeSpanMs(
  product: ExportProduct,
  fields: string[],
  products: Product[],
): number | null | undefined {
  const limits: number[] = [];
  const productLimit = getLimitMs(product);
  if (productLimit !== null) {
    limits.push(productLimit);
  }

  if (fields.includes(LOCATION_FIELD)) {
    const locationProduct: ExportProduct | undefined = products.find(
      (p) => p.mission.id === LOCATION_MISSION && p.id === LOCATION_PRODUCT,
    );
    const interval = locationProduct && getBaseInterval(locationProduct);
    const locationLimit = locationProduct && getLimitMs(locationProduct);
    if (!interval || !locationLimit) {
      return undefined;
    }
    // The lookup pads its own query by one interval on each side
    limits.push(locationLimit - 2 * interval * 1000);
  }

  return limits.length ? Math.min(...limits) - 1 : null;
}

/** Split a time range into back-to-back chunks no longer than `maxSpanMs`. */
export function planChunks(
  start: string,
  end: string,
  maxSpanMs: number | null,
): TimeChunk[] {
  const chunks: TimeChunk[] = [];
  const endMs = parseApiTime(end);
  let chunkStart = start;
  if (maxSpanMs !== null) {
    let boundaryMs = parseApiTime(start) + maxSpanMs;
    while (boundaryMs < endMs) {
      const boundary = new Date(boundaryMs).toISOString();
      chunks.push({ start: chunkStart, end: boundary, boundaryMs });
      chunkStart = boundary;
      boundaryMs += maxSpanMs;
    }
  }
  chunks.push({ start: chunkStart, end, boundaryMs: null });
  return chunks;
}

/**
 * Both ends of an API time range are inclusive, so rows exactly on a chunk boundary are
 * returned by both chunks. Keep only the next chunk's copy. Rows are never de-duplicated
 * by timestamp since some products have several real rows per timestamp.
 */
export function dropBoundaryRows(
  rows: DataResponseDataEntry[],
  boundaryMs: number | null,
): DataResponseDataEntry[] {
  return boundaryMs === null
    ? rows
    : rows.filter((row) => parseApiTime(row.timestamp) < boundaryMs);
}

/** True if any of the fields contains aggregated (downsampled) values. */
export function hasAggregates(
  rows: DataResponseDataEntry[],
  fields: string[],
): boolean {
  const valueFields = getValueFields(fields);
  return rows.some((row) =>
    valueFields.some((field) => {
      const cell: unknown = row[field];
      return (
        typeof cell === "object" &&
        cell !== null &&
        AGGREGATES.some((aggregate) => aggregate in cell)
      );
    }),
  );
}

/**
 * Throw if a full-resolution response contains aggregated values. The response's own
 * downsampling factor can't be used because it only echoes the requested one.
 */
export function assertFullResolution(
  rows: DataResponseDataEntry[],
  request: ExportRequest,
) {
  if (hasAggregates(rows, request.fields)) {
    throw new Error(
      `The server returned downsampled data for ${getRequestLabel(request)}. Nothing was exported.`,
    );
  }
}

/**
 * The downsampling factor the backend actually used, which can be coarser than the one it
 * reports when the requested range is over the product's limit.
 */
export function getEffectiveDownsamplingFactor(
  request: ExportRequest,
  reportedFactor: number,
  products: Product[],
): number {
  const product = getProduct(request, products);
  const limitMs = product && getLimitMs(product);
  if (!product || !limitMs) {
    return reportedFactor;
  }
  const spanMs = parseApiTime(request.endTime) - parseApiTime(request.startTime);
  const minimumFactor = product.available_resolutions
    .map((r) => r.downsampling_factor)
    .find((factor) => typeof factor === "number" && factor >= spanMs / limitMs);
  return Math.max(reportedFactor, Number(minimumFactor ?? 1));
}

/** Estimated full-resolution row count, or null when the product has no interval. */
export function estimateRows(
  request: ExportRequest,
  product: ExportProduct,
): number | null {
  const interval = getBaseInterval(product);
  if (interval === null) {
    return null;
  }
  const spanMs = parseApiTime(request.endTime) - parseApiTime(request.startTime);
  return Math.ceil(spanMs / (interval * 1000));
}

/** Work out the requests a full-resolution export needs, or why it isn't possible. */
export function planFullResExport(
  requests: ExportRequest[],
  products: Product[],
  maxRows: number = MAX_EXPORT_ROWS,
): FullResPlan {
  const unavailable = (reason: string): FullResPlan => ({
    available: false,
    reason,
  });
  const spans: (number | null | undefined)[] = [];
  let knownRows = 0;
  let hasUnknownRows = false;

  for (const request of requests) {
    const label = getRequestLabel(request);
    const product = getProduct(request, products);
    if (!product) {
      return unavailable(`Product details are unavailable for ${label}.`);
    }
    if (!getDatasetForLayer({ ...request, id: "" }, products)) {
      spans.push(undefined);
      continue;
    }
    // Written so that invalid dates (NaN) are rejected too
    if (!(parseApiTime(request.startTime) <= parseApiTime(request.endTime))) {
      return unavailable(`The time range is invalid for ${label}.`);
    }
    const safeSpan = getSafeSpanMs(product, request.fields, products);
    if (safeSpan === undefined || (safeSpan !== null && safeSpan < 1)) {
      return unavailable(
        `The full-resolution request limit can't be determined for ${label}.`,
      );
    }
    spans.push(safeSpan);

    const rows = estimateRows(request, product);
    if (rows === null) {
      hasUnknownRows = true;
    } else {
      knownRows += rows;
    }
  }

  if (spans.every((span) => span === undefined)) {
    return unavailable("None of the layers have ingested data.");
  }
  // Checked before planning chunks so that a huge range can't create a huge plan
  if (knownRows > maxRows) {
    return unavailable(
      `About ${knownRows.toLocaleString("en-US")} rows is over the ${maxRows.toLocaleString("en-US")} row limit. Choose a shorter time range.`,
    );
  }

  const layers = requests.map(({ startTime, endTime }, i) => {
    const span = spans[i];
    return span === undefined ? null : planChunks(startTime, endTime, span);
  });
  return {
    available: true,
    estimatedRows: hasUnknownRows ? null : knownRows,
    layers,
    requestCount: layers.flatMap((chunks) => chunks ?? []).length,
  };
}

/** Unique fields that hold values, i.e. everything except the timestamp and location. */
export function getValueFields(fields: string[]): string[] {
  return [...new Set(fields)].filter(
    (field) => field !== TIMESTAMP_FIELD && field !== LOCATION_FIELD,
  );
}

/** Column name for one statistic of a field, e.g. `temp` or `temp_min`. */
export function getStatColumn(field: string, stat: ExportStat): string {
  return stat === "value" ? field : `${field}_${stat}`;
}

/** Latitude and longitude columns, for tables whose fields include the location. */
export function getLocationColumns(fields: string[]): string[] {
  return fields.includes(LOCATION_FIELD) ? ["latitude", "longitude"] : [];
}

/** Values matching `getLocationColumns`, left undefined when there is no location. */
export function getLocationCells(
  entry: DataResponseDataEntry,
  fields: string[],
): unknown[] {
  const location = entry[LOCATION_FIELD] as Record<string, unknown> | null;
  return getLocationColumns(fields).map((column) => location?.[column]);
}

/** Build a table from response entries, with a column for every statistic they contain. */
export function buildEntryTable(
  entries: DataResponseDataEntry[],
  fields: string[],
): ExportTable {
  const getCell = (
    entry: DataResponseDataEntry,
    field: string,
    stat: ExportStat,
  ): unknown => {
    const cell: unknown = entry[field];
    if (typeof cell !== "object" || cell === null) {
      return stat === "value" ? cell : undefined;
    }
    return (cell as Record<string, unknown>)[stat];
  };

  const valueColumns = getValueFields(fields).flatMap((field) => {
    const stats = STATS.filter((stat) =>
      entries.some((entry) => getCell(entry, field, stat) !== undefined),
    );
    return (stats.length ? stats : (["value"] as const)).map((stat) => ({
      field,
      stat,
    }));
  });

  return {
    columns: [
      TIMESTAMP_FIELD,
      ...getLocationColumns(fields),
      ...valueColumns.map(({ field, stat }) => getStatColumn(field, stat)),
    ],
    rows: entries.map((entry) => [
      entry.timestamp,
      ...getLocationCells(entry, fields),
      ...valueColumns.map(({ field, stat }) => getCell(entry, field, stat)),
    ]),
  };
}

/** Format one CSV cell. Missing and non-finite values are left blank. */
export function formatCsvValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  let text = typeof value === "object" ? JSON.stringify(value) : String(value);
  // Stop spreadsheets from running free text as a formula
  if (/^[=+\-@\t\r]/.test(text) && !isNumeric(text)) {
    text = `'${text}`;
  }
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function isNumeric(text: string): boolean {
  return text.trim() !== "" && Number.isFinite(Number(text));
}

/** Convert a table to CSV, in batches so large exports never need one huge string. */
export function toCsvParts(table: ExportTable, batchSize = 5000): string[] {
  const toLine = (row: unknown[]) => `${row.map(formatCsvValue).join(",")}\r\n`;
  const parts = [toLine(table.columns)];
  for (let i = 0; i < table.rows.length; i += batchSize) {
    parts.push(
      table.rows
        .slice(i, i + batchSize)
        .map(toLine)
        .join(""),
    );
  }
  return parts;
}

/** Human-readable description of a layer's request. */
export function getRequestLabel(request: ExportRequest): string {
  return [request.mission, request.instrument, request.dataset]
    .concat(request.fields.join(", "))
    .filter(Boolean)
    .join(" ");
}

/** Build a filesystem-safe name. The layer number keeps names within an export unique. */
export function buildExportFilename(
  title: string,
  request: ExportRequest,
  resolution: string,
  layerNumber: number,
): string {
  const name = [
    title.slice(0, 60),
    request.mission,
    request.dataset,
    request.instrument,
    request.version && `v${request.version}`,
    ...(request.channels ?? []).map(({ id, value }) => `${id}-${value}`),
    resolution,
    `layer${layerNumber}`,
  ]
    .map((part) =>
      part.replace(/[^A-Za-z0-9.-]+/g, "_").replace(/^[_.]+|[_.]+$/g, ""),
    )
    .filter(Boolean)
    .join("_");
  return `${name}.csv`;
}
