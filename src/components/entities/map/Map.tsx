import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@nasa-jpl/stellar-react";
import {
  Cartesian3,
  Viewer as CesiumViewer,
  Color,
  ProviderViewModel,
  WebMapTileServiceImageryProvider,
} from "cesium";
import { Download, MoreVertical } from "lucide-react";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useAfterMenuClose } from "../../../hooks/afterMenuClose";
import { DataResponse, Product } from "../../../types/api";
import { DateRange } from "../../../types/time";
import { MapEntity, MapLayer } from "../../../types/view";
import { getData } from "../../../utilities/api";
import { ExportRequest, ExportSource } from "../../../utilities/export";
import { getDataLayerId, isAbortError } from "../../../utilities/generic";
import { getProductForLayer } from "../../../utilities/product";
import ExportDataModal from "../../app/ExportDataModal";
import EntityHeader from "../../page/EntityHeader";
import { Tooltip } from "../../ui/Tooltip";
import "./Map.css";
import {
  MAX_ZOOM_DISTANCE,
  MIN_ZOOM_DISTANCE,
  gibsTilingScheme,
} from "./lib/gibs";
import {
  buildMapExportTable,
  computeDownsamplingFactor,
  extractMapPoints,
  getDurationSeconds,
} from "./map-utils";

export declare type MapProps = {
  dateRange: DateRange;
  mapEntity: MapEntity;
  products: Product[];
};

type MapLayerResult = {
  layer: MapLayer;
  request: ExportRequest;
  result: DataResponse;
};

export const Map = ({ mapEntity, products, dateRange }: MapProps) => {
  const mapRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<CesiumViewer | null>(null);

  // Maximum number of points the api can performantly return (TODO: should be a config option)
  const MAX_POINT_NUMBER = 55000;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>();
  const [hasData, setHasData] = useState(false);
  // The results currently displayed, or null while loading or after an error
  const [loadedResults, setLoadedResults] = useState<MapLayerResult[] | null>(
    null,
  );
  const [exportSource, setExportSource] = useState<ExportSource | null>(null);

  const cancelHandles = useMemo(() => {
    return {} as Record<string, () => void>;
  }, []);

  const fetchLayerData = (
    layer: MapLayer,
    products: Product[],
    startTime: string | undefined,
    endTime: string | undefined,
  ): Promise<MapLayerResult> => {
    const layerFullId = getDataLayerId(layer);
    if (cancelHandles[layerFullId]) {
      cancelHandles[layerFullId]();
    }
    return new Promise((resolve, reject) => {
      const computedStartTime = startTime || layer.startTime;
      const computedEndTime = endTime || layer.endTime;

      // Compute aggregation factor
      const durationSeconds = getDurationSeconds(
        computedStartTime,
        computedEndTime,
      );

      const product = getProductForLayer(layer, products);
      const downsamplingFactor = computeDownsamplingFactor(
        product?.available_resolutions ?? [],
        durationSeconds,
        MAX_POINT_NUMBER,
      );

      const request: ExportRequest = {
        mission: layer.mission,
        dataset: layer.dataset,
        instrument: layer.instrument,
        version: layer.version,
        fields: layer.fields,
        channels: layer.channels ?? [],
        // TODO: check whether or not to sync with page date range
        startTime: computedStartTime,
        endTime: computedEndTime,
      };

      const { json, cancel } = getData(
        request.mission,
        request.dataset,
        request.instrument,
        request.version,
        request.fields,
        request.channels ?? [],
        request.startTime,
        request.endTime,
        downsamplingFactor,
      );
      cancelHandles[layerFullId] = cancel;
      json()
        .then((result) => {
          delete cancelHandles[layerFullId];
          resolve({
            layer,
            request,
            result,
          });
        })
        .catch((error) => {
          if (!isAbortError(error)) {
            delete cancelHandles[layerFullId];
            reject(error);
          }
        });
    });
  };

  const fetchAllLayerData = async (
    layers: MapLayer[],
    products: Product[],
    startTime?: string,
    endTime?: string,
  ) => {
    setLoading(true);
    setError(null);
    setLoadedResults(null);
    let results: MapLayerResult[] = [];
    let aborted = false;
    let error = false;
    try {
      results = await Promise.all(
        layers.map((layer) =>
          fetchLayerData(layer, products, startTime, endTime),
        ),
      );
      setLoading(false);
    } catch (err) {
      if (!isAbortError(err)) {
        setError(err as Error);
        error = true;
        setLoading(false);
      } else {
        aborted = true;
      }
    }
    return { results, aborted, error };
  };

  const visualizeMapLayers = async (
    layers: MapLayer[],
    products: Product[],
    startTime?: string,
    endTime?: string,
  ) => {
    const { results, error, aborted } = await fetchAllLayerData(
      layers,
      products,
      startTime,
      endTime,
    );
    if (error || aborted || !mapRef.current) {
      return;
    }

    // TODO: does it make sense to support multiple layers for the map view?
    const { downsampling, points } = extractMapPoints(results);

    setHasData(points.length > 0);
    setLoadedResults(results);

    if (viewerRef.current) {
      // Clear existing points/lines
      viewerRef.current.entities.removeAll();

      const coordinates = points.map((point) => {
        return Cartesian3.fromDegrees(point.longitude, point.latitude);
      });

      // For full-res data, render individual points; for decimated data, render polylines
      if (downsampling === 1) {
        coordinates.forEach((coordinate) => {
          viewerRef.current?.entities.add({
            position: coordinate,
            point: {
              pixelSize: 1,
              color: Color.RED,
            },
          });
        });
      } else {
        viewerRef.current?.entities.add({
          polyline: {
            positions: coordinates,
            width: 1,
            material: Color.RED,
          },
        });
      }

      // Trigger Cesium map update
      viewerRef.current.scene.requestRender();
    }
  };

  useEffect(() => {
    if (mapRef.current && !viewerRef.current) {
      const models: ProviderViewModel[] = [];
      const model = new ProviderViewModel({
        name: "BlueMarble_ShadedRelief_Bathymetry",
        iconUrl:
          "https://gibs-b.earthdata.nasa.gov/wmts/epsg4326/best/BlueMarble_ShadedRelief_Bathymetry/default/2004-08/500m/2/0/2.jpeg",
        tooltip: "BlueMarble_ShadedRelief_Bathymetry",
        creationFunction: function () {
          return new WebMapTileServiceImageryProvider({
            url: "https://gibs-{s}.earthdata.nasa.gov/wmts/epsg4326/best/BlueMarble_ShadedRelief_Bathymetry/default/2004-08/500m/{TileMatrix}/{TileRow}/{TileCol}.jpeg",
            layer: "BlueMarble_ShadedRelief_Bathymetry",
            style: "default",
            format: "image/jpeg",
            tileMatrixSetID: "500m",
            maximumLevel: 8,
            tileWidth: 256,
            tileHeight: 256,
            tilingScheme: gibsTilingScheme(),
          });
        },
      });

      models.push(model);

      viewerRef.current = new CesiumViewer(mapRef.current as HTMLDivElement, {
        animation: false,
        baseLayerPicker: true,
        geocoder: false,
        timeline: false,
        homeButton: false,
        navigationHelpButton: false,
        imageryProviderViewModels: models,
        terrainProviderViewModels: [],
        // Must be provided or cesium will attempt to load Bing maps
        selectedImageryProviderViewModel: models[0],
        fullscreenButton: false,
        msaaSamples: 4,
      });

      // Set max/min zoom to limits of basemap imagery available (camera height in meters)
      viewerRef.current.scene.screenSpaceCameraController.minimumZoomDistance =
        MIN_ZOOM_DISTANCE;
      viewerRef.current.scene.screenSpaceCameraController.maximumZoomDistance =
        MAX_ZOOM_DISTANCE;
    }
  }, []);

  const renderMapOverlays = () => {
    if (!viewerRef.current) {
      return;
    }
    return (
      <>
        {loading && (
          <div
            className="map-loading-indicator  font-medium bg-gray-50 border rounded-sm text-[10px] py-0.5 px-2 pointer-events-none absolute translate-x-[-50%] translate-y-[-50%] text-secondary-foreground mt-0"
            style={{
              top: `${viewerRef.current.container.clientHeight / 2}px`,
              left: `${viewerRef.current.container.clientWidth / 2}px`,
            }}
          >
            Loading
          </div>
        )}
        {!loading && error && (
          <div
            className="border rounded-sm text-[10px] py-0.5 px-2 pointer-events-none absolute translate-x-[-50%] translate-y-[-50%] bg-red-100 text-red-600 border-red-500 max-w-[310px] mt-0"
            style={{
              top: `${viewerRef.current.container.clientHeight / 2}px`,
              left: `${viewerRef.current.container.clientWidth / 2}px`,
            }}
          >
            Error: {error.message}
          </div>
        )}
        {!loading && !error && !hasData && (
          <div
            className="font-medium bg-gray-50 border rounded-sm text-sm py-1 px-3 pointer-events-none absolute translate-x-[-50%] translate-y-[-50%] text-secondary-foreground mt-0"
            style={{
              top: `${viewerRef.current.container.clientHeight / 2}px`,
              left: `${viewerRef.current.container.clientWidth / 2}px`,
            }}
          >
            No data available
          </div>
        )}
      </>
    );
  };

  useEffect(() => {
    visualizeMapLayers(
      mapEntity.layers || [],
      products,
      dateRange.start,
      dateRange.end,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dateRange, products, mapEntity.layers]);

  const openExport = () => {
    if (!loadedResults?.length) {
      return;
    }
    const { startTime, endTime } = loadedResults[0].request;
    setExportSource({
      buildTables: (results) =>
        loadedResults.map(({ request }, i) =>
          buildMapExportTable(request.fields, results[i].data),
        ),
      layers: loadedResults.map(({ request, result }) => ({
        fullResRequest: request,
        request,
        result,
      })),
      notes: [],
      range: { start: startTime, end: endTime },
      title: mapEntity.title,
    });
  };
  const exportMenu = useAfterMenuClose(openExport);

  return (
    <React.Fragment>
      <EntityHeader
        title={mapEntity.title}
        rightContent={
          <div className="right-content h-full border-r">
            <DropdownMenu>
              <Tooltip content="More options">
                <DropdownMenuTrigger asChild>
                  <Button
                    aria-label="More options"
                    className="h-full w-[28px] rounded-none"
                    variant="ghost"
                    size="icon"
                  >
                    <MoreVertical size={16} className="select-none" />
                  </Button>
                </DropdownMenuTrigger>
              </Tooltip>
              <DropdownMenuContent
                className="w-56"
                onCloseAutoFocus={exportMenu.onCloseAutoFocus}
              >
                <DropdownMenuItem
                  onSelect={exportMenu.onSelect}
                  disabled={loading || !loadedResults?.length}
                >
                  <Download /> Export data
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        }
      />
      <div className="cesium-container">
        <div className="viewer-container" ref={mapRef} />
        {renderMapOverlays()}
      </div>
      {exportSource && (
        <ExportDataModal
          onClose={() => setExportSource(null)}
          products={products}
          source={exportSource}
        />
      )}
    </React.Fragment>
  );
};

export default Map;
