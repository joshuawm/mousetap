import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDisk } from "../src/adapters/package-disk.js";

export function packImages(images, input, directory) {
  const blocks = new Map();
  const indexes = images.map((name, position) => {
    const image = readFileSync(input(name));
    if (!image.length || image.length % 4096) throw new Error(`Invalid image size: ${name}`);
    const refs = [];
    for (let offset = 0; offset < image.length; offset += 4096) {
      const bytes = image.subarray(offset, offset + 4096);
      const key = createHash("sha256").update(bytes).digest("hex");
      if (!blocks.has(key)) blocks.set(key, { bytes, owners: 0n });
      const block = blocks.get(key);
      block.owners |= 1n << BigInt(position);
      refs.push(block);
    }
    return { name, refs, size: image.length };
  });
  const groups = new Map();
  for (const block of blocks.values()) {
    const name = `blocks-${block.owners.toString(16)}.pkg`;
    if (!groups.has(name)) groups.set(name, []);
    const group = groups.get(name);
    block.name = name;
    block.offset = group.length * 4096;
    group.push(block.bytes);
  }
  for (const [name, group] of groups) writeFileSync(join(directory, name), Buffer.concat(group));
  for (const { name, size, refs } of indexes) {
    const packages = [...new Set(refs.map(block => block.name))];
    const blocks = refs.map(block => [packages.indexOf(block.name), block.offset]);
    writeFileSync(join(directory, `${name}.json`), JSON.stringify({ name, size, packages, blocks }));
  }
}

export async function verifyImages(images, directory, lock) {
  for (const name of images) {
    const read = file => readFileSync(join(directory, file));
    const index = JSON.parse(read(`${name}.json`));
    const disk = await openDisk(index, read);
    const digest = createHash("sha256");
    const chunk = Buffer.alloc(65536);
    for (let offset = 0; offset < disk.size; offset += chunk.length) {
      const view = chunk.subarray(0, disk.size - offset);
      disk.read(offset, [view]);
      digest.update(view);
    }
    if (index.name !== name || digest.digest("hex") !== lock.assets[name]) throw new Error(`Corrupt packaged image: ${name}`);
  }
}
