import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { packImages, verifyImages } from "../scripts/packages.mjs";
import { openDisk } from "../src/adapters/package-disk.js";

test("shared blocks preserve unaligned scatter reads and locked disk hashes", async context => {
  const directory = mkdtempSync(join(tmpdir(), "lc-pkg-"));
  context.after(() => rmSync(directory, { recursive: true }));
  const images = ["a.erofs", "b.erofs"];
  const lock = { assets: {} };
  const locate = name => join(directory, name);
  for (const name of images) {
    const data = Buffer.concat([Buffer.alloc(4096, 1), Buffer.alloc(4096, name)]);
    writeFileSync(locate(name), data);
    lock.assets[name] = createHash("sha256").update(data).digest("hex");
  }
  packImages(images, locate, directory);
  await verifyImages(images, directory, lock);
  const index = JSON.parse(readFileSync(locate("a.erofs.json")));
  assert.deepEqual(index.packages, ["blocks-3.pkg", "blocks-1.pkg"]);
  const disk = await openDisk(index, file => readFileSync(locate(file)));
  const result = Buffer.alloc(10);
  disk.read(4094, [result.subarray(0, 5), result.subarray(5)]);
  assert.deepEqual(result, readFileSync(locate("a.erofs")).subarray(4094, 4104));
  assert.throws(() => disk.write());
  assert.throws(() => disk.read(8191, [result]));
  writeFileSync(locate("blocks-3.pkg"), Buffer.alloc(4096));
  await assert.rejects(verifyImages(images, directory, lock), /Corrupt/);
});
