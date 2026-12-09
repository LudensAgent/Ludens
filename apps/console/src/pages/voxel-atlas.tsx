import { useEffect, useRef } from "react";
import { useResource } from "@ludensagent/console/api/use-resource";
import { useConsole } from "@ludensagent/console/console-context";
import {
  mountVoxelAtlas,
  type VoxelAtlasController,
} from "../voxel-atlas/mount-atlas";
import "../voxel-atlas/atlas-styles.css";

/**
 * Full-viewport 3D spatial voxel map tool.
 *
 * Loads a Ludens Session's persisted spatial SQLite database through the
 * control plane's read-only voxel map API, or imports a local `.sqlite` file
 * directly in the browser via OPFS.
 */
export function VoxelAtlasPage({
  sessionKey,
}: {
  readonly sessionKey?: string;
}) {
  const { api, setStreamSession } = useConsole();
  const hostRef = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<VoxelAtlasController | null>(null);

  useEffect(() => {
    setStreamSession(null);
  }, [setStreamSession]);

  const sessions = useResource(
    (signal) => api.listSessions({ limit: 200 }, { signal }),
    []
  );

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;
    const controller = mountVoxelAtlas({
      container: host,
      api,
      onSelectSession: (selected) => {
        const nextHash =
          selected === null || selected === ""
            ? "#/voxel-atlas"
            : `#/voxel-atlas?session=${encodeURIComponent(selected)}`;
        if (window.location.hash !== nextHash) {
          window.location.hash = nextHash;
        }
      },
    });
    controllerRef.current = controller;
    return () => {
      controller.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [api]);

  useEffect(() => {
    controllerRef.current?.setSessions(sessions.data?.items ?? []);
  }, [sessions.data]);

  useEffect(() => {
    controllerRef.current?.loadSession(sessionKey ?? null);
  }, [sessionKey]);

  return (
    <section
      ref={hostRef}
      aria-label="体素地图工具"
      style={{ width: "100%", height: "100%" }}
    />
  );
}
