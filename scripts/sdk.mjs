import path from "node:path";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const root = path.resolve(import.meta.dirname, "..");
export const checkout = path.resolve(process.env.UNKERNEL_DIR || path.join(root, "../unkernel"));
export const sdk = await import(pathToFileURL(path.join(checkout, "js/node.ts")));
export const kernel = process.env.UNKERNEL_WASM || [
  path.join(root, "assets/unkernel.wasm"),
  path.join(checkout, "vendor/build/bundle/unkernel.wasm"),
  path.join(root, "extension/vendor/unkernel/unkernel.wasm"),
].find(existsSync);

export function guestReference(id) {
  return Buffer.from(sdk.wasiHostReference(id)).toString("base64");
}
