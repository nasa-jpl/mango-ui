import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  Label,
  RadioGroup,
  RadioGroupItem,
} from "@nasa-jpl/stellar-react";
import { TriangleAlert } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Product } from "../../types/api";
import {
  buildExportFilename,
  ExportSource,
  getEffectiveDownsamplingFactor,
  getRequestLabel,
  planFullResExport,
  toCsvParts,
} from "../../utilities/export";
import { fetchFullResolution } from "../../utilities/export-fetch";
import { downloadBlob, pluralize } from "../../utilities/generic";

// Browsers can drop downloads that are started back-to-back
const DOWNLOAD_DELAY_MS = 250;

type Resolution = "displayed" | "full";

export declare type ExportDataModalProps = {
  onClose: () => void;
  products: Product[];
  source: ExportSource;
};

/** Mount this only while it's open, so that each export starts from a fresh snapshot. */
export const ExportDataModal = ({
  onClose,
  products,
  source,
}: ExportDataModalProps) => {
  const id = useId();
  const controllerRef = useRef<AbortController | null>(null);
  const [completedRequests, setCompletedRequests] = useState(0);
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState(false);

  // Stop any in-progress export when the modal goes away
  useEffect(() => () => controllerRef.current?.abort(), []);

  const { layers } = source;
  const fullResPlan = useMemo(
    () =>
      layers.some(({ supplied }) => supplied)
        ? {
            available: false as const,
            reason: "This data can't be requested at full resolution.",
          }
        : planFullResExport(
            layers.map(({ fullResRequest }) => fullResRequest),
            products,
          ),
    [layers, products],
  );
  // The factor the server really used for each layer, or null if it's unknown or unused
  const displayedFactors = useMemo(
    () =>
      layers.map(({ request, result, supplied }) =>
        supplied || !result.data.length
          ? null
          : getEffectiveDownsamplingFactor(
              request,
              result.downsampling_factor,
              products,
            ),
      ),
    [layers, products],
  );
  const displayedReason =
    source.requiresAccurateFactor &&
    layers.some(
      ({ result }, i) =>
        displayedFactors[i] !== null &&
        displayedFactors[i] !== result.downsampling_factor,
    )
      ? "The server returned coarser data than it reported, so the displayed values aren't reliable. Choose a shorter time range."
      : "";

  const [resolution, setResolution] = useState<Resolution>(
    displayedReason && fullResPlan.available ? "full" : "displayed",
  );

  const isIncluded = (i: number) =>
    resolution === "full"
      ? !fullResPlan.available || fullResPlan.layers[i] !== null
      : layers[i].result.data.length > 0;
  const skippedLabels = layers
    .filter((_, i) => !isIncluded(i))
    .map(({ request }) => getRequestLabel(request));
  const fileCount = layers.length - skippedLabels.length;
  const canExport =
    resolution === "full" ? fullResPlan.available : !displayedReason;

  function requestClose() {
    controllerRef.current?.abort();
    onClose();
  }

  async function onExportClick() {
    const controller = new AbortController();
    const { signal } = controller;
    controllerRef.current = controller;
    setCompletedRequests(0);
    setError("");
    setExporting(true);

    try {
      const results =
        resolution === "full" && fullResPlan.available
          ? await fetchFullResolution(
              layers.map(({ fullResRequest }) => fullResRequest),
              fullResPlan,
              { onProgress: setCompletedRequests, signal },
            )
          : layers.map(({ result }) => result);
      signal.throwIfAborted();

      // Build every file before downloading any, so a failure can't leave a partial set
      const emptyLabels: string[] = [];
      const files: { blob: Blob; name: string }[] = [];
      source.buildTables(results).forEach((table, i) => {
        const { fullResRequest, request } = layers[i];
        if (!table.rows.length) {
          emptyLabels.push(getRequestLabel(request));
          return;
        }
        const factor = displayedFactors[i];
        const suffix =
          resolution === "full"
            ? "full-res"
            : factor === null
              ? "displayed"
              : `1-${factor}`;
        files.push({
          blob: new Blob(toCsvParts(table), { type: "text/csv;charset=utf-8" }),
          name: buildExportFilename(
            source.title,
            resolution === "full" ? fullResRequest : request,
            suffix,
            i + 1,
          ),
        });
      });

      if (!files.length) {
        throw new Error("No data to export");
      }

      for (let i = 0; i < files.length; i++) {
        if (i > 0) {
          await new Promise((resolve) =>
            setTimeout(resolve, DOWNLOAD_DELAY_MS),
          );
          signal.throwIfAborted();
        }
        downloadBlob(files[i].blob, files[i].name);
      }

      toast.success(
        `Started ${files.length} download${pluralize(files.length)}`,
        emptyLabels.length
          ? { description: `No data for: ${emptyLabels.join("; ")}` }
          : undefined,
      );
      onClose();
    } catch (err) {
      // Cancelling closes the modal, so there's nothing left to update
      if (!signal.aborted) {
        setError((err as Error).message);
        setExporting(false);
      }
    }
  }

  const factorLabel = [
    ...new Set(displayedFactors.filter((factor) => factor !== null)),
  ]
    .map((factor) => `1:${factor}`)
    .join(", ");

  return (
    <Dialog open onOpenChange={requestClose}>
      <DialogContent>
        <DialogTitle>Export Data</DialogTitle>
        <DialogDescription>
          Export data from {source.title || "this entity"} as CSV, with one file
          per layer.
        </DialogDescription>
        <RadioGroup
          disabled={exporting}
          onValueChange={(value) => {
            setResolution(value as Resolution);
            setError("");
          }}
          value={resolution}
        >
          <div className="flex items-start gap-2">
            <RadioGroupItem
              disabled={!!displayedReason}
              id={`${id}-displayed`}
              value="displayed"
            />
            <div>
              <Label htmlFor={`${id}-displayed`}>Displayed resolution</Label>
              <div className="text-sm text-muted-foreground">
                {displayedReason ||
                  `Data as currently loaded${factorLabel ? ` (${factorLabel} scale)` : ""}`}
              </div>
            </div>
          </div>
          <div className="flex items-start gap-2">
            <RadioGroupItem
              disabled={!fullResPlan.available}
              id={`${id}-full`}
              value="full"
            />
            <div>
              <Label htmlFor={`${id}-full`}>Full resolution</Label>
              <div className="text-sm text-muted-foreground">
                {fullResPlan.available
                  ? `${
                      fullResPlan.estimatedRows === null
                        ? "Unknown number of rows"
                        : `About ${fullResPlan.estimatedRows.toLocaleString("en-US")} row${pluralize(fullResPlan.estimatedRows)}`
                    }, ${fullResPlan.requestCount} request${pluralize(fullResPlan.requestCount)}`
                  : fullResPlan.reason}
              </div>
            </div>
          </div>
        </RadioGroup>
        <div className="flex flex-col gap-1 text-sm text-muted-foreground">
          <div>
            Time range: {source.range.start} to {source.range.end}
          </div>
          <div>
            Up to {fileCount} file{pluralize(fileCount)}.
            {fileCount > 1 &&
              " Your browser may ask for permission to download multiple files."}
          </div>
          <div>
            Includes layer transforms where the display applies them. Ignores
            hidden series, table filters, and sorting.
          </div>
          {source.notes.map((note) => (
            <div key={note}>{note}</div>
          ))}
          {skippedLabels.length > 0 && (
            <div>Skipped (no data): {skippedLabels.join("; ")}</div>
          )}
        </div>
        {exporting && resolution === "full" && fullResPlan.available && (
          <div aria-live="polite" className="text-sm">
            {completedRequests} of {fullResPlan.requestCount} requests
          </div>
        )}
        {error && (
          <div
            className="text-red-500 text-sm flex gap-1 items-center"
            role="alert"
          >
            <TriangleAlert className="shrink-0" size={16} />
            {error}
          </div>
        )}
        <DialogFooter>
          <Button size="xl" onClick={requestClose} variant="secondary">
            Cancel
          </Button>
          <Button
            size="xl"
            disabled={!canExport || exporting}
            onClick={onExportClick}
          >
            {exporting ? "Exporting" : "Export"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export default ExportDataModal;
