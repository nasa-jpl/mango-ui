// Pure, React-/Chart.js-free decision logic extracted verbatim from `Chart.tsx`.
// Keeping it here lets the fetch-orchestration decisions (time window, downsampling
// factor, fields to request, error classification) and the per-entry point-derivation
// pipeline be unit- and mutation-tested in isolation. Behavior must match the original
// component.

import {
  DataResponse,
  DataResponseDataEntry,
  Product,
  ProductField,
  ProductResolution,
} from "../../../types/api";
import { DateRange } from "../../../types/time";
import { ChartLayer, DataLayer } from "../../../types/view";
import { HttpError } from "../../../utilities/api";
import {
  createEmptyDataResponse,
  ExportStat,
  ExportTable,
  getLocationCells,
  getLocationColumns,
  getStatColumn,
  getValueFields,
  parseApiTime,
} from "../../../utilities/export";
import { getFieldMetadataForLayer } from "../../../utilities/product";
import { isWithinSubsetVersionMaxRange } from "../../../utilities/time";
import {
  applyLayerTransforms,
  isChartLayerEvent,
  isChartLayerLine,
} from "../../../utilities/view";
import type { CustomChartData } from "./Chart";

/** Inputs needed to compute the fetch time window (subset of a layer). */
export type FetchWindowInput = Pick<
  DataLayer,
  "startTime" | "endTime" | "windowBuffer"
>;

export type FetchWindow = {
  durationSeconds: number;
  endTime: string;
  startTime: string;
};

/**
 * Resolve the effective start/end times for a layer fetch and the duration between
 * them in seconds. An explicit `startTime`/`endTime` overrides the layer's own times.
 * When the layer specifies a numeric `windowBuffer`, the window is padded by one day
 * on each side (matching the original component behavior, which keys off the presence
 * of the number rather than its value).
 */
export function computeFetchWindow(
  startTime: string | undefined,
  endTime: string | undefined,
  layer: FetchWindowInput,
): FetchWindow {
  let computedStartTime = startTime || layer.startTime;
  let computedEndTime = endTime || layer.endTime;

  if (typeof layer.windowBuffer === "number") {
    const newStartTimeDate = new Date(computedStartTime);
    newStartTimeDate.setDate(newStartTimeDate.getDate() - 1);
    computedStartTime = newStartTimeDate.toISOString();

    const newEndTimeDate = new Date(computedEndTime);
    newEndTimeDate.setDate(newEndTimeDate.getDate() + 1);
    computedEndTime = newEndTimeDate.toISOString();
  }

  const durationSeconds =
    (new Date(computedEndTime).getTime() -
      new Date(computedStartTime).getTime()) /
    1000;

  return {
    startTime: computedStartTime,
    endTime: computedEndTime,
    durationSeconds,
  };
}

/** The subset of `Product` needed to choose a downsampling factor. */
export type DownsamplingProduct = {
  available_resolutions: ProductResolution[];
};

/**
 * Choose the coarsest resolution whose point count still exceeds the chart's pixel
 * width while the next (finer) resolution would fall below it — i.e. the smallest
 * downsampling that keeps at least ~one point per pixel. Returns 1 (no downsampling)
 * when there is no product or no resolution qualifies.
 */
export function computeDownsamplingFactor(
  product: DownsamplingProduct | null | undefined,
  durationSeconds: number,
  chartSize: number,
): number {
  let downsamplingFactor = 1;
  if (product) {
    for (let i = 0; i < product.available_resolutions.length; i++) {
      const resolution = product.available_resolutions[i];
      const nextResolution = product.available_resolutions[i + 1];
      const pointsForDuration =
        durationSeconds / resolution.nominal_data_interval_seconds;
      const nextPointsForDuration = nextResolution
        ? durationSeconds / nextResolution.nominal_data_interval_seconds
        : null;
      if (
        pointsForDuration > chartSize &&
        (nextPointsForDuration == null || nextPointsForDuration < chartSize)
      ) {
        downsamplingFactor = resolution.downsampling_factor;
        break;
      }
    }
  }
  return downsamplingFactor;
}

export type ResolvedFetchFields = {
  fieldsToFetch: string[];
  shouldSkipDownsampling: boolean;
};

/**
 * Determine which fields to request and whether downsampling must be skipped. Line
 * layers backed by a product that carries `subset_version` request that extra field,
 * and downsampling is disabled for those requests (the raw subset versions are needed).
 */
export function resolveFetchFields(layer: ChartLayer): ResolvedFetchFields {
  let fieldsToFetch = layer.fields;
  let shouldSkipDownsampling = false;

  if (isChartLayerLine(layer)) {
    if (
      (layer as ChartLayer & { hasSubsetVersionField?: boolean })
        .hasSubsetVersionField &&
      !fieldsToFetch.includes("subset_version")
    ) {
      fieldsToFetch = [...fieldsToFetch, "subset_version"];
      shouldSkipDownsampling = true;
    }
  }

  return { fieldsToFetch, shouldSkipDownsampling };
}

/**
 * A 4xx `HttpError` means the layer's data has not been ingested (as opposed to a
 * genuine failure), so the chart renders it as an empty, "not ingested" series
 * rather than surfacing an error.
 */
export function isNotIngestedError(error: unknown): boolean {
  return (
    error instanceof HttpError && error.status >= 400 && error.status < 500
  );
}

/** The empty response substituted for a not-ingested (4xx) layer. */
export function createNotIngestedDataResponse(): DataResponse {
  return createEmptyDataResponse();
}

export type SubsetVersionFilter = {
  /** True when the subset_version filter was removed because the range is too long. */
  dropped: boolean;
  filter: string[] | undefined;
  /** True when the filter is kept, which is only possible at full resolution. */
  forceFullResolution: boolean;
};

/**
 * subset_version only exists in full-resolution data, so a subset_version filter requires
 * fetching at full resolution. Within the supported short-range window, force full
 * resolution; beyond it, drop the filter and downsample as usual.
 */
export function resolveSubsetVersionFilter(
  filter: string[] | undefined,
  startTime: string,
  endTime: string,
): SubsetVersionFilter {
  const isSubsetVersion = (f: string) => f.trim().startsWith("subset_version=");
  if (!Array.isArray(filter) || !filter.some(isSubsetVersion)) {
    return { dropped: false, filter, forceFullResolution: false };
  }
  if (isWithinSubsetVersionMaxRange(startTime, endTime)) {
    return { dropped: false, filter, forceFullResolution: true };
  }
  return {
    dropped: true,
    filter: filter.filter((f) => !isSubsetVersion(f)),
    forceFullResolution: false,
  };
}

/** One processed layer ready for Chart.js dataset construction. */
export type ProcessedLayerData = {
  data_count: number;
  downsampling_factor: number;
  layer: ChartLayer;
  pointsByField: Record<string, CustomChartData[]>;
  unit: string;
};

/**
 * Expand a processed line layer that carries `subset_version` data into one virtual layer
 * per subset_version, each with an alternating blue/red color and a subset_version-labeled
 * name. Non-line layers, layers missing primary-field data, and layers without any
 * subset_version values are returned unchanged (as a single-item array).
 */
export function expandLayerBySubsetVersion(
  item: ProcessedLayerData,
): ProcessedLayerData[] {
  const { layer, pointsByField } = item;

  // Only process ChartLayerLine
  if (!isChartLayerLine(layer)) {
    return [item];
  }

  const primaryField = layer.fields[0];

  // Skip if the primary field data doesn't exist
  if (!pointsByField[primaryField]) {
    return [item];
  }

  // Check if any point has subset_version data
  const hasSubsetVersion = pointsByField[primaryField].some(
    (point) => point.raw.subset_version?.value !== undefined,
  );

  if (!hasSubsetVersion) {
    return [item];
  }

  // Group points by subset_version
  const groups: Record<string, CustomChartData[]> = {};

  pointsByField[primaryField].forEach((point) => {
    const subsetVersionValue =
      point.raw.subset_version?.value?.toString() || "unknown";
    if (!groups[subsetVersionValue]) {
      groups[subsetVersionValue] = [];
    }
    groups[subsetVersionValue].push(point);
  });

  // Create a virtual layer for each subset_version with alternating colors
  return Object.entries(groups)
    .sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))
    .map(([subsetVersionValue, groupPoints], index) => {
      // Alternate between blue and red for subset_versions
      const color = index % 2 === 0 ? "#0000FF" : "#FF0000";

      const virtualLayer = {
        ...layer,
        color: color,
        // Update label to include subset_version
        label: layer.label
          ? `${layer.label} (subset_version=${subsetVersionValue})`
          : `subset_version=${subsetVersionValue}`,
      };

      return {
        ...item,
        layer: virtualLayer,
        pointsByField: {
          ...pointsByField,
          [primaryField]: groupPoints,
        },
      };
    });
}

/**
 * Count the number of distinct `subset_version` values across a field's points, coercing
 * each value to a string and ignoring `null`/`undefined`. Returns 0 when there are no points.
 */
export function countUniqueSubsetVersions(
  points: CustomChartData[] | undefined,
): number {
  const subsetVersionSet = new Set<string>();
  if (points) {
    points.forEach((point) => {
      const subsetVersionValue = point.raw.subset_version?.value;
      if (subsetVersionValue !== undefined && subsetVersionValue !== null) {
        subsetVersionSet.add(String(subsetVersionValue));
      }
    });
  }
  return subsetVersionSet.size;
}

/**
 * Derive the chart points for a single field of one data entry. Callers are expected to
 * have already skipped entries with a missing field value or non-string timestamp (the
 * same guard is repeated here defensively so the function is self-contained):
 *  - No downsampling (`downsamplingFactor === 1`): a single point at the raw value.
 *  - Downsampled with min AND max aggregations: one point at `min` positioned at the
 *    middle of the aggregation window, plus a second point at `max` when they differ.
 *  - Downsampled with an avg aggregation (but not min+max): a single point at `avg`.
 *  - Downsampled without usable aggregations (or no field metadata): no points.
 */
export function deriveFieldPoints(
  d: DataResponseDataEntry,
  field: string,
  fieldMetadata: ProductField | null | undefined,
  downsamplingFactor: number,
  nominalDataIntervalSeconds: number | null,
): CustomChartData[] {
  const points: CustomChartData[] = [];
  const fieldValue = d[field];
  const timestamp = d.timestamp;
  if (!fieldValue || typeof timestamp !== "string") return points;

  // Case where downsampling is not applied
  if (downsamplingFactor === 1) {
    points.push({
      x: timestamp,
      y: fieldValue.value as number,
      raw: d,
      selected: false,
      sourceX: timestamp,
      stat: "value",
    });
  } else {
    if (!fieldMetadata) return points;
    if (
      fieldMetadata.supported_aggregations.find(({ type }) => type === "min") &&
      fieldMetadata.supported_aggregations.find(({ type }) => type === "max")
    ) {
      // Compute middle time of aggregation window
      const pointTimestampMS = new Date(timestamp).getTime();
      const halfFieldDataIntervalMS =
        ((nominalDataIntervalSeconds || 0) / 2) * 1000;
      const middleTime = new Date(
        pointTimestampMS + halfFieldDataIntervalMS,
      ).toISOString();

      // Use the min and max set to the middle of the window
      points.push({
        x: middleTime,
        y: fieldValue.min as number,
        raw: d,
        selected: false,
        sourceX: middleTime,
        stat: "min",
      });
      if (fieldValue.min !== fieldValue.max) {
        points.push({
          x: middleTime,
          y: fieldValue.max as number,
          raw: d,
          selected: false,
          sourceX: middleTime,
          stat: "max",
        });
      }
    } else if (
      fieldMetadata.supported_aggregations.find(({ type }) => type === "avg")
    ) {
      points.push({
        x: timestamp,
        y: fieldValue.avg as number,
        raw: d,
        selected: false,
        sourceX: timestamp,
        stat: "avg",
      });
    }
  }
  return points;
}

/**
 * Turn fetched layer results into transformed points, grouped by field. Layers are
 * transformed in order, so a derived transform sees the already transformed points of
 * earlier layers and the untransformed points of later ones.
 */
export function processChartLayers(
  results: { layer: ChartLayer; result: DataResponse }[],
  products: Product[],
): ProcessedLayerData[] {
  const processedData: ProcessedLayerData[] = results.map(
    ({ result, layer }) => {
      // TODO for time series we could convert date string -> ms and convert back to string later for chartjs?
      // or maybe chartjs is ok with ms though there may be issues with that approach
      const pointsByField: Record<string, CustomChartData[]> = {};
      const metadataByField = new Map(
        layer.fields.map((field) => [
          field,
          getFieldMetadataForLayer(field, layer, products),
        ]),
      );
      result.data.forEach((d) => {
        layer.fields.forEach((field) => {
          if (!d[field] || typeof d.timestamp !== "string") return;
          const points = deriveFieldPoints(
            d,
            field,
            metadataByField.get(field),
            result.downsampling_factor,
            result.nominal_data_interval_seconds,
          );
          if (!pointsByField[field]) {
            pointsByField[field] = [];
          }
          pointsByField[field].push(...points);
        });
      });
      return {
        layer,
        unit: metadataByField.get(layer.fields[0])?.unit || "",
        pointsByField,
        data_count: result.data_count,
        downsampling_factor: result.downsampling_factor,
      };
    },
  );

  processedData.forEach(({ layer, pointsByField }) => {
    if (!layer.transforms?.length) return;
    Object.keys(pointsByField).forEach((field) => {
      // Apply transforms to specified fields or all fields if none specified
      if (layer.transformTargets && !layer.transformTargets.includes(field)) {
        return;
      }
      pointsByField[field] = pointsByField[field]
        .map(
          (point, i) =>
            applyLayerTransforms(
              point,
              layer,
              processedData,
              i,
            ) as CustomChartData | null,
        )
        .filter((point) => point !== null);
    });
  });

  return processedData;
}

type PointsByStat = Partial<Record<ExportStat, CustomChartData>>;

/** Index a field's points by the entry they came from, since timestamps can repeat. */
function groupPointsByEntry(
  points: CustomChartData[],
): Map<DataResponseDataEntry, PointsByStat> {
  const groups = new Map<DataResponseDataEntry, PointsByStat>();
  points.forEach((point) => {
    const group = groups.get(point.raw) ?? {};
    // Always set by deriveFieldPoints
    group[point.stat as ExportStat] = point;
    groups.set(point.raw, group);
  });
  return groups;
}

/**
 * Build one export table per layer from the same transformed points the chart plots, with
 * one row per entry (or per bucket when downsampled), clipped to the visible range.
 */
export function buildChartExportTables(
  results: { layer: ChartLayer; result: DataResponse }[],
  products: Product[],
  visibleRange: DateRange,
): ExportTable[] {
  const visibleStart = parseApiTime(visibleRange.start);
  const visibleEnd = parseApiTime(visibleRange.end);

  return processChartLayers(results, products).map(
    ({ layer, pointsByField }, layerIndex) => {
      const pointGroups = new Map(
        Object.entries(pointsByField).map(([field, points]) => [
          field,
          groupPointsByEntry(points),
        ]),
      );
      const getPoints = (
        field: string,
        entry: DataResponseDataEntry,
      ): PointsByStat => pointGroups.get(field)?.get(entry) ?? {};

      const valueColumns = getValueFields(layer.fields).flatMap((field) => {
        const points = pointsByField[field] ?? [];
        const isRange = points.some((p) => p.stat === "min" || p.stat === "max");
        const isAverage = points.some((p) => p.stat === "avg");
        const stats: ExportStat[] = isRange
          ? ["min", "max"]
          : isAverage
            ? ["avg"]
            : ["value"];
        return stats.map((stat) => ({ field, stat }));
      });

      const primaryField = layer.fields[0];
      const shiftsTime =
        !!layer.transforms?.some(({ axis }) => axis === "x") &&
        (layer.transformTargets?.includes(primaryField) ?? true);

      // The entry's own time plus any time transform, or null if that can't be determined
      const getTimestamp = (entry: DataResponseDataEntry): string | null => {
        if (!shiftsTime) return entry.timestamp;
        const { value, min, max, avg } = getPoints(primaryField, entry);
        const point = value ?? min ?? max ?? avg;
        if (!point) return null;
        const shift =
          parseApiTime(point.x) - parseApiTime(point.sourceX as string);
        return new Date(parseApiTime(entry.timestamp) + shift).toISOString();
      };

      const isVisible = (entry: DataResponseDataEntry, timestamp: string) => {
        let start = parseApiTime(timestamp);
        let end = start;
        if (isChartLayerEvent(layer)) {
          // Matches how the chart positions events; scatter events have no duration
          const startField = layer.dataFieldStart ?? layer.fields[0];
          const endField =
            layer.style === "scatter"
              ? startField
              : (layer.dataFieldEnd ?? layer.fields[1]);
          const eventTimes = [startField, endField].map((field) =>
            new Date(getPoints(field, entry).value?.y ?? NaN).getTime(),
          );
          if (!eventTimes.some(Number.isNaN)) {
            start = Math.min(...eventTimes);
            end = Math.max(...eventTimes);
          }
        }
        return start <= visibleEnd && end >= visibleStart;
      };

      const getCell = (
        entry: DataResponseDataEntry,
        field: string,
        stat: ExportStat,
      ) => {
        // Transforms turn nulls into numbers, so check the original value
        if ((entry[field]?.[stat] ?? null) === null) return null;
        // A single (min) point is plotted when min and max are equal
        const isSinglePoint =
          stat === "max" && entry[field].min === entry[field].max;
        return getPoints(field, entry)[isSinglePoint ? "min" : stat]?.y;
      };

      const rows: unknown[][] = [];
      results[layerIndex].result.data.forEach((entry) => {
        const timestamp = getTimestamp(entry);
        if (timestamp === null || !isVisible(entry, timestamp)) return;
        rows.push([
          timestamp,
          ...getLocationCells(entry, layer.fields),
          ...valueColumns.map(({ field, stat }) => getCell(entry, field, stat)),
        ]);
      });

      return {
        columns: [
          "timestamp",
          ...getLocationColumns(layer.fields),
          ...valueColumns.map(({ field, stat }) => getStatColumn(field, stat)),
        ],
        rows,
      };
    },
  );
}

/**
 * Resolve a dimension value that may be an absolute number or a percentage string
 * (e.g. `"25%"`) into an absolute value relative to `dimension`.
 */
export function toDimension(value: number | string, dimension: number): number {
  return typeof value === "string" && value.endsWith("%")
    ? (parseFloat(value) / 100) * dimension
    : +value;
}

/**
 * Horizontal position (px) for the chart tooltip: centered on the caret but clamped so it
 * stays within the viewport's right edge (with a 20px margin).
 */
export function computeTooltipLeft(
  triggerLeft: number,
  caretX: number,
  tooltipWidth: number,
  innerWidth: number,
  scrollX: number,
): number {
  return Math.min(
    innerWidth - tooltipWidth - 20,
    triggerLeft + scrollX - tooltipWidth / 2 + caretX,
  );
}

/** Vertical position (px) for the chart tooltip: above the caret by the tooltip height plus a gap. */
export function computeTooltipTop(
  triggerTop: number,
  caretY: number,
  tooltipHeight: number,
  scrollY: number,
): number {
  return triggerTop + scrollY - tooltipHeight + caretY - 12;
}
