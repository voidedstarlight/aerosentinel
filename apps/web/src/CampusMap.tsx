import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Map, Marker, NavigationControl } from "maplibre-gl";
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
      style: "https://tiles.openfreemap.org/styles/liberty",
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

export function Pin({ id, children }: { id: string; children: ReactNode }) {
  const map = useContext(MapContext);
  const [element] = useState(() => document.createElement("div"));
  useEffect(() => {
    if (!map) return;
    const marker = new Marker({ element })
      .setLngLat(positions[id] ?? center)
      .addTo(map);
    return () => {
      marker.remove();
    };
  }, [map, element, id]);
  return createPortal(children, element);
}

export function DronePin({ flying = false }: { flying?: boolean }) {
  return (
    <Pin id={flying ? "flight" : "drone"}>
      <a href="/drone" className="drone-pin" aria-label="Drone">
        <Drone />
      </a>
    </Pin>
  );
}

export function Mini({ kind }: { kind: string }) {
  return (
    <CampusMap mini>
      {kind === "drone" || kind === "flight" ? (
        <DronePin flying={kind === "flight"} />
      ) : null}
      {kind !== "drone" && (
        <Pin id={kind === "flight" ? "AD3" : kind}>
          <MapPin className="sensor-pin" aria-label="Sensor" />
        </Pin>
      )}
    </CampusMap>
  );
}
