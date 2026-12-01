import { beforeEach, expect, test, vi } from "vitest";
import { DataResponse, DataResponseDataEntry } from "../types/api";
import { getData } from "./api";
import { createEmptyDataResponse, ExportRequest, planChunks } from "./export";
import { fetchFullResolution } from "./export-fetch";

vi.mock("./api", () => ({ getData: vi.fn() }));

type Call = {
  args: Parameters<typeof getData>;
  cancel: ReturnType<typeof vi.fn<() => void>>;
  reject: (error: Error) => void;
  resolve: (rows: DataResponseDataEntry[]) => void;
};

let calls: Call[] = [];

beforeEach(() => {
  calls = [];
  vi.mocked(getData).mockReset();
  vi.mocked(getData).mockImplementation((...args) => {
    let resolve!: (response: DataResponse) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<DataResponse>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const cancel = vi.fn(() => reject(new DOMException("", "AbortError")));
    calls.push({
      args,
      cancel,
      reject,
      // Claims full resolution regardless of its contents, like the backend
      resolve: (data) => resolve({ ...createEmptyDataResponse(), data }),
    });
    return { json: () => promise, cancel };
  });
});

const START = "2023-06-03T00:00:00.000Z";
const flush = () => new Promise((resolve) => setTimeout(resolve));
const at = (seconds: number) =>
  new Date(Date.parse(START) + seconds * 1000).toISOString();

function row(seconds: number, cell: object = { value: seconds }) {
  return { timestamp: at(seconds), temp: cell } as DataResponseDataEntry;
}

const request: ExportRequest = {
  mission: "GRACEFO",
  dataset: "ACC1A",
  instrument: "C",
  version: "04",
  fields: ["temp"],
  channels: [{ id: "ch", value: "1" }],
  filter: ["a=b"],
  startTime: START,
  endTime: at(50),
};

function plan(...seconds: (number | null)[]) {
  const layers = seconds.map((s) =>
    s === null ? null : planChunks(START, at(s), 10000),
  );
  return {
    available: true as const,
    estimatedRows: null,
    layers,
    requestCount: layers.flatMap((chunks) => chunks ?? []).length,
  };
}

test("requests each chunk at full resolution with the layer's parameters", async () => {
  const promise = fetchFullResolution([request], plan(20), {
    signal: new AbortController().signal,
  });
  expect(calls.map(({ args }) => args)).toEqual([
    ["GRACEFO", "ACC1A", "C", "04", ["temp"], [{ id: "ch", value: "1" }], START, at(10), 1, ["a=b"]],
    ["GRACEFO", "ACC1A", "C", "04", ["temp"], [{ id: "ch", value: "1" }], at(10), at(20), 1, ["a=b"]],
  ]);
  calls.forEach(({ resolve }) => resolve([]));
  await promise;
});

test("restores time order and removes only repeated boundary rows", async () => {
  const onProgress = vi.fn();
  const promise = fetchFullResolution([request], plan(20), {
    onProgress,
    signal: new AbortController().signal,
  });
  // Both chunks return the two real rows at the 10 s boundary, and finish out of order
  calls[1].resolve([row(10), row(10), row(15), row(20)]);
  await flush();
  expect(onProgress.mock.calls).toEqual([[1]]);
  calls[0].resolve([row(5), row(5), row(10), row(10)]);

  const [result] = await promise;
  expect(result.data).toEqual([5, 5, 10, 10, 15, 20].map((s) => row(s)));
  expect(result).toMatchObject({ data_count: 6, downsampling_factor: 1 });
  expect(onProgress.mock.calls).toEqual([[1], [2]]);
});

test("runs at most three requests at once across all layers", async () => {
  const promise = fetchFullResolution([request, request], plan(20, 30), {
    signal: new AbortController().signal,
  });
  expect(calls).toHaveLength(3);
  calls[0].resolve([]);
  await flush();
  expect(calls).toHaveLength(4);
  calls.slice(1).forEach(({ resolve }) => resolve([]));
  await flush();
  expect(calls).toHaveLength(5);
  calls[4].resolve([]);
  expect(await promise).toHaveLength(2);
});

test("returns an empty response for skipped layers, and defaults channels", async () => {
  const promise = fetchFullResolution(
    [request, { ...request, channels: undefined }],
    plan(null, 5),
    { signal: new AbortController().signal },
  );
  expect(calls).toHaveLength(1);
  expect(calls[0].args[5]).toEqual([]);
  calls[0].resolve([row(1)]);
  const results = await promise;
  expect(results.map(({ data }) => data)).toEqual([[], [row(1)]]);
});

test("rejects and cancels the remaining requests when one fails", async () => {
  const promise = fetchFullResolution([request], plan(50), {
    signal: new AbortController().signal,
  });
  calls[0].resolve([]);
  await flush();
  calls[1].reject(new Error("Server error"));
  await expect(promise).rejects.toThrow("Server error");
  expect(calls[0].cancel).not.toHaveBeenCalled();
  expect(calls[2].cancel).toHaveBeenCalled();
  expect(calls[3].cancel).toHaveBeenCalled();
  await flush();
  expect(calls).toHaveLength(4);
});

test("rejects downsampled data even when it's reported as full resolution", async () => {
  const promise = fetchFullResolution([request], plan(5), {
    signal: new AbortController().signal,
  });
  calls[0].resolve([row(1, { min: 1, max: 2 })]);
  await expect(promise).rejects.toThrow("returned downsampled data");
});

test("counts rows from every layer as they arrive, before boundary rows are dropped", async () => {
  const run = async (maxRows: number) => {
    calls = [];
    const promise = fetchFullResolution([request, request], plan(20, 5), {
      maxRows,
      signal: new AbortController().signal,
    });
    calls[0].resolve([row(10)]);
    calls[1].resolve([row(10)]);
    calls[2].resolve([row(1)]);
    return promise;
  };
  expect(await run(3)).toHaveLength(2);
  await expect(run(2)).rejects.toThrow("over the 2 row limit");
});

test("cancels active requests on abort and starts no more", async () => {
  const controller = new AbortController();
  const promise = fetchFullResolution([request], plan(50), {
    signal: controller.signal,
  });
  controller.abort();
  await expect(promise).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toHaveLength(3);
  calls.forEach(({ cancel }) => expect(cancel).toHaveBeenCalled());
});

test("rejects when aborted just after the last response arrives", async () => {
  const controller = new AbortController();
  const onProgress = vi.fn();
  const promise = fetchFullResolution([request], plan(5), {
    onProgress,
    signal: controller.signal,
  });
  calls[0].resolve([row(1)]);
  controller.abort();
  await expect(promise).rejects.toMatchObject({ name: "AbortError" });
  expect(onProgress).not.toHaveBeenCalled();
});

test("makes no requests when already aborted", async () => {
  await expect(
    fetchFullResolution([request], plan(5), { signal: AbortSignal.abort() }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toHaveLength(0);
});

test("stops listening for aborts once finished", async () => {
  const { signal } = new AbortController();
  const add = vi.spyOn(signal, "addEventListener");
  const remove = vi.spyOn(signal, "removeEventListener");
  const promise = fetchFullResolution([request], plan(5), { signal });
  calls[0].resolve([]);
  await promise;
  expect(remove.mock.calls).toEqual(add.mock.calls);
  expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
});
