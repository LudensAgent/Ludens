/**
 * Bit-packing helpers matching `@ludensagent/minecraft-3d-memory`'s section layout.
 *
 * Kept self-contained so browser workers and simulation only import from the
 * public entry of `@ludensagent/minecraft-3d-memory`.
 */

/** Width in bits required to address `paletteLength` distinct block states. */
export function bitsRequired(paletteLength: number): number {
  if (paletteLength <= 2) return 1;
  return Math.ceil(Math.log2(paletteLength));
}

function maskFor(bits: number): number {
  return (1 << bits) - 1;
}

/** Reads a packed palette index at a local section cell index (0..4095). */
export function readCell(cells: Uint8Array, bits: number, index: number): number {
  const bitOffset = index * bits;
  const byteOffset = bitOffset >>> 3;
  const shift = bitOffset & 7;
  const bytesNeeded = Math.ceil((shift + bits) / 8);
  let combined = 0;
  for (let b = 0; b < bytesNeeded; b += 1) {
    combined |= (cells[byteOffset + b] ?? 0) << (b * 8);
  }
  return (combined >>> shift) & maskFor(bits);
}

/** Writes a packed palette index at a local section cell index (0..4095). */
export function writeCell(
  cells: Uint8Array,
  bits: number,
  index: number,
  value: number
): void {
  const bitOffset = index * bits;
  const byteOffset = bitOffset >>> 3;
  const shift = bitOffset & 7;
  const bytesNeeded = Math.ceil((shift + bits) / 8);
  const mask = maskFor(bits);
  let combined = 0;
  for (let b = 0; b < bytesNeeded; b += 1) {
    combined |= (cells[byteOffset + b] ?? 0) << (b * 8);
  }
  combined = (combined & ~(mask << shift)) | ((value & mask) << shift);
  for (let b = 0; b < bytesNeeded; b += 1) {
    cells[byteOffset + b] = (combined >>> (b * 8)) & 0xff;
  }
}

/** Reads one bit from a 4096-bit (512-byte) section bitmap. */
export function getBit(bytes: Uint8Array, index: number): boolean {
  return ((bytes[index >>> 3] ?? 0) & (1 << (index & 7))) !== 0;
}

/** Sets or clears one bit in a 4096-bit (512-byte) section bitmap. */
export function setBit(bytes: Uint8Array, index: number, value: boolean): void {
  const byteIndex = index >>> 3;
  const bitMask = 1 << (index & 7);
  if (value) {
    bytes[byteIndex] = (bytes[byteIndex] ?? 0) | bitMask;
  } else {
    bytes[byteIndex] = (bytes[byteIndex] ?? 0) & ~bitMask;
  }
}
