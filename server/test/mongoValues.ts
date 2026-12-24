import {
  Binary, BSONRegExp, Code, Decimal128, Double, Int32, Long, MaxKey, MinKey, ObjectId, Timestamp, UUID,
} from "mongodb";

/** One document with the values that are easiest to change by accident. */
export const everyType = () => ({
  _id: new ObjectId("65a000000000000000000001"),
  z_first: "field order matters",
  whole_double: new Double(1),
  negative_zero: new Double(-0),
  not_a_number: new Double(NaN),
  int: new Int32(5),
  small_long: Long.fromNumber(5),
  big_long: Long.fromString("9223372036854775807"),
  decimal: Decimal128.fromString("1.10"),
  date: new Date("2026-01-01T00:00:00.123Z"),
  early_date: new Date(-62135596800000),
  binary: new Binary(Buffer.from([0, 1, 255])),
  uuid: new UUID("5f0c1e52-6c0b-4f0e-9d64-0b8b1a2c3d4e"),
  regex: new BSONRegExp("^a.*b$", "im"),
  timestamp: new Timestamp({ t: 1700000000, i: 7 }),
  code: new Code("function () { return 1; }"),
  min: new MinKey(),
  max: new MaxKey(),
  nothing: null,
  nested: { b: [new Double(2), Long.fromNumber(3), { deep: new Int32(4) }], a: {} },
});
