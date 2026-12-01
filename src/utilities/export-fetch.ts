import { DataResponse, DataResponseDataEntry } from "../types/api";
import { getData } from "./api";
import {
  assertFullResolution,
  createEmptyDataResponse,
  dropBoundaryRows,
  ExportRequest,
  FullResPlan,
  MAX_EXPORT_ROWS,
} from "./export";

const MAX_CONCURRENT_REQUESTS = 3;

export type FetchFullResolutionOptions = {
  maxRows?: number;
  onProgress?: (completed: number) => void;
  signal: AbortSignal;
};

/**
 * Fetch every chunk of a full-resolution export, returning one response per request.
 * All or nothing: the first failure (or an abort) cancels the remaining requests and
 * rejects. Layers that have not been ingested resolve to an empty response.
 */
export async function fetchFullResolution(
  requests: ExportRequest[],
  plan: Extract<FullResPlan, { available: true }>,
  {
    maxRows = MAX_EXPORT_ROWS,
    onProgress = () => {},
    signal,
  }: FetchFullResolutionOptions,
): Promise<DataResponse[]> {
  const chunkRows: DataResponseDataEntry[][][] = requests.map(() => []);
  const queue = plan.layers.flatMap((chunks, layerIndex) =>
    (chunks ?? []).map((chunk, chunkIndex) => ({
      chunk,
      chunkIndex,
      layerIndex,
    })),
  );
  const cancelHandles = new Set<() => void>();
  let completed = 0;
  let fetchedRows = 0;

  const stop = () => {
    queue.length = 0;
    cancelHandles.forEach((cancel) => cancel());
  };

  const runWorker = async () => {
    let task = queue.shift();
    while (task) {
      const { chunk, chunkIndex, layerIndex } = task;
      const request = requests[layerIndex];
      const { json, cancel } = getData(
        request.mission,
        request.dataset,
        request.instrument,
        request.version,
        request.fields,
        request.channels ?? [],
        chunk.start,
        chunk.end,
        1,
        request.filter,
      );
      cancelHandles.add(cancel);
      const { data } = await json();
      cancelHandles.delete(cancel);
      signal.throwIfAborted();

      fetchedRows += data.length;
      if (fetchedRows > maxRows) {
        throw new Error(
          `This export is over the ${maxRows.toLocaleString("en-US")} row limit. Choose a shorter time range.`,
        );
      }
      assertFullResolution(data, request);
      // Stored by position since chunks can finish out of order
      chunkRows[layerIndex][chunkIndex] = dropBoundaryRows(
        data,
        chunk.boundaryMs,
      );
      completed += 1;
      onProgress(completed);
      task = queue.shift();
    }
  };

  signal.throwIfAborted();
  signal.addEventListener("abort", stop);
  try {
    await Promise.all(
      Array.from({ length: MAX_CONCURRENT_REQUESTS }, runWorker),
    );
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }

  return chunkRows.map((chunks) => {
    const data = chunks.flat();
    return { ...createEmptyDataResponse(), data, data_count: data.length };
  });
}
