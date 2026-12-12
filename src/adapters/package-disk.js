const blockSize = 4096;

export async function openDisk(index, load) {
  if (!Number.isSafeInteger(index.size) || index.size <= 0 ||
      index.packages.some(name => !/^blocks-[a-f0-9]+\.pkg$/.test(name))) throw new Error("Bad package index");
  const packages = await Promise.all(index.packages.map(load));
  if (index.blocks.length * blockSize !== index.size) throw new Error("Bad disk size");
  const blocks = index.blocks.map(([part, offset]) => {
    if (!Number.isInteger(part) || !Number.isSafeInteger(offset) || offset < 0 || offset % blockSize) throw new Error("Bad package offset");
    const bytes = packages[part]?.subarray(offset, offset + blockSize);
    if (bytes?.length !== blockSize) throw new Error("Missing package block");
    return bytes;
  });
  return {
    size: index.size,
    flags: 1,
    readOnly: true,
    read(offset, views) {
      for (const view of views) {
        if (offset < 0 || offset + view.byteLength > index.size) throw new RangeError("Outside image");
        for (let written = 0; written < view.byteLength;) {
          const block = blocks[Math.floor(offset / blockSize)];
          const start = offset % blockSize;
          const count = Math.min(blockSize - start, view.byteLength - written);
          view.set(block.subarray(start, start + count), written);
          offset += count;
          written += count;
        }
      }
    },
    write() { throw new Error("Read-only package"); },
    snapshotState() { return { name: index.name, identity: `mem size=${index.size}`, gen: 0 }; },
  };
}
