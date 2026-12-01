import { describe, expect, test, vi } from "vitest";
import { generateTestProduct } from "../test-utils/factories/product";
import { DataResponseDataEntry, Product } from "../types/api";
import {
  assertFullResolution,
  buildEntryTable,
  buildExportFilename,
  createEmptyDataResponse,
  dropBoundaryRows,
  estimateRows,
  ExportRequest,
  formatCsvValue,
  getEffectiveDownsamplingFactor,
  getLocationCells,
  getRequestLabel,
  getSafeSpanMs,
  getStatColumn,
  getValueFields,
  hasAggregates,
  parseApiTime,
  planChunks,
  planFullResExport,
  toCsvParts,
} from "./export";

const HOUR = 3600 * 1000;
const START = "2023-06-03T00:00:00.000Z";

function product(
  interval: number | null,
  overrides: Partial<Product> = {},
  factors = [1, 5, 25, 100, 500],
): Product {
  return {
    ...generateTestProduct(),
    id: "ACC1A",
    mission: { id: "GRACEFO", label: "GRACE-FO" },
    datasets: [
      {
        ...generateTestProduct().datasets[0],
        instrument_id: "C",
        version_id: "04",
      },
    ],
    query_result_limit: interval === null ? null : 36000,
    // Non-time-series products report a list and no interval, unlike the declared type
    available_resolutions: (interval === null
      ? [{ downsampling_factor: [1], nominal_data_interval_seconds: null }]
      : factors.map((f) => ({
          downsampling_factor: f,
          nominal_data_interval_seconds: interval * f,
        }))) as Product["available_resolutions"],
    ...overrides,
  };
}

const GNV1A = product(2, { id: "GNV1A" });

function request(hours: number, overrides: Partial<ExportRequest> = {}) {
  return {
    mission: "GRACEFO",
    dataset: "ACC1A",
    instrument: "C",
    version: "04",
    fields: ["temp"],
    startTime: START,
    endTime: new Date(Date.parse(START) + hours * HOUR).toISOString(),
    ...overrides,
  } satisfies ExportRequest;
}

function row(timestamp: string, fields: object = {}): DataResponseDataEntry {
  return { timestamp, ...fields } as unknown as DataResponseDataEntry;
}

test("createEmptyDataResponse has no data at full resolution", () => {
  expect(createEmptyDataResponse()).toEqual({
    data: [],
    data_begin: "",
    data_count: 0,
    data_end: "",
    downsampling_factor: 1,
    from_isotimestamp: "",
    nominal_data_interval_seconds: null,
    query_elapsed_ms: 0,
    to_isotimestamp: "",
  });
});

test.each([
  ["2023-06-03T01:00:00Z", "2023-06-03T01:00:00Z"],
  ["2023-06-03T01:00:00z", "2023-06-03T01:00:00Z"],
  ["2023-06-03T01:00:00", "2023-06-03T01:00:00Z"],
  ["2023-06-03T01:00:00.123456+00:00", "2023-06-03T01:00:00.123Z"],
  ["2023-06-03T01:00:00+0100", "2023-06-03T00:00:00Z"],
  ["2023-06-03T01:00:00-01:00", "2023-06-03T02:00:00Z"],
  ["2023-06-03", "2023-06-03T00:00:00Z"],
])("parseApiTime reads %s as UTC unless it has an offset", (value, expected) => {
  expect(parseApiTime(value)).toBe(Date.parse(expected));
});

test("parseApiTime never parses a time as local", () => {
  // Tests run in UTC, where local and UTC times are the same, so check what gets parsed.
  // Changing TZ here wouldn't work in Stryker, which runs tests in worker threads.
  const parse = vi.spyOn(Date, "parse");
  try {
    parseApiTime("2023-06-03T00:00:00");
    parseApiTime("2023-06-03T00:00:00+01:00");
    parseApiTime("2023-06-03");
    expect(parse.mock.calls).toEqual([
      ["2023-06-03T00:00:00Z"],
      ["2023-06-03T00:00:00+01:00"],
      ["2023-06-03"],
    ]);
  } finally {
    parse.mockRestore();
  }
});

describe("getSafeSpanMs", () => {
  test.each([
    [0.1, HOUR],
    [0.125, 1.25 * HOUR],
    [1, 10 * HOUR],
  ])("stays 1 ms under the limit at a %s s interval", (interval, limit) => {
    expect(getSafeSpanMs(product(interval), ["temp"], [])).toBe(limit - 1);
  });

  test("rounds partial milliseconds down", () => {
    const p = product(0.0015, { query_result_limit: 1 });
    expect(getSafeSpanMs(p, [], [])).toBe(0);
  });

  test("is unlimited without a limit or an interval", () => {
    expect(getSafeSpanMs(product(null), ["temp"], [])).toBeNull();
    expect(
      getSafeSpanMs(product(1, { query_result_limit: null }), ["temp"], []),
    ).toBeNull();
    expect(
      getSafeSpanMs(product(null, { query_result_limit: 10 }), ["temp"], []),
    ).toBeNull();
  });

  test("keeps padded location lookups within the GNV1A limit", () => {
    const expected = 20 * HOUR - 4000 - 1;
    const fields = ["temp", "location"];
    expect(getSafeSpanMs(product(10), fields, [GNV1A])).toBe(expected);
    expect(getSafeSpanMs(product(null), fields, [GNV1A])).toBe(expected);
    // The product's own limit still applies when it's the shorter one
    expect(getSafeSpanMs(product(0.1), fields, [GNV1A])).toBe(HOUR - 1);
  });

  test("is undefined when the location limit is unknown", () => {
    const fields = ["location"];
    const otherMission = { ...GNV1A, mission: { id: "OTHER", label: "" } };
    const otherProduct = { ...GNV1A, id: "OTHER" };
    expect(
      getSafeSpanMs(product(1), fields, [otherMission, otherProduct]),
    ).toBeUndefined();
    expect(
      getSafeSpanMs(product(1), fields, [product(null, { id: "GNV1A" })]),
    ).toBeUndefined();
    expect(
      getSafeSpanMs(product(1), fields, [
        { ...GNV1A, query_result_limit: null },
      ]),
    ).toBeUndefined();
  });
});

describe("planChunks", () => {
  test("makes one chunk when unlimited or when the range fits exactly", () => {
    const end = "2023-06-03T00:00:10.000Z";
    const expected = [{ start: START, end, boundaryMs: null }];
    expect(planChunks(START, end, null)).toEqual(expected);
    expect(planChunks(START, end, 10000)).toEqual(expected);
  });

  test("makes back-to-back chunks and keeps the original outer timestamps", () => {
    const start = "2023-06-03T00:00:00.000900+00:00";
    const end = "2023-06-03T00:00:25.000900+00:00";
    expect(planChunks(start, end, 10000)).toEqual([
      {
        start,
        end: "2023-06-03T00:00:10.000Z",
        boundaryMs: Date.parse("2023-06-03T00:00:10Z"),
      },
      {
        start: "2023-06-03T00:00:10.000Z",
        end: "2023-06-03T00:00:20.000Z",
        boundaryMs: Date.parse("2023-06-03T00:00:20Z"),
      },
      { start: "2023-06-03T00:00:20.000Z", end, boundaryMs: null },
    ]);
  });
});

test("dropBoundaryRows drops only boundary rows, and keeps repeated timestamps", () => {
  const boundary = "2023-06-03T00:00:10.000000+00:00";
  const before = "2023-06-03T00:00:09.999999+00:00";
  const rows = [row(before), row(before), row(boundary), row(boundary)];
  expect(dropBoundaryRows(rows, parseApiTime(boundary))).toEqual([
    row(before),
    row(before),
  ]);
  // The last chunk keeps everything
  expect(dropBoundaryRows(rows, null)).toBe(rows);
});

describe("aggregate detection", () => {
  test.each(["min", "max", "avg", "centroid"])("finds %s", (aggregate) => {
    const rows = [
      row(START, { temp: { value: 1 } }),
      row(START, { temp: { [aggregate]: 1 } }),
    ];
    expect(hasAggregates(rows, ["other", "temp"])).toBe(true);
    expect(() =>
      assertFullResolution(rows, request(1)),
    ).toThrow(/returned downsampled data for GRACEFO C ACC1A temp/);
  });

  test("ignores values, nulls, locations and fields that weren't requested", () => {
    const rows = [
      row(START, {
        temp: { value: null },
        empty: null,
        text: "min",
        location: { min: 1 },
        other: { min: 1 },
      }),
    ];
    const fields = ["timestamp", "location", "temp", "empty", "text", "gone"];
    expect(hasAggregates(rows, fields)).toBe(false);
    expect(() =>
      assertFullResolution(rows, request(1, { fields })),
    ).not.toThrow();
  });
});

describe("getEffectiveDownsamplingFactor", () => {
  test("detects that the backend used a coarser factor than it reported", () => {
    // 8 days at 10 Hz is 192x over the limit, so 1:1 is really served at 1:500
    expect(
      getEffectiveDownsamplingFactor(request(192), 1, [product(0.1)]),
    ).toBe(500);
  });

  test("keeps the reported factor at the limit or when it's coarser", () => {
    const products = [product(0.1)];
    expect(getEffectiveDownsamplingFactor(request(1), 1, products)).toBe(1);
    expect(getEffectiveDownsamplingFactor(request(5), 1, products)).toBe(5);
    expect(getEffectiveDownsamplingFactor(request(5), 25, products)).toBe(25);
  });

  test("keeps the reported factor when there's nothing to compare it with", () => {
    expect(getEffectiveDownsamplingFactor(request(192), 7, [])).toBe(7);
    expect(
      getEffectiveDownsamplingFactor(request(192), 1, [product(null)]),
    ).toBe(1);
    expect(
      getEffectiveDownsamplingFactor(request(192), 1, [product(0.1, {}, [1])]),
    ).toBe(1);
  });
});

test("estimateRows rounds up, and is null without an interval", () => {
  expect(estimateRows(request(1), product(0.1))).toBe(36000);
  expect(estimateRows(request(1), product(7))).toBe(515);
  expect(estimateRows(request(1), product(null))).toBeNull();
});

describe("planFullResExport", () => {
  test("splits each layer separately and totals rows and requests", () => {
    const plan = planFullResExport(
      [request(2), request(10, { dataset: "SLOW" })],
      [product(0.1), product(10, { id: "SLOW" })],
    );
    expect(plan).toMatchObject({
      available: true,
      estimatedRows: 72000 + 3600,
      requestCount: 4,
    });
    if (!plan.available) throw new Error();
    expect(plan.layers.map((chunks) => chunks?.length)).toEqual([3, 1]);
    // No chunk can reach the limit
    plan.layers[0]?.forEach(({ start, end }) => {
      expect(Date.parse(end) - Date.parse(start)).toBeLessThan(HOUR);
    });
  });

  test("allows exactly the maximum rows, across all layers", () => {
    const requests = [request(1), request(1)];
    expect(
      planFullResExport(requests, [product(1)], 7200).available,
    ).toBe(true);
    expect(planFullResExport(requests, [product(1)], 7199)).toEqual({
      available: false,
      reason:
        "About 7,200 rows is over the 7,199 row limit. Choose a shorter time range.",
    });
  });

  test("defaults to a limit of one million rows", () => {
    expect(planFullResExport([request(192)], [product(0.1)])).toEqual({
      available: false,
      reason:
        "About 6,912,000 rows is over the 1,000,000 row limit. Choose a shorter time range.",
    });
  });

  test("has no estimate when a layer has no interval, but still checks the rest", () => {
    const requests = [request(1), request(1, { dataset: "EVENT" })];
    const products = [product(1), product(null, { id: "EVENT" })];
    expect(planFullResExport(requests, products)).toMatchObject({
      available: true,
      estimatedRows: null,
      requestCount: 2,
    });
    expect(planFullResExport(requests, products, 3599).available).toBe(false);
  });

  test("skips layers that aren't ingested, using the requested instrument", () => {
    const plan = planFullResExport(
      [request(1, { instrument: "D" }), request(1)],
      [product(1)],
    );
    expect(plan).toMatchObject({
      available: true,
      estimatedRows: 3600,
      layers: [null, [{ start: START }]],
      requestCount: 1,
    });
    expect(
      planFullResExport([request(1, { instrument: "D" })], [product(1)]),
    ).toEqual({
      available: false,
      reason: "None of the layers have ingested data.",
    });
  });

  test("is unavailable without product details", () => {
    expect(planFullResExport([request(1)], [])).toEqual({
      available: false,
      reason: "Product details are unavailable for GRACEFO C ACC1A temp.",
    });
  });

  test.each([{ startTime: "" }, { endTime: "nope" }, { endTime: "2000-01-01" }])(
    "is unavailable for the invalid range %o",
    (range) => {
      expect(planFullResExport([request(1, range)], [product(1)])).toEqual({
        available: false,
        reason: "The time range is invalid for GRACEFO C ACC1A temp.",
      });
    },
  );

  test("allows a range that is a single instant", () => {
    expect(planFullResExport([request(0)], [product(1)])).toMatchObject({
      available: true,
      requestCount: 1,
    });
  });

  test("is unavailable when the request limit is unknown or too small", () => {
    const expected = {
      available: false,
      reason: expect.stringMatching(/^The full-resolution request limit can't/),
    };
    expect(
      planFullResExport([request(1, { fields: ["location"] })], [product(1)]),
    ).toEqual(expected);
    const tiny = (limit: number) => [
      product(0.001, { query_result_limit: limit }),
    ];
    expect(planFullResExport([request(0)], tiny(1))).toEqual(expected);
    expect(planFullResExport([request(0)], tiny(2)).available).toBe(true);
  });
});

test("field helpers leave out the timestamp, location and duplicates", () => {
  expect(getValueFields(["a", "timestamp", "location", "b", "a"])).toEqual([
    "a",
    "b",
  ]);
  expect(getStatColumn("a", "value")).toBe("a");
  expect(getStatColumn("a", "min")).toBe("a_min");
});

test("getLocationCells handles missing locations", () => {
  const fields = ["location"];
  const location = { latitude: 1, longitude: 2 };
  expect(getLocationCells(row(START, { location }), fields)).toEqual([1, 2]);
  expect(getLocationCells(row(START, { location: null }), fields)).toEqual([
    undefined,
    undefined,
  ]);
  expect(getLocationCells(row(START, { location }), ["temp"])).toEqual([]);
});

describe("buildEntryTable", () => {
  test("adds a column for each statistic that is present", () => {
    const entries = [
      row("t1", {
        a: { avg: 2, max: 3, min: 1, _thresholds: {} },
        b: { value: null },
        location: { latitude: 1, longitude: 2 },
      }),
      row("t2", { a: { value: 5 }, b: "raw", location: null }),
    ];
    expect(
      buildEntryTable(entries, ["timestamp", "a", "location", "b", "c", "a"]),
    ).toEqual({
      columns: [
        "timestamp",
        "latitude",
        "longitude",
        "a",
        "a_min",
        "a_max",
        "a_avg",
        "b",
        "c",
      ],
      rows: [
        ["t1", 1, 2, undefined, 1, 3, 2, null, undefined],
        ["t2", undefined, undefined, 5, undefined, undefined, undefined, "raw", undefined],
      ],
    });
  });

  test("doesn't repeat raw or null cells for every statistic", () => {
    const entries = [row("t1", { a: null }), row("t2", { a: 3 })];
    expect(buildEntryTable(entries, ["a"])).toEqual({
      columns: ["timestamp", "a"],
      rows: [
        ["t1", null],
        ["t2", 3],
      ],
    });
  });
});

test.each([
  [null, ""],
  [undefined, ""],
  [NaN, ""],
  [Infinity, ""],
  [0, "0"],
  [-1.5e-7, "-1.5e-7"],
  [true, "true"],
  ["plain", "plain"],
  ["a,b", '"a,b"'],
  ['say "hi" "now"', '"say ""hi"" ""now"""'],
  ["a\nb", '"a\nb"'],
  ["a\rb", '"a\rb"'],
  [{ a: 1 }, '"{""a"":1}"'],
  ["=1+1", "'=1+1"],
  ["+cmd", "'+cmd"],
  ["-cmd", "'-cmd"],
  ["@cmd", "'@cmd"],
  ["\tcmd", "'\tcmd"],
  ["\t", "'\t"],
  ["\rcmd", '"\'\rcmd"'],
  ['=A("x",1)', '"\'=A(""x"",1)"'],
  ["a=1", "a=1"],
  ["-5", "-5"],
  ["+5.2", "+5.2"],
  ["-Infinity", "'-Infinity"],
])("formatCsvValue formats %j as %j", (value, expected) => {
  expect(formatCsvValue(value)).toBe(expected);
});

test("toCsvParts writes a header and batches of rows", () => {
  const table = { columns: ["t", "a,b"], rows: [["x", 1], ["y", null], ["z", 3]] };
  expect(toCsvParts(table, 2)).toEqual([
    't,"a,b"\r\n',
    "x,1\r\ny,\r\n",
    "z,3\r\n",
  ]);
  expect(toCsvParts(table)).toHaveLength(2);
  expect(toCsvParts({ columns: ["t"], rows: [] })).toEqual(["t\r\n"]);
});

test("getRequestLabel leaves out missing parts", () => {
  expect(getRequestLabel(request(1, { fields: ["a", "b"] }))).toBe(
    "GRACEFO C ACC1A a, b",
  );
  expect(getRequestLabel(request(1, { instrument: "", fields: [] }))).toBe(
    "GRACEFO ACC1A",
  );
});

describe("buildExportFilename", () => {
  test("describes the request and cleans up unsafe characters", () => {
    expect(
      buildExportFilename(
        " ../My chart: A/B ._.",
        request(1, { channels: [{ id: "prn", value: "G 01" }] }),
        "1-50",
        2,
      ),
    ).toBe("My_chart_A_B_GRACEFO_ACC1A_C_v04_prn-G_01_1-50_layer2.csv");
  });

  test("leaves out missing parts and shortens long titles", () => {
    const bare = request(1, { mission: "", instrument: "", version: "" });
    expect(buildExportFilename("", bare, "full-res", 1)).toBe(
      "ACC1A_full-res_layer1.csv",
    );
    expect(buildExportFilename("x".repeat(99), bare, "full-res", 1)).toBe(
      `${"x".repeat(60)}_ACC1A_full-res_layer1.csv`,
    );
  });

  test("is unique for layers that make the same request", () => {
    expect(buildExportFilename("A", request(1), "full-res", 1)).not.toBe(
      buildExportFilename("A", request(1), "full-res", 2),
    );
  });
});
