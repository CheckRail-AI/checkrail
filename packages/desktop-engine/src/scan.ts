import {
  scanDeviceInventory,
  type DeviceInventorySnapshot,
  type ScanOptions,
} from "@checkrail-ai/inventory-schema";

export type ScanInput = ScanOptions;

export async function scanDesktop(input: ScanInput): Promise<DeviceInventorySnapshot> {
  return scanDeviceInventory(input);
}
