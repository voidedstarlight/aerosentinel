import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { LngLatBounds, Map, Marker, NavigationControl } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { Drone, MapPin } from "lucide-react";
import { center, positions } from "./mock";

const MapContext = createContext<Map | null>(null);

export function CampusMap({
  children,
  mini = false,
}: {
  children: ReactNode;
  mini?: boolean;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [map, setMap] = useState<Map | null>(null);

  useEffect(() => {
    const element = container.current!;
    const instance = new Map({
      container: element,
      style: {
        version: 8,
        sources: {
          "google-hybrid": {
            type: "raster",
            tiles: ["https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}"],
            tileSize: 256,
            maxzoom: 20,
            attribution: '<a href="https://maps.google.com/">© Google Maps</a>',
          },
        },
        layers: [
          { id: "google-hybrid", type: "raster", source: "google-hybrid" },
        ],
      },
      center,
      // Fit the mock pins with padding across a 0.009° longitude span.
      zoom: Math.min(
        16,
        Math.log2(
          (Math.max(
            1,
            Math.min(element.clientWidth, element.clientHeight * 2),
          ) *
            360) /
            (512 * 0.009),
        ),
      ),
    });
    instance.addControl(new NavigationControl({ showCompass: false }));
    const observer = new ResizeObserver(() => instance.resize());
    observer.observe(element);
    setMap(instance);
    return () => {
      observer.disconnect();
      instance.remove();
    };
  }, []);

  return (
    <MapContext.Provider value={map}>
      <div ref={container} className={mini ? "mini" : "map"} />
      {map && children}
    </MapContext.Provider>
  );
}

type Point = [number, number];
export function Pin({
  id,
  point,
  anchor = "center",
  children,
}: {
  id: string;
  point?: Point;
  anchor?: "bottom" | "center";
  children: ReactNode;
}) {
  const [lng, lat] = point ?? positions[id] ?? center;
  const map = useContext(MapContext);
  const [element] = useState(() => document.createElement("div"));
  useEffect(() => {
    if (!map) return;
    const marker = new Marker({ element, anchor })
      .setLngLat([lng, lat])
      .addTo(map);
    return () => {
      marker.remove();
    };
  }, [map, element, lng, lat, anchor]);
  return createPortal(children, element);
}

export function DronePin({ point, follow = false }: { point: Point; follow?: boolean }) {
  const map = useContext(MapContext);
  const [lng, lat] = point;
  useEffect(() => {
    if (follow) map?.setCenter([lng, lat]);
  }, [map, follow, lng, lat]);
  return (
    <Pin id="drone" point={point}>
      <a href="/drone" className="drone-pin" aria-label="Drone">
        <Drone />
      </a>
    </Pin>
  );
}

type SensorMapStatus = { online: boolean; hasOpenIncidents: boolean };

export function Mini({ kind, status }: { kind: string; status: SensorMapStatus }) {
  return (
    <CampusMap mini>
      <LocationPin point={positions[kind] ?? center} status={status} />
    </CampusMap>
  );
}

export function FitSensors({ points, drone }: { points: Point[]; drone: Point | null }) {
  const map = useContext(MapContext);
  const fitted = useRef({ sensors: false, drone: false });
  useEffect(() => {
    // Fit when each source first arrives, then leave pan and zoom to the operator.
    const firstSensors = points.length > 0 && !fitted.current.sensors;
    const firstDrone = drone && !fitted.current.drone;
    if (!map || (!firstSensors && !firstDrone)) return;
    const bounds = new LngLatBounds();
    for (const point of points) bounds.extend(point);
    if (drone) bounds.extend(drone);
    map.fitBounds(bounds, { padding: 60, maxZoom: 16, duration: 0 });
    if (points.length) fitted.current.sensors = true;
    if (drone) fitted.current.drone = true;
  }, [map, points, drone]);
  return null;
}

function LocationPin({
  point,
  select,
  status,
}: {
  point: Point | null;
  status?: SensorMapStatus;
  select?: (point: Point) => void;
}) {
  const map = useContext(MapContext);
  const [lng, lat] = point ?? [];
  useEffect(() => {
    if (lng != null && lat != null) map?.setCenter([lng, lat]);
  }, [map, lng, lat]);
  useEffect(() => {
    if (!map || !select) return;
    const subscription = map.on("click", (e) => {
      const { lng, lat } = e.lngLat.wrap();
      select([Number(lng.toFixed(7)), Number(lat.toFixed(7))]);
    });
    return () => subscription.unsubscribe();
  }, [map, select]);
  if (!point) return null;
  if (status) {
    const alert = !status.online || status.hasOpenIncidents;
    const label = !status.online
      ? "Disconnected sensor"
      : status.hasOpenIncidents
        ? "Sensor with open incidents"
        : "Sensor with no open incidents";
    return (
      <Pin id="location" point={point}>
        <div
          role="img"
          className={"marker " + (alert ? "alert" : "normal")}
          aria-label={label}
        />
      </Pin>
    );
  }
  return (
    <Pin id="location" point={point} anchor="bottom">
      <MapPin className="sensor-pin" aria-label="Sensor location" />
    </Pin>
  );
}

export function LocationPicker({ initial }: { initial?: Point }) {
  const [values, setValues] = useState(() => initial?.map(String) ?? ["", ""]);
  const [lng, lat] = values.map((v) => (v === "" ? NaN : Number(v)));
  const point: Point | null =
    Math.abs(lng) <= 180 && Math.abs(lat) <= 90 ? [lng, lat] : null;
  return (
    <>
      <p>Location required. Click the map or enter both coordinates.</p>
      <CampusMap mini>
        <LocationPin
          point={point}
          select={(p) => {
            setValues(p.map(String));
          }}
        />
      </CampusMap>
      <div className="coordinates">
        {["Longitude", "Latitude"].map((label, i) => {
          const limit = i === 0 ? 180 : 90;
          return (
            <label key={label}>
              {label}
              <input
                type="number"
                step="any"
                min={-limit}
                max={limit}
                required
                name={label.toLowerCase()}
                value={values[i]}
                onChange={(e) => {
                  const input = e.currentTarget;
                  setValues(values.map((v, j) => (i === j ? input.value : v)));
                }}
              />
            </label>
          );
        })}
      </div>
    </>
  );
}

export function SensorLocation({
  heading,
  status,
  point,
}: {
  heading: ReactNode;
  status: SensorMapStatus;
  point: Point;
}) {
  const [message, setMessage] = useState("");
  const coordinates = point.join(",");
  return (
    <>
      <div className="location-heading">
        <h2>{heading}</h2>
        <button
          className="light"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(coordinates);
              setMessage("Copied");
              window.setTimeout(() => setMessage(""), 2000);
            } catch {
              setMessage("Copy manually: " + coordinates);
            }
          }}
        >
          Copy coordinates
        </button>
      </div>
      {message && <p role="status">{message}</p>}
      <CampusMap mini>
        <LocationPin point={point} status={status} />
      </CampusMap>
    </>
  );
}

export function MissionRoute({
  origin,
  target,
}: {
  origin: Point | null;
  target: Point;
}) {
  const map = useContext(MapContext);
  const [x, y] = target;
  const [a, b] = origin ?? [];
  useEffect(() => {
    if (!map) return;
    const end: Point = [x, y];
    if (a == null || b == null) {
      map.setCenter(end);
      return;
    }
    const start: Point = [a, b];
    function draw() {
      if (!map) return;
      map.addSource("route", {
        type: "geojson",
        data: { type: "LineString", coordinates: [start, end] },
      });
      map.addLayer({
        id: "route",
        type: "line",
        source: "route",
        paint: {
          "line-color": getComputedStyle(map.getContainer())
            .getPropertyValue("--light")
            .trim(),
          "line-width": 5,
        },
      });
      map.fitBounds(new LngLatBounds(start, start).extend(end), {
        padding: Math.min(160, map.getContainer().clientHeight / 3),
        maxZoom: 19,
        duration: 0,
      });
    }
    if (map.getSource("google-hybrid")) draw();
    else map.once("load", draw);
    return () => {
      map.off("load", draw);
      if (!map.getStyle()) return;
      if (map.getLayer("route")) map.removeLayer("route");
      if (map.getSource("route")) map.removeSource("route");
    };
  }, [map, x, y, a, b]);
  return (
    <Pin id="target" point={target}>
      <MapPin className="sensor-pin" aria-label="Mission target" />
    </Pin>
  );
}
