// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { generateTestProduct } from "../../test-utils/factories/product";
import { DataResponse, DataResponseDataEntry, Product } from "../../types/api";
import {
  buildEntryTable,
  createEmptyDataResponse,
  ExportRequest,
  ExportSource,
  ExportSourceLayer,
} from "../../utilities/export";
import { fetchFullResolution } from "../../utilities/export-fetch";
import { downloadBlob } from "../../utilities/generic";
import { ExportDataModal } from "./ExportDataModal";

vi.mock("sonner", () => ({ toast: { success: vi.fn() } }));
vi.mock("../../utilities/export-fetch", () => ({
  fetchFullResolution: vi.fn(),
}));
vi.mock("../../utilities/generic", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utilities/generic")>()),
  downloadBlob: vi.fn(),
}));

const mockFetch = vi.mocked(fetchFullResolution);
const mockDownload = vi.mocked(downloadBlob);

const START = "2023-06-03T00:00:00.000Z";
const range = { start: START, end: "2023-06-03T02:00:00.000Z" };

const product: Product = {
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
  available_resolutions: [1, 5, 25, 125].map((factor) => ({
    downsampling_factor: factor,
    nominal_data_interval_seconds: 0.1 * factor,
  })),
  query_result_limit: 36000,
};

function response(value: number | null, factor = 5): DataResponse {
  const data =
    value === null
      ? []
      : [
          {
            timestamp: START,
            temp: { value },
          } as unknown as DataResponseDataEntry,
        ];
  return { ...createEmptyDataResponse(), data, downsampling_factor: factor };
}

function layer(
  result: DataResponse,
  overrides: Partial<ExportRequest> = {},
): ExportSourceLayer {
  const request: ExportRequest = {
    mission: "GRACEFO",
    dataset: "ACC1A",
    instrument: "C",
    version: "04",
    fields: ["temp"],
    startTime: range.start,
    endTime: range.end,
    ...overrides,
  };
  return { fullResRequest: request, request, result };
}

function renderModal(overrides: Partial<ExportSource> = {}) {
  const onClose = vi.fn();
  const source: ExportSource = {
    buildTables: (results) =>
      results.map(({ data }) => buildEntryTable(data, ["temp"])),
    layers: [layer(response(1))],
    notes: [],
    range,
    title: "My Chart",
    ...overrides,
  };
  const view = render(
    <ExportDataModal onClose={onClose} products={[product]} source={source} />,
  );
  return { onClose, ...view };
}

const displayedOption = () =>
  screen.getByRole("radio", { name: "Displayed resolution" });
const fullOption = () => screen.getByRole("radio", { name: "Full resolution" });
const exportButton = () => screen.getByRole("button", { name: "Export" });

beforeEach(() => {
  // Radix's radio needs an observer that jsdom doesn't have
  vi.stubGlobal(
    "ResizeObserver",
    class {
      disconnect() {}
      observe() {}
      unobserve() {}
    },
  );
  vi.clearAllMocks();
  mockFetch.mockReset();
  mockDownload.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("defaults to displayed resolution and describes both options", () => {
  renderModal({ notes: ["A note"] });
  expect(displayedOption()).toBeChecked();
  expect(screen.getByText(/currently loaded \(1:5 scale\)/)).toBeVisible();
  expect(screen.getByText("About 72,000 rows, 3 requests")).toBeVisible();
  expect(
    screen.getByText(`Time range: ${range.start} to ${range.end}`),
  ).toBeVisible();
  expect(screen.getByText("Up to 1 file.")).toBeVisible();
  expect(screen.getByText("A note")).toBeVisible();
});

test("exports the displayed data without fetching", async () => {
  const { onClose } = renderModal();
  await userEvent.click(exportButton());
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

  expect(mockFetch).not.toHaveBeenCalled();
  expect(mockDownload).toHaveBeenCalledTimes(1);
  const [blob, name] = mockDownload.mock.calls[0];
  expect(name).toBe("My_Chart_GRACEFO_ACC1A_C_v04_1-5_layer1.csv");
  expect(blob.type).toBe("text/csv;charset=utf-8");
  expect(blob.size).toBe(`timestamp,temp\r\n${START},1\r\n`.length);
  expect(toast.success).toHaveBeenCalledWith("Started 1 download", undefined);
});

test("downloads a file per layer and reports layers with no data", async () => {
  const { onClose } = renderModal({
    layers: [
      layer(response(1)),
      layer(response(null), { fields: ["empty"] }),
      layer(response(2)),
    ],
  });
  expect(screen.getByText(/Up to 2 files.*permission/)).toBeVisible();
  expect(
    screen.getByText("Skipped (no data): GRACEFO C ACC1A empty"),
  ).toBeVisible();

  await userEvent.click(exportButton());
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(mockDownload.mock.calls.map(([, name]) => name)).toEqual([
    "My_Chart_GRACEFO_ACC1A_C_v04_1-5_layer1.csv",
    "My_Chart_GRACEFO_ACC1A_C_v04_1-5_layer3.csv",
  ]);
  expect(toast.success).toHaveBeenCalledWith("Started 2 downloads", {
    description: "No data for: GRACEFO C ACC1A empty",
  });
});

test("downloads nothing when every layer is empty", async () => {
  const { onClose } = renderModal({ layers: [layer(response(null))] });
  await userEvent.click(exportButton());
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "No data to export",
  );
  expect(mockDownload).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

test("downloads nothing when a file can't be built", async () => {
  renderModal({
    buildTables: () => {
      throw new Error("Build failed");
    },
  });
  await userEvent.click(exportButton());
  expect(await screen.findByRole("alert")).toHaveTextContent("Build failed");
  expect(mockDownload).not.toHaveBeenCalled();
});

test("labels data by the factor the server really used", () => {
  renderModal({ layers: [layer(response(1, 1))] });
  expect(screen.getByText(/\(1:5 scale\)/)).toBeVisible();
  expect(displayedOption()).toBeEnabled();
});

test("blocks displayed resolution when misreported data makes it unreliable", () => {
  renderModal({
    layers: [layer(response(1, 1))],
    requiresAccurateFactor: true,
  });
  expect(displayedOption()).toBeDisabled();
  expect(screen.getByText(/coarser data than it reported/)).toBeVisible();
  expect(fullOption()).toBeChecked();
});

test("disables Export when neither option is available", () => {
  renderModal({
    layers: [layer(response(1, 1), { endTime: "2023-06-08T00:00:00.000Z" })],
    requiresAccurateFactor: true,
  });
  expect(fullOption()).toBeDisabled();
  expect(screen.getByText(/over the 1,000,000 row limit/)).toBeVisible();
  expect(exportButton()).toBeDisabled();
});

test("doesn't offer full resolution for data supplied to the entity", async () => {
  renderModal({ layers: [{ ...layer(response(1)), supplied: true }] });
  expect(fullOption()).toBeDisabled();
  expect(
    screen.getByText("This data can't be requested at full resolution."),
  ).toBeVisible();
  await userEvent.click(exportButton());
  expect(mockDownload.mock.calls[0][1]).toContain("_displayed_layer1.csv");
});

test("shows progress, then downloads the full-resolution data", async () => {
  let finish!: (results: DataResponse[]) => void;
  mockFetch.mockImplementation((_requests, _plan, { onProgress }) => {
    onProgress?.(2);
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const { onClose } = renderModal();
  await userEvent.click(fullOption());
  await userEvent.click(exportButton());

  expect(await screen.findByText("2 of 3 requests")).toBeVisible();
  expect(screen.getByRole("button", { name: "Exporting" })).toBeDisabled();
  expect(displayedOption()).toBeDisabled();
  expect(mockDownload).not.toHaveBeenCalled();

  finish([response(7)]);
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(mockFetch).toHaveBeenCalledTimes(1);
  expect(mockDownload.mock.calls[0][1]).toBe(
    "My_Chart_GRACEFO_ACC1A_C_v04_full-res_layer1.csv",
  );
});

test("shows errors without downloading, and allows a retry", async () => {
  mockFetch.mockRejectedValueOnce(new Error("Server error"));
  mockFetch.mockResolvedValueOnce([response(7)]);
  const { onClose } = renderModal();
  await userEvent.click(fullOption());
  await userEvent.click(exportButton());
  expect(await screen.findByRole("alert")).toHaveTextContent("Server error");
  expect(mockDownload).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();

  await userEvent.click(exportButton());
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(mockDownload).toHaveBeenCalledTimes(1);
});

test.each(["Cancel", "Escape", "unmount"])(
  "%s stops the export without an error or download",
  async (action) => {
    let signal!: AbortSignal;
    mockFetch.mockImplementation((_requests, _plan, options) => {
      signal = options.signal;
      // Finishes anyway, as if the last response arrived just before the abort
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve([response(1)]));
      });
    });
    const { onClose, unmount } = renderModal();
    await userEvent.click(fullOption());
    await userEvent.click(exportButton());
    expect(signal.aborted).toBe(false);

    if (action === "Cancel") {
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    } else if (action === "Escape") {
      await userEvent.keyboard("{Escape}");
    } else {
      unmount();
    }

    expect(signal.aborted).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(action === "unmount" ? 0 : 1);
    await new Promise((resolve) => setTimeout(resolve));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(mockDownload).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  },
);

test("cancelling between files stops the remaining downloads", async () => {
  renderModal({ layers: [layer(response(1)), layer(response(2))] });
  await userEvent.click(exportButton());
  await waitFor(() => expect(mockDownload).toHaveBeenCalledTimes(1));
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await new Promise((resolve) => setTimeout(resolve, 350));
  expect(mockDownload).toHaveBeenCalledTimes(1);
  expect(toast.success).not.toHaveBeenCalled();
});
