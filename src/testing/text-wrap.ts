import { StyleSheet } from 'react-native';

/** The style keys that hide a too-wide word's letters on the web: a clip across, an
 * ellipsis, or a word kept whole on one line. */
const HIDING_KEYS = ['overflow', 'overflowX', 'textOverflow', 'wordWrap', 'whiteSpace'];
/** The utility classes that do the same. */
const HIDING_CLASS =
  /(^|\s)(truncate|text-ellipsis|text-clip|overflow-(hidden|clip|x-hidden|x-clip)|whitespace-nowrap|break-normal|break-keep)(\s|$)/;

/** Whether a rendered text would hide letters of a word too wide for its column, by style or
 * class, where react-native-web's `overflow-wrap: break-word` should break it onto the next
 * line instead (fe#305). A `numberOfLines` cap is the caller's and is not counted. */
export function hidesLetters(el: { props: { style?: unknown; className?: unknown } }): boolean {
  const style = (StyleSheet.flatten(el.props.style as never) ?? {}) as Record<string, unknown>;
  return (
    HIDING_KEYS.some((key) => style[key] !== undefined) ||
    HIDING_CLASS.test(String(el.props.className ?? ''))
  );
}
