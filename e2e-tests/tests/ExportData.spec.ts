import { expect, Page, test } from "@playwright/test";
import { readFile } from "fs/promises";
import { makeView, PRODUCT, setupApiMocks } from "../utilities/mockApi";

const RANGE_START = "2023-06-03T00:00:00.000Z";
const RANGE_END = "2023-06-10T23:59:59.999Z";
// 36,000 rows at one row every 10 seconds
const REQUEST_LIMIT_MS = 100 * 60 * 60 * 1000;

const product = {
  ...PRODUCT,
  available_fields: [
    {
      ...PRODUCT.available_fields[0],
      supported_aggregations: [
        { field_name: "temperature_min", type: "min" },
        { field_name: "temperature_max", type: "max" },
      ],
    },
  ],
  available_resolutions: [
    { downsampling_factor: 1, nominal_data_interval_seconds: 10 },
    { downsampling_factor: 5, nominal_data_interval_seconds: 50 },
  ],
  query_result_limit: 36000,
};

/** Makes a view containing only the entity with the given title. */
function makeExportView(title: string) {
  const view = makeView();
  const layer = {
    id: "l1",
    mission: "GRACEFO",
    dataset: product.id,
    instrument: "ACC",
    version: "04",
    fields: ["temperature"],
    startTime: RANGE_START,
    endTime: RANGE_END,
  };
  const entity = { syncWithPageDateRange: true, showHeader: true };
  const section = view.pageGroups[0].pages[0].sections[0];
  const entities = [
    {
      ...entity,
      id: "chart",
      type: "chart",
      title: "My Chart",
      layers: [{ ...layer, type: "line", yAxisId: "y1" }],
      yAxes: [{ id: "y1" }],
    },
    {
      ...entity,
      id: "table",
      type: "table",
      title: "My Table",
      layers: [layer],
      columns: [{ id: "c1", field: "temperature", layerId: "l1" }],
    },
    {
      ...entity,
      id: "map",
      type: "map",
      title: "My Map",
      layers: [{ ...layer, fields: ["location"] }],
    },
  ].filter((e) => e.title === title);
  Object.assign(section, {
    entities,
    layout: entities.map(({ id }) => ({ i: id, w: 8, h: 7, x: 0, y: 0 })),
  });
  return view;
}

/** Opens the page and returns the data requests and downloads made from then on. */
async function setup(
  page: Page,
  title: string,
  options: { failRequest?: number } = {},
) {
  const requests: URL[] = [];
  const downloads: string[] = [];
  page.on("download", (download) =>
    downloads.push(download.suggestedFilename()),
  );
  await setupApiMocks(page, {
    view: makeExportView(title),
    products: [product],
  });
  // Map imagery isn't needed, so don't depend on an external service
  await page.route(/gibs.*earthdata\.nasa\.gov/, (route) => route.abort());
  // Serve Cesium from its package, since the preview build doesn't currently put it where
  // the page loads it from. This can be removed once the build is fixed.
  await page.route(/\/mango\/cesium\//, (route) =>
    route.fulfill({
      path: `node_modules/cesium/Build/Cesium/${
        new URL(route.request().url()).pathname.split("/mango/cesium/")[1]
      }`,
    }),
  );
  let fullResRequests = 0;
  await page.route(/\/instruments\/[^/]+\/data/, (route) => {
    const url = new URL(route.request().url());
    requests.push(url);
    const isFullRes = url.searchParams.get("downsampling_factor") === "1";
    if (isFullRes && ++fullResRequests === options.failRequest) {
      return route.fulfill({ status: 500, json: { detail: "Query failed" } });
    }
    const start = url.searchParams.get("from_isotimestamp")!;
    const end = url.searchParams.get("to_isotimestamp")!;
    // Like the backend, includes rows at both ends of the range
    const data = [start, end].map((timestamp, i) => ({
      timestamp,
      temperature: isFullRes ? { value: i } : { min: i, max: i + 10 },
      location: { latitude: 10 + i, longitude: 20 + i },
    }));
    return route.fulfill({
      json: {
        data,
        data_count: data.length,
        downsampling_factor: isFullRes ? 1 : 5,
        nominal_data_interval_seconds: isFullRes ? 10 : 50,
      },
    });
  });

  await page.goto("/mango/");
  await page.getByRole("button", { name: "Page A" }).click();
  return { downloads, requests };
}

async function openExport(page: Page, title: string) {
  const entity = page
    .locator(".react-grid-item")
    .filter({ hasText: title });
  await entity.hover();
  // The menu button is the last button in the entity's header
  await entity.locator(".right-content button").last().click();
  // Waits for the entity to finish loading, since the item is disabled until then
  await page.getByRole("menuitem", { name: "Export data" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
}

async function exportFile(page: Page) {
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const download = await downloadPromise;
  return {
    content: await readFile(await download.path(), "utf-8"),
    name: download.suggestedFilename(),
  };
}

for (const { title, header, rows } of [
  {
    title: "My Chart",
    header: "timestamp,temperature_min,temperature_max",
    rows: ["0,10", "1,11"],
  },
  {
    title: "My Table",
    header: "timestamp,temperature_min,temperature_max",
    rows: ["0,10", "1,11"],
  },
  {
    title: "My Map",
    header: "timestamp,latitude,longitude",
    rows: ["10,20", "11,21"],
  },
]) {
  test(`exports the displayed data from ${title} without new requests`, async ({
    page,
  }) => {
    const { requests } = await setup(page, title);
    await openExport(page, title);
    const requestCount = requests.length;
    const { content, name } = await exportFile(page);

    expect(content).toBe(
      [
        header,
        `${RANGE_START},${rows[0]}`,
        `${RANGE_END},${rows[1]}`,
        "",
      ].join("\r\n"),
    );
    expect(name).toBe(
      `${title.replace(" ", "_")}_GRACEFO_acc-alpha_ACC_v04_1-5_layer1.csv`,
    );
    expect(requests).toHaveLength(requestCount);

    // The page is usable again once the dialog closes
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(page.locator("body")).not.toHaveCSS("pointer-events", "none");
    await openExport(page, title);
  });
}

test("splits full-resolution exports into requests within the limit", async ({
  page,
}) => {
  const { requests } = await setup(page, "My Chart");
  await openExport(page, "My Chart");
  requests.length = 0;
  await page.getByRole("radio", { name: "Full resolution" }).click();
  await expect(page.getByText("About 69,120 rows, 2 requests")).toBeVisible();
  const { content, name } = await exportFile(page);

  const ranges = requests
    .map(({ searchParams }) => {
      expect(searchParams.get("downsampling_factor")).toBe("1");
      return [
        searchParams.get("from_isotimestamp")!,
        searchParams.get("to_isotimestamp")!,
      ];
    })
    .sort();
  expect(ranges).toHaveLength(2);
  expect(ranges[0][0]).toBe(RANGE_START);
  expect(ranges[1][0]).toBe(ranges[0][1]);
  expect(ranges[1][1]).toBe(RANGE_END);
  ranges.forEach(([start, end]) =>
    expect(Date.parse(end) - Date.parse(start)).toBeLessThan(REQUEST_LIMIT_MS),
  );

  // The boundary row was returned by both requests, but is only exported once
  expect(content).toBe(
    [
      "timestamp,temperature",
      `${RANGE_START},0`,
      `${ranges[1][0]},0`,
      `${RANGE_END},1`,
      "",
    ].join("\r\n"),
  );
  expect(name).toContain("_full-res_layer1.csv");
});

test("downloads nothing when part of a full-resolution export fails", async ({
  page,
}) => {
  const { downloads } = await setup(page, "My Table", { failRequest: 2 });
  await openExport(page, "My Table");
  await page.getByRole("radio", { name: "Full resolution" }).click();
  await page.getByRole("button", { name: "Export", exact: true }).click();

  await expect(page.getByRole("alert")).toHaveText("Query failed");
  await expect(
    page.getByRole("button", { name: "Export", exact: true }),
  ).toBeEnabled();
  expect(downloads).toEqual([]);
});
