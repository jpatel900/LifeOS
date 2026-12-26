// Give each tab an independent random starting point, including when two
// tabs restore the same snapshot. Leave ample headroom for sequential IDs.
export function startAfter(floor: number): number {
  const [high, low] = crypto.getRandomValues(new Uint32Array(2));
  const offset = (high! & 0xfffff) * 2 ** 32 + low!;
  // Use smaller jumps when a restored snapshot is already in the upper half.
  const room = Number.MAX_SAFE_INTEGER - floor;
  return (
    floor +
    (room > 2 ** 52
      ? offset
      : offset % Math.max(1, Math.min(2 ** 32, Math.floor(room / 2))))
  );
}
