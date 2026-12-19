import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SystemHealthPanel } from "./system-health-panel";

const SETUP_STATUS = {
  ready_for_clipping: true,
  setup_completed: true,
  checks: {},
  hardware: {
    cpu_count: 8,
    ram_total_bytes: 8 * 1024 ** 3,
    ram_available_bytes: 5 * 1024 ** 3,
    ram_used_percent: 37.5,
    disk_total_bytes: 1007 * 1024 ** 3,
    disk_available_bytes: 921 * 1024 ** 3,
  },
};

const RESOURCE_SUMMARY = {
  hardware: {
    cpu_count: 8,
    cpu_load_1m: 0.42,
    cpu_load_per_core: 0.05,
    ram_total_bytes: 8 * 1024 ** 3,
    ram_available_bytes: 5 * 1024 ** 3,
    ram_used_percent: 37.5,
    container_memory_limit_bytes: 1024 * 1024 * 1024,
    container_memory_used_bytes: 256 * 1024 * 1024,
    container_memory_used_percent: 25,
    ram_scope: "docker_host_vm",
    disk_total_bytes: 1007 * 1024 ** 3,
    disk_available_bytes: 921 * 1024 ** 3,
    disk_used_bytes: 86 * 1024 ** 3,
    disk_scope: "docker_virtual_disk",
  },
  measurement_scope: {
    host_drive_capacity: "Not available from container",
    display_lines: [
      "Host drive capacity: Not available from container",
      "Docker virtual disk: 921.00 GiB available of 1007.00 GiB total",
    ],
  },
  disk_measurements: {},
  pipeline: {
    active_jobs: 0,
    queued_jobs: 0,
    current_stages: [],
    worker_max_jobs: 1,
    worker_cpu_limit: "2.0",
  },
  storage: {
    temp_storage_bytes: 0,
    managed_bytes: 5_390_000,
    pending_deletions: 0,
    pending_cleanup_tasks: 0,
    cleanup_status: "complete",
  },
  warnings: [],
  status: "healthy",
};

const STORAGE_SUMMARY = {
  managed_bytes: 5_390_000,
  pending_deletions: 0,
  disk: {
    total_bytes: 1007 * 1024 ** 3,
    available_bytes: 921 * 1024 ** 3,
  },
  categories: {},
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SystemHealthPanel diagnostics scope", () => {
  it("shows explicit host-drive unavailability next to the measured Docker virtual disk", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/system/setup/status") return Response.json(SETUP_STATUS);
      if (url === "/api/system/resources") return Response.json(RESOURCE_SUMMARY);
      if (url === "/api/system/storage") return Response.json(STORAGE_SUMMARY);
      return Response.json({}, { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SystemHealthPanel />);

    expect(await screen.findByText("Docker Virtual Disk Free")).toBeInTheDocument();
    expect(
      screen.getByText("Host drive capacity: Not available from container"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Docker virtual disk: 921.00 GiB available of 1007.00 GiB total"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/it is not the physical Windows host drive \(C:\)/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/477/)).not.toBeInTheDocument();
  });
});
