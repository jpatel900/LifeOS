// Give each tab an independent random starting point, including when two
// tabs restore the same snapshot. Leave ample headroom for sequential IDs.
export function startAfter(floor: number): number {
  const room = Number.MAX_SAFE_INTEGER - floor;
  // Use smaller jumps when a restored snapshot is already in the upper half.
  const bits =
    room > 2 ** 52
      ? 52
      : Math.min(32, Math.floor(Math.log2(Math.max(1, room / 2))));
  const [random] = crypto.getRandomValues(new BigUint64Array(1));
  return floor + Number(BigInt.asUintN(bits, random!));
}
