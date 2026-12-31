import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as String from "effect/String";

/**
 * Counts the response leaves {@link lenient} dropped because they didn't
 * decode. A rising count means Wikimedia changed a response's shape: watch
 * it (or the matching `Debug` log line, `wikimedia: lenient field dropped`,
 * annotated with the decode issue) to notice API drift before results look
 * wrong.
 */
export const lenientDrops = Metric.counter("wikimedia_lenient_drops", {
  description: "Wikimedia response leaves dropped because they did not decode",
  incremental: true,
});

const formatIssue = SchemaIssue.makeFormatterDefault();

/** Records one {@link lenient} drop: a `Debug` log line and a {@link lenientDrops} tick. */
const recordLenientDrop = (issue: SchemaIssue.Issue) =>
  Effect.logDebug("wikimedia: lenient field dropped").pipe(
    Effect.annotateLogs({ issue: formatIssue(issue).slice(0, 500) }),
    Effect.andThen(Metric.update(lenientDrops, 1)),
    Effect.as(Option.none()),
  );

/**
 * `schema`, made lenient: a value that doesn't decode with it is dropped
 * rather than failing the decode. Each surface's response schemas wrap their
 * leaves in {@link lenientField} (and array elements in {@link lenientArray}), so one
 * malformed leaf in a Wikimedia response degrades to absent while the rest
 * of the response still decodes, and the normalisers read typed values.
 * Every drop is logged at `Debug` level and counted in {@link lenientDrops},
 * so a shape change upstream is visible rather than silent.
 */
export const lenient = <S extends Schema.Top>(schema: S) =>
  schema.pipe(Schema.catchDecoding(recordLenientDrop));

/**
 * An optional struct field of type `schema` that is absent, not a decode
 * failure, when the response holds a value of the wrong kind there:
 * {@link lenient} as an optional key.
 */
export const lenientField = <S extends Schema.Top>(schema: S) => Schema.optional(lenient(schema));

/**
 * An array of `schema` elements in which an element that doesn't decode is
 * `undefined`, in place, while the others decode: {@link lenient} per
 * element. Wrap it in {@link lenientField} for an array field whose value may
 * itself be of the wrong kind.
 */
export const lenientArray = <S extends Schema.Top>(schema: S) =>
  Schema.Array(Schema.optional(lenient(schema)));

/** Upper bound on a free-text field copied from an untrusted response body. */
export const MAX_TEXT_FIELD_LENGTH = 4000;

/** Trims and length-clamps an untrusted free-text value; `None` when it is absent or blank. */
export function sanitiseText(value?: string): Option.Option<string> {
  if (value === undefined) return Option.none();
  const trimmed = value.trim();
  return String.isEmpty(trimmed)
    ? Option.none()
    : Option.some(trimmed.slice(0, MAX_TEXT_FIELD_LENGTH));
}

/**
 * Truncates a number to an integer and keeps it when it is between `0` and
 * `max` inclusive; `None` when it is absent, not finite, or out of range.
 */
export function toNonNegativeInt(
  value?: number,
  max = Number.MAX_SAFE_INTEGER,
): Option.Option<number> {
  if (value === undefined || !Number.isFinite(value)) return Option.none();
  const int = Math.trunc(value);
  return int >= 0 && int <= max ? Option.some(int) : Option.none();
}
